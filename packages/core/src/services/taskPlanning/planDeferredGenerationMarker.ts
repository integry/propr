/**
 * The record of the deferred-generation chain (`planDeferredGeneration`): reading the plan, the marker
 * in `context_config.deferredGeneration` and its compare-and-swap updates, the notifications a failed
 * step owes (kept owed in the marker until recorded), and the outcome of a requested start read from
 * the plan's durable start state.
 */
import type { Knex } from 'knex';
import type logger from '../../utils/logger.js';
import { planLabel, repositoryNotificationsEnabled } from './epicQueueBlockedNotify.js';
import { lockPlanRow } from './planStartAdmission.js';
import { parseStartRefusals } from './planStartRefusal.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { markerOf, MARKER_KEY, parseConfig, type DeferredMarker } from './planDeferredGenerationSetting.js';
import type { WaitingStartOutcome } from './planWaitingStart.js';

export type Log = Pick<typeof logger, 'info' | 'warn'>;

export type DraftRow = {
    draft_id: string; repository?: string | null; user_id?: string | null; name?: string | null; status?: string | null;
    context_config?: unknown; initial_prompt?: string | null; plan_json?: unknown; generation_trace?: unknown; pending_start?: unknown;
};

const DRAFT_COLUMNS = ['draft_id', 'repository', 'user_id', 'name', 'status', 'context_config', 'initial_prompt', 'plan_json', 'generation_trace', 'pending_start'];

export async function readDraft(database: Knex, draftId: string): Promise<DraftRow | undefined> {
    return database('task_drafts').where({ draft_id: draftId }).first(DRAFT_COLUMNS) as Promise<DraftRow | undefined>;
}

/**
 * Records the chain's step (compare-and-swap on the plan's context and status as read), with `extra`
 * column updates; returns the stored context, or null when the plan changed meanwhile.
 */
export async function updateMarker(database: Knex, { draftId, from, marker, extra = {} }: {
    draftId: string; from: { context_config: unknown; status?: string }; marker: DeferredMarker; extra?: Record<string, unknown>;
}): Promise<string | null> {
    const config = JSON.stringify({ ...parseConfig(from.context_config), [MARKER_KEY]: marker });
    const query = database('task_drafts').where({ draft_id: draftId, context_config: from.context_config as string });
    if (from.status) query.where({ status: from.status });
    return Number(await query.update({ context_config: config, ...extra, updated_at: database.fn.now() })) === 1 ? config : null;
}

/**
 * Records the outcome of this run's generation under the plan row's lock: the plan must still be at
 * `status` with this run's generation trace and its marker at `generating` for the run, checked on the
 * row as it is now (not as it was read before). The marker and `extra` columns are written over the
 * context as it is now, so a setting saved meanwhile (`onPrerequisitesLanded: 'none'` is allowed at any
 * status) is kept and does not make the outcome be dropped. Returns the plan as stored, or null when the
 * plan is no longer this run's (aborted, reset or replaced).
 */
export async function recordGenerationOutcome(database: Knex, { draftId, runId, status, build }: {
    draftId: string; runId: string; status: string;
    build: (row: DraftRow) => { marker: DeferredMarker; extra?: Record<string, unknown> };
}): Promise<DraftRow | null> {
    return database.transaction(async trx => {
        const row = await lockPlanRow<DraftRow>(trx, draftId, DRAFT_COLUMNS);
        if (!row || row.status !== status || parseConfig(row.generation_trace).runId !== runId) return null;
        const config = parseConfig(row.context_config);
        const current = markerOf(config);
        if (current?.runId !== runId || current.step !== 'generating') return null;
        const { marker, extra = {} } = build(row);
        const context = JSON.stringify({ ...config, [MARKER_KEY]: marker });
        await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: context, ...extra, updated_at: trx.fn.now() });
        return { ...row, ...extra, context_config: context } as DraftRow;
    });
}

/**
 * Replaces the chain's marker when it is still `expected` (compare-and-swap on the marker alone, under
 * the plan row's lock), keeping the rest of the context as it is now: used where other writers (the
 * start, a settings change) may have changed the plan's context since it was read. The owed generation
 * event is the marker's bookkeeping, not its step: one delivered meanwhile (`deliverPendingEvent`) does
 * not make the marker another one, and `next` keeps the obligation as it is now.
 */
export async function replaceMarker(database: Knex, draftId: string, expected: DeferredMarker, next: DeferredMarker): Promise<boolean> {
    return database.transaction(async trx => {
        const row = await lockPlanRow<{ context_config?: unknown }>(trx, draftId, ['context_config']);
        if (!row) return false;
        const config = parseConfig(row.context_config);
        const current = markerOf(config);
        if (!current || !sameMarker(current, expected)) return false;
        await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify({ ...config, [MARKER_KEY]: withEventOf(current, next) }), updated_at: trx.fn.now() });
        return true;
    });
}

/**
 * Whether two markers name the same step of the same run: compared without the owed generation event,
 * which the sweep may deliver (and remove) while another process holds the step.
 */
export function sameMarker(left: DeferredMarker, right: DeferredMarker): boolean {
    const canonical = (marker: DeferredMarker) => JSON.stringify(Object.entries(marker).filter(([key, value]) => value !== undefined && key !== 'pendingEvent')
        .sort(([a], [b]) => a.localeCompare(b)));
    return canonical(left) === canonical(right);
}

/** `next` with the event obligation `current` holds now (none once it was delivered). */
export function withEventOf(current: DeferredMarker, next: DeferredMarker): DeferredMarker {
    const merged: DeferredMarker = { ...next };
    delete merged.pendingEvent;
    if (current.pendingEvent) merged.pendingEvent = current.pendingEvent;
    return merged;
}

/**
 * Appends the terminal generation event the marker owes (deduplicated on its key) and then removes the
 * obligation from whatever marker of this run the plan holds now (the chain may have moved on); one that
 * cannot be appended now stays owed and the sweep appends it. Returns the marker without the obligation,
 * or null when it is still owed.
 */
export async function deliverPendingEvent(draft: DraftRow, marker: DeferredMarker, { database, log }: { database: Knex; log: Log }): Promise<DeferredMarker | null> {
    const pending = marker.pendingEvent;
    if (!pending) return marker;
    if (draft.repository) {
        const appended = await appendRepositoryEvent(database, {
            repository: String(draft.repository), domain: 'plan', type: pending.type, entityId: draft.draft_id, planId: draft.draft_id,
            payload: pending.payload, dedupeKey: pending.dedupeKey,
        }, { log });
        if (appended.status === 'failed') return null;
    }
    const delivered: DeferredMarker = { ...marker };
    delete delivered.pendingEvent;
    await database.transaction(async trx => {
        const row = await lockPlanRow<{ context_config?: unknown }>(trx, draft.draft_id, ['context_config']);
        const config = parseConfig(row?.context_config);
        const current = markerOf(config);
        if (!current || current.runId !== marker.runId || current.pendingEvent?.dedupeKey !== pending.dedupeKey) return;
        const cleared: DeferredMarker = { ...current };
        delete cleared.pendingEvent;
        await trx('task_drafts').where({ draft_id: draft.draft_id }).update({ context_config: JSON.stringify({ ...config, [MARKER_KEY]: cleared }), updated_at: trx.fn.now() });
    });
    return delivered;
}

/** The notification a failed step owes, named after the step. */
export function failureNotification(draft: DraftRow, marker: DeferredMarker): Parameters<typeof notify>[2] {
    const draftId = draft.draft_id;
    const plan = planLabel(draft, 'Your plan');
    const reason = marker.reason ?? 'unknown reason.';
    if (marker.failedStep === 'generation') {
        return {
            key: `plan-generation-failed:${draftId}:${marker.runId}`, severity: 'warning', event: 'plan.generation_failed',
            title: 'Plan generation failed after its prerequisites landed',
            body: `${plan} was to be generated when its prerequisite plans landed, but the generation step failed: ${reason} `
                + 'Nothing was published. Generate the plan again from the Planner once the cause is fixed.',
        };
    }
    if (marker.failedStep === 'publish' && marker.publishedIssues?.length) {
        return {
            key: `plan-publication-interrupted:${draftId}:${marker.runId}`, severity: 'warning', event: 'plan.publish_failed',
            title: 'Plan publication was interrupted',
            body: `${plan} was generated after its prerequisite plans landed, but the publish step failed: ${reason} `
                + 'The plan is marked failed for you to finish: check the issues it created on GitHub before publishing or starting anything from the Planner.',
        };
    }
    if (marker.failedStep === 'publish') {
        return {
            key: `plan-publish-failed:${draftId}:${marker.runId}`, severity: 'warning', event: 'plan.publish_failed',
            title: 'Generated plan was not published',
            body: `${plan} was generated after its prerequisite plans landed, but the publish step failed: ${reason} `
                + 'Nothing was started. Review the plan and publish or start it from the Planner.',
        };
    }
    return {
        key: `plan-start-failed:${draftId}:${marker.runId}`, severity: 'warning', event: 'plan.start_refused',
        title: 'Generated plan did not start', body: `${plan} was generated and published, but the start step failed: ${reason} Start it from the Planner.`,
    };
}

/**
 * Records the notification a stopped chain owes (deduplicated on its key) and then removes the
 * obligation from the marker; one that cannot be recorded now stays owed and the sweep delivers it.
 */
export async function deliverFailureNotification(draft: DraftRow, marker: DeferredMarker, { database, log }: { database: Knex; log: Log }): Promise<boolean> {
    if (!(await notify(database, draft, failureNotification(draft, marker), log))) return false;
    const delivered: DeferredMarker = { ...marker };
    delete delivered.notificationPending;
    // Compare-and-swap on the marker: a chain that moved on meanwhile is left as it is.
    await replaceMarker(database, draft.draft_id, marker, delivered);
    return true;
}

/** The deduplication key of the refusal the waiting-start path records for a start stored at `requestedAt`. */
const refusalKey = (draftId: string, requestedAt: string) => `plan-start-refused:${draftId}:${requestedAt}`;

/** The reason of the refusal recorded for the start stored at `requestedAt`: owed on the plan, or journaled; null when there is none. */
export async function findStartRefusal(database: Knex, draft: DraftRow, requestedAt: string): Promise<{ reason: string } | null> {
    const key = refusalKey(draft.draft_id, requestedAt);
    const row = await database('task_drafts').where({ draft_id: draft.draft_id }).first('start_refusals') as { start_refusals?: unknown } | undefined;
    const owed = parseStartRefusals(row?.start_refusals).find(entry => entry.key === key);
    if (owed) return { reason: owed.reason };
    if (!draft.repository) return null;
    const event = await database('repository_events').where({ repository: draft.repository, dedupe_key: key }).first('payload') as { payload?: unknown } | undefined;
    if (!event) return null;
    const reason = parseConfig(event.payload).reason;
    return { reason: typeof reason === 'string' && reason ? reason : 'The start was refused.' };
}

/** `stopped` at the start step: the waiting-start refusal path owes (and delivers) its notification, so none is owed here. */
export function refusedMarker(marker: DeferredMarker, refusal: { reason: string } | null): DeferredMarker {
    const stopped: DeferredMarker = { ...marker, step: 'stopped', failedStep: 'start', reason: (refusal?.reason ?? 'The start was refused.').slice(0, 1000) };
    delete stopped.notificationPending;
    return stopped;
}

/**
 * The outcome of a requested start the chain did not see finish (it ran later, in the waiting-start
 * sweep, or this process stopped first), from the plan's durable start state: still stored is still
 * pending; a recorded refusal is `stopped`; a dispatched issue or an execution queue is `done`; with
 * neither, the stored start was withdrawn before it ran (`stopped`).
 */
export async function reconcileRequestedStart(draft: DraftRow, marker: DeferredMarker, database: Knex): Promise<WaitingStartOutcome | 'in_progress'> {
    if (draft.pending_start) return 'in_progress';
    const draftId = draft.draft_id;
    const refusal = marker.requestedAt ? await findStartRefusal(database, draft, marker.requestedAt) : null;
    if (refusal) {
        await replaceMarker(database, draftId, marker, refusedMarker(marker, refusal));
        return 'refused';
    }
    const dispatched = await database('plan_issues').where({ draft_id: draftId }).whereNot('status', 'pending').first('id');
    const queued = await database('epic_execution_queues').where({ draft_id: draftId }).first('execution_id');
    if (dispatched || queued) {
        await replaceMarker(database, draftId, marker, { ...marker, step: 'done' });
        return 'started';
    }
    await replaceMarker(database, draftId, marker,
        { ...marker, step: 'stopped', failedStep: 'start', reason: 'The stored start was withdrawn before it ran; nothing was started.' });
    return 'not_waiting';
}

/** Records one Inbox notification to the plan owner (deduplicated on `key`); true once recorded or not owed. */
export async function notify(database: Knex, draft: DraftRow, notification: { key: string; severity: 'info' | 'warning'; event: string; title: string; body: string }, log: Log): Promise<boolean> {
    if (!draft.repository || !draft.user_id) return true;
    try {
        if (!(await repositoryNotificationsEnabled(draft.repository))) return true;
        const { NotificationService } = await import('../notificationService.js');
        await new NotificationService({ database }).createNotificationEvent({
            deduplicationKey: notification.key, kind: 'plan', severity: notification.severity,
            target: { type: 'plan', repository: draft.repository, draftId: draft.draft_id },
            title: notification.title, body: notification.body, actions: ['dismiss'],
            metadata: { event: notification.event },
            occurredAt: new Date().toISOString(),
        }, [{ userId: draft.user_id, pushEnabled: true }]);
        return true;
    } catch (error) {
        log.warn({ draftId: draft.draft_id, error: (error as Error)?.message ?? String(error) }, 'Failed to notify the owner of a deferred plan');
        return false;
    }
}
