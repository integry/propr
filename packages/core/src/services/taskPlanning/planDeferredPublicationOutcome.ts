/**
 * The outcome of a deferred (`generate_and_start`) publication, recorded from the plan as `executeDraft`
 * left it. Split from `planDeferredGeneration.ts`, which runs the publication.
 */
import type { Knex } from 'knex';
import { deliverFailureNotification, sameMarker, type DraftRow, type Log } from './planDeferredGenerationMarker.js';
import { lockPlanRow } from './planStartAdmission.js';
import { markerOf, MARKER_KEY, PUBLICATION_RECEIPT_KEY, parseConfig, type Config, type DeferredMarker, type DeferredPublicationReceipt } from './planDeferredGenerationSetting.js';

/** The plan items as stored (`plan_json`); an unreadable value has none. */
export function parsePlanItems(raw: unknown): Array<{ title?: unknown }> {
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
        return Array.isArray(parsed) ? parsed as Array<{ title?: unknown }> : [];
    } catch {
        return [];
    }
}

type PublicationOutcomeSource = { source: 'callback'; failure: string | null } | { source: 'sweep' };

/**
 * Records a publication's outcome from the plan as `executeDraft` left it: `published`, or `stopped`
 * with the failures it recorded (and one owed notification). Used right after the publication and by
 * the recovery of one whose exact final receipt committed before its outcome was recorded; nothing
 * is published again.
 *
 * Recorded under the plan row's lock while the plan still holds this run's `publishing` step: another
 * process (the sweep) that recorded it meanwhile and moved the chain on is left as it is, and the chain
 * continues from the plan as it is now. The owed generation event is not ownership: one the sweep
 * delivered meanwhile is kept delivered, one still owed stays owed.
 */
export async function finishPublication(after: DraftRow, marker: DeferredMarker, source: PublicationOutcomeSource, { database, log }: { database: Knex; log: Log }):
    Promise<'published' | 'publish_failed' | 'in_progress' | 'moved'> {
    const draftId = after.draft_id;
    const recorded = await database.transaction(async trx => {
        const row = await lockPlanRow<{ status?: string | null; context_config?: unknown }>(trx, draftId, ['status', 'context_config']);
        if (!row) return { outcome: 'publish_failed' as const, stopped: null };
        const config = parseConfig(row.context_config);
        const current = markerOf(config);
        if (!current || !sameMarker(current, marker)) return { outcome: 'moved' as const, stopped: null };
        // Issue-status recomputation can set executed before even the second POST. Only
        // the committed exact-claim receipt, or an actually returned failed callback,
        // establishes that the publisher has stopped. A stale failures array is not proof.
        const thrown = source.source === 'callback' ? source.failure : null;
        const completed = committedPublication(config, current);
        if (!completed && !thrown) return { outcome: 'in_progress' as const, stopped: null };
        const failure = publicationFailure(thrown, completed ? config.executionFailures : undefined);
        const write = async (next: DeferredMarker, extra: Record<string, unknown> = {}) => {
            const stored = JSON.stringify({ ...config, [MARKER_KEY]: next });
            await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: stored, ...extra, updated_at: trx.fn.now() });
            return stored;
        };
        if (!failure) {
            if (row.status !== 'executed') return { outcome: 'in_progress' as const, stopped: null };
            await write({ ...current, step: 'published' });
            return { outcome: 'published' as const, stopped: null };
        }
        // A publication that never got going leaves the plan at Review, as a refused REST publication does.
        const stopped: DeferredMarker = { ...current, step: 'stopped', failedStep: 'publish', publicationStopped: true, reason: failure.slice(0, 1000), notificationPending: true };
        const stored = await write(stopped, row.status === 'executing' ? { status: 'review' } : {});
        return { outcome: 'publish_failed' as const, failure, stopped, stored, status: row.status === 'executing' ? 'review' : row.status };
    });
    if (!recorded.stopped) return recorded.outcome;
    log.warn({ draftId, reason: recorded.failure }, 'The deferred publication of a generated plan failed');
    await deliverFailureNotification({ ...after, status: recorded.status, context_config: recorded.stored }, recorded.stopped, { database, log });
    return 'publish_failed';
}

/** A terminal outcome belongs to this run and this lease, not an earlier attempt with the same run id. */
function committedPublication(config: Config, marker: DeferredMarker): boolean {
    const receipt = config[PUBLICATION_RECEIPT_KEY] as Partial<DeferredPublicationReceipt> | undefined;
    return Boolean(marker.runId && marker.publishingAt && receipt?.runId === marker.runId &&
        receipt.publishingAt === marker.publishingAt && Array.isArray(config.executionResults) && typeof config.executedAt === 'string');
}

/** The publication's failure: the error it threw, or the issues `executeDraft` recorded as not created; null when it succeeded. */
function publicationFailure(thrown: string | null, failures: unknown): string | null {
    if (thrown) return thrown;
    if (!Array.isArray(failures) || !failures.length) return null;
    return `${failures.length} issue${failures.length === 1 ? '' : 's'} could not be fully published: `
        + failures.map(entry => `"${String((entry as { title?: unknown }).title ?? '')}" (${String((entry as { error?: unknown }).error ?? 'unknown error')})`).join('; ');
}
