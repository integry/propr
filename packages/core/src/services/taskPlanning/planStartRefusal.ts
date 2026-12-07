/**
 * Refused automatic starts of waiting plans, and the record they owe.
 *
 * A refused start owes one `plan` / `start_refused` event and one Inbox notification (when the
 * repository's notifications are on). The refusal is stored on the plan
 * (`task_drafts.start_refusals`) in the same transaction that releases the start's claim, so the
 * obligation outlives a failed journal append, a failed notification or a stopped process. It is
 * removed only once both are recorded; until then the recovery sweep records what is missing
 * (both are deduplicated on the refusal's key, so a retry never duplicates them). The refused
 * start itself is never run again.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { planLabel, repositoryNotificationsEnabled } from './epicQueueBlockedNotify.js';
import { selectSweepWindow } from './planSweepCursor.js';

type Log = Pick<typeof logger, 'info' | 'warn'>;

/** A refusal whose event and notification are owed. */
export interface PlanStartRefusal {
    /** Deduplication key of the event and the notification. */
    key: string;
    code: string;
    reason: string;
    source: string;
    /** Who the notification goes to: the plan owner, else the requester. */
    userId: string;
    refusedAt: string;
    /** `generate_and_start`: the start a deferred generation requested after generating and publishing the plan. */
    origin?: 'generate_and_start';
}

/** At most this many undelivered refusals are kept per plan (the oldest are dropped). */
const MAX_STORED_REFUSALS = 20;

export function parseStartRefusals(raw: unknown): PlanStartRefusal[] {
    if (typeof raw !== 'string' || !raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed.filter((entry): entry is PlanStartRefusal => Boolean(entry && typeof entry.key === 'string')) : [];
    } catch {
        return [];
    }
}

/**
 * Adds a refusal to the plan's owed refusals, inside the caller's transaction (the one releasing
 * the start's claim). A refusal already stored under the same key is kept once.
 */
export async function storeStartRefusal(trx: Knex, draftId: string, refusal: PlanStartRefusal): Promise<void> {
    const row = await trx('task_drafts').where({ draft_id: draftId }).first('start_refusals') as { start_refusals?: unknown } | undefined;
    if (!row) return;
    const stored = parseStartRefusals(row.start_refusals).filter(entry => entry.key !== refusal.key);
    await trx('task_drafts').where({ draft_id: draftId }).update({ start_refusals: JSON.stringify([...stored, refusal].slice(-MAX_STORED_REFUSALS)) });
}

type Draft = { repository?: string | null; user_id?: string | null; name?: string | null };

/** Records one refusal's event and notification; true once both are recorded (or not owed). */
async function recordRefusal(draftId: string, draft: Draft, refusal: PlanStartRefusal, { database, log }: { database: Knex; log: Log }): Promise<boolean> {
    if (!draft.repository) return true;
    const appended = await appendRepositoryEvent(database, {
        repository: draft.repository, domain: 'plan', type: 'start_refused', entityId: draftId, planId: draftId,
        payload: { code: refusal.code, reason: refusal.reason, source: refusal.source }, dedupeKey: refusal.key, occurredAt: refusal.refusedAt,
    }, { log });
    let notified = false;
    try {
        if (await repositoryNotificationsEnabled(draft.repository)) {
            const { NotificationService } = await import('../notificationService.js');
            await new NotificationService({ database }).createNotificationEvent({
                deduplicationKey: refusal.key,
                kind: 'plan',
                severity: 'warning',
                target: { type: 'plan', repository: draft.repository, draftId },
                ...(refusal.origin === 'generate_and_start' ? {
                    title: 'Generated plan did not start',
                    body: `${planLabel(draft, 'Your plan')} was generated and published after its prerequisite plans landed, but the start step was refused: ${refusal.reason} `
                        + 'Its issues are published and nothing was started; start it from the Planner once the cause is fixed.',
                } : {
                    title: 'Plan did not start after its prerequisites landed',
                    body: `${planLabel(draft, 'Your plan')} was waiting for its prerequisite plans. They have landed, but the start was refused: ${refusal.reason} `
                        + 'The plan is no longer waiting; start it again once the cause is fixed.',
                }),
                actions: ['dismiss'],
                metadata: { event: 'plan.start_refused', code: refusal.code, source: refusal.source },
                occurredAt: refusal.refusedAt,
            }, [{ userId: refusal.userId, pushEnabled: true }]);
        }
        notified = true;
    } catch (error) {
        log.warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Failed to notify a refused automatic plan start; it is retried');
    }
    return appended.status !== 'failed' && notified;
}

/**
 * Records the owed refusals of one plan and removes those recorded (compare-and-swap: a refusal
 * stored meanwhile is kept). Returns how many were recorded.
 */
export async function deliverStartRefusals(draftId: string, { database = db, log = logger }: { database?: Knex; log?: Log } = {}): Promise<number> {
    const row = await database('task_drafts').where({ draft_id: draftId }).first('start_refusals', 'repository', 'user_id', 'name') as
        (Draft & { start_refusals?: unknown }) | undefined;
    const owed = parseStartRefusals(row?.start_refusals);
    if (!row || !owed.length) return 0;
    const recorded = new Set<string>();
    for (const refusal of owed) if (await recordRefusal(draftId, row, refusal, { database, log })) recorded.add(refusal.key);
    if (!recorded.size) return 0;
    for (let attempt = 0; attempt < 3; attempt++) {
        const current = await database('task_drafts').where({ draft_id: draftId }).first('start_refusals') as { start_refusals?: unknown } | undefined;
        if (!current || typeof current.start_refusals !== 'string') break;
        const remaining = parseStartRefusals(current.start_refusals).filter(entry => !recorded.has(entry.key));
        const changed = await database('task_drafts').where({ draft_id: draftId, start_refusals: current.start_refusals })
            .update({ start_refusals: remaining.length ? JSON.stringify(remaining) : null });
        if (changed) break;
    }
    return recorded.size;
}

/**
 * Recovery: records the refusals still owed, up to `limit` plans per call, continuing after the plans
 * the previous call selected. Returns how many were recorded.
 */
export async function deliverPendingStartRefusals({ database = db, log = logger, limit = 50 }: { database?: Knex; log?: Log; limit?: number } = {}): Promise<number> {
    // A rotating window: refusals whose record keeps failing do not keep the ones after them from being recorded.
    const draftIds = await selectSweepWindow(database, 'owed-start-refusals', limit, () => database('task_drafts').whereNotNull('start_refusals'));
    let recorded = 0;
    for (const draftId of draftIds) {
        try {
            recorded += await deliverStartRefusals(draftId, { database, log });
        } catch (error) {
            log.warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Failed to record a refused plan start');
        }
    }
    return recorded;
}
