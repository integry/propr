/**
 * The landing hook and recovery sweep of deferred generation (`planDeferredGeneration`): they find the
 * deferred plans to advance and advance each through `advanceDeferredPlan`.
 */
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';
import { selectSweepWindow } from './planSweepCursor.js';
import { MARKER_KEY, SETTING_KEY } from './planDeferredGenerationSetting.js';
import { advanceDeferredPlan, type DeferredGenerationOptions, type DeferredGenerationOutcome } from './planDeferredGeneration.js';

/** Advances the deferred plans that depend on a plan that just landed. */
export async function advanceDeferredDependents(landing: Pick<PlanLanding, 'draftId'>, options: DeferredGenerationOptions = {}): Promise<Record<string, DeferredGenerationOutcome>> {
    const database = options.database ?? db;
    const rows = await database('task_draft_dependencies as d').join('task_drafts as p', 'p.draft_id', 'd.draft_id')
        .where('d.depends_on_draft_id', landing.draftId).where('p.context_config', 'like', `%"${SETTING_KEY}":"generate%`)
        .select('p.draft_id') as Array<{ draft_id: string }>;
    const outcomes: Record<string, DeferredGenerationOutcome> = {};
    for (const row of rows) outcomes[row.draft_id] = await advanceDeferredPlan(row.draft_id, options);
    return outcomes;
}

/** At most this many deferred plans are advanced per sweep; each sweep continues where the last one stopped. */
const SWEEP_LIMIT = 10;

/**
 * Recovery sweep: advances deferred plans a landing hook never reached (another process, a crash) or a
 * stopped process left mid-chain: a draft whose prerequisites have all landed is generated, a generated
 * one is notified (`generate`) or published and started (`generate_and_start`), a published one is started.
 * A step whose work committed before the step was recorded (a generated plan still marked `generating`,
 * a published one still marked `publishing`) is recorded from the plan's state, never run again; a
 * publication left `executing` by a stopped process is finished from what it had published; a
 * requested start's outcome is recorded once it is known, and an owed failure notification is delivered.
 */
export async function advanceReadyDeferredPlans(options: DeferredGenerationOptions = {}): Promise<Record<string, DeferredGenerationOutcome>> {
    const database = options.database ?? db;
    const draftIds = await selectSweepWindow(database, 'deferred-plan-generation', SWEEP_LIMIT, () => database('task_drafts')
        // A generation event the chain owes (appended even when the setting was turned off since).
        .where(owed => owed.where('context_config', 'like', `%"pendingEvent":%`)
        // A failure notification that could not be recorded when the step failed (delivered even when the setting was turned off since).
        .orWhere('context_config', 'like', `%"notificationPending":true%`).orWhere(query => query
        .where('context_config', 'like', `%"${SETTING_KEY}":"generate%`)
        .where(query => query
            .where(draft => draft.where(status => status.where('status', 'draft').orWhereNull('status'))
                .whereNot('context_config', 'like', `%"${MARKER_KEY}":%`)
                .whereExists(database('task_draft_dependencies as d').whereRaw('?? = ??', ['d.draft_id', 'task_drafts.draft_id']).select(database.raw('1')))
                .whereNotExists(database('task_draft_dependencies as d').join('task_drafts as p', 'p.draft_id', 'd.depends_on_draft_id')
                    .whereRaw('?? = ??', ['d.draft_id', 'task_drafts.draft_id']).whereNull('p.landed_at').select(database.raw('1'))))
            .orWhere(draft => draft.where('status', 'review').where(step => step
                .where('context_config', 'like', `%"step":"generated"%`).orWhere('context_config', 'like', `%"step":"generating"%`)))
            .orWhere(draft => draft.where('status', 'executed').where(step => step
                .where('context_config', 'like', `%"step":"published"%`).orWhere('context_config', 'like', `%"step":"publishing"%`)))
            // A publication interrupted before or after its final (possibly failed) receipt.
            .orWhere(draft => draft.whereIn('status', ['executing', 'failed']).where('context_config', 'like', `%"step":"publishing"%`))
            // A requested start that ran, was refused or was withdrawn after the chain stopped watching it.
            .orWhere(draft => draft.whereNull('pending_start').where('context_config', 'like', `%"step":"start_requested"%`))))));
    const outcomes: Record<string, DeferredGenerationOutcome> = {};
    for (const draftId of draftIds) {
        try {
            outcomes[draftId] = await advanceDeferredPlan(draftId, options);
        } catch (error) {
            (options.log ?? logger).warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Failed to advance a deferred plan');
        }
    }
    return outcomes;
}

let unsubscribe: (() => void) | null = null;
const running = new Set<Promise<unknown>>();

/**
 * Subscribes deferred generation to plan landings (once per process). A generation takes minutes, so the
 * landing (a webhook, a merge) does not wait for it: it runs in the background of this process, and the
 * recovery sweep resumes it from its last step if the process stops.
 */
export function installDeferredPlanGeneration(options: DeferredGenerationOptions = {}): void {
    if (unsubscribe) return;
    unsubscribe = subscribePlanLanded(landing => {
        const run = advanceDeferredDependents(landing, options)
            .catch(error => (options.log ?? logger).warn({ draftId: landing.draftId, error: (error as Error)?.message ?? String(error) }, 'Failed to advance the deferred plans of a landed plan'))
            .finally(() => running.delete(run));
        running.add(run);
    });
}

let sweeping: Promise<unknown> | null = null;

/**
 * Starts the recovery sweep in the background of this process unless one is still running, so the
 * caller's own sweep (it runs every minute) is not held up by a generation that takes minutes.
 */
export function sweepDeferredPlansInBackground(options: DeferredGenerationOptions = {}): void {
    if (sweeping) return;
    const run = advanceReadyDeferredPlans(options)
        .catch(error => (options.log ?? logger).warn({ error: (error as Error)?.message ?? String(error) }, 'Failed to sweep deferred plans'))
        .finally(() => { running.delete(run); sweeping = null; });
    sweeping = run;
    running.add(run);
}

/** Resolves once the deferred chains the landing hook or the background sweep started in this process have settled (tests, shutdown). */
export async function deferredPlanGenerationIdle(): Promise<void> {
    while (running.size) await Promise.all([...running]);
}

/** Removes the landing subscription (tests and shutdown). */
export function uninstallDeferredPlanGeneration(): void {
    unsubscribe?.();
    unsubscribe = null;
}
