import { claimPlannerOperation, hasOutstandingPlannerOperation, withPlannerOperationCompletion } from './plannerOperationFence.js';
/**
 * Deferred generation: a plan with a brief and no generated items can be generated when its last
 * prerequisite plan lands, against the base branch as it is then (`onPrerequisitesLanded`).
 *
 * | `onPrerequisitesLanded` | When the last prerequisite lands |
 * |---|---|
 * | `none` (default) | nothing beyond a waiting start (`planWaitingStart`) |
 * | `generate` | the plan is generated and left at Review, with one Inbox notification |
 * | `generate_and_start` | the plan is generated, published, and started with its stored execution settings |
 *
 * The chain runs in core, where the recovery sweep runs: generation calls `generatePlan`, publication
 * calls `executeDraft` (the REST publication; the MCP `publish_plan` loop is bound to an MCP caller and
 * is not reused), and the start is stored as the plan's `pending_start` and run through
 * `startWaitingPlan`, i.e. through the start path the setting was saved on (`implement_plan` or the
 * REST start), so preflight, the spend ceiling and the pause rules apply as for any start.
 *
 * The plan's `status` is the step record (`draft` → `generating` → `review` → `executing` →
 * `executed`), with one small marker in `context_config.deferredGeneration` naming the run and the
 * last step this chain completed, so a chain stopped by a process restart resumes from that step
 * (the recovery sweep) and never repeats one: a plan whose generation never started is generated; a
 * generated `generate_and_start` plan that was not published is published and started; a published
 * one whose start was not requested is started; a publication whose process stopped (the plan still `executing`
 * once its claim's lease lapsed) is published and started only when it created no issue, and is otherwise
 * stopped with the plan `failed`, one `generation_failed` event and one notification, for a person to finish
 * (`recoverInterruptedPublication`). A failed step stops the chain where it failed, leaves
 * the plan as that step leaves it, and sends one Inbox notification naming the step and the reason
 * (owed in the marker until it is recorded, so the sweep delivers one that could not be recorded then).
 * A step whose work committed before the marker recorded it is recorded from the plan's state by the
 * sweep, never run again. The `generated` or `generation_failed` event is owed in the marker with the step
 * that records the generation's outcome, so the sweep appends one a stop left out. Nothing is retried automatically: saving the setting again re-arms a plan that is back at draft.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { getSafePlannerFailureMessage } from '../planning/plannerFailureMessage.js';
import { listPlanPrerequisites } from './planPrerequisites.js';
import {
    deliverFailureNotification, deliverPendingEvent, findStartRefusal, notify, readDraft, reconcileRequestedStart, recordGenerationOutcome, refusedMarker, replaceMarker, updateMarker,
    type DraftRow, type Log,
} from './planDeferredGenerationMarker.js';
import { planLabel } from './epicQueueBlockedNotify.js';
import { lockPlanRow } from './planStartAdmission.js';
import { startWaitingPlan, type PlanStartRequest, type PlanStartRunner, type WaitingStartOutcome } from './planWaitingStart.js';
import { publishedIssuesOfPlan, readPublicationEvidence, type DeferredPublicationEvidence } from './planDeferredPublicationEvidence.js';
import { finishPublication, parsePlanItems } from './planDeferredPublicationOutcome.js';
import type { DeferredPublicationClaim } from '../taskExecutionPublication.js';
import {
    deferredStartArgs, hasPlanItems, markerOf, MARKER_KEY, parseConfig, REQUESTER_KEY, settingOf, storedDeferredExecutionSettings,
    type DeferredMarker, type DeferredStartRequester, type OnPrerequisitesLanded,
} from './planDeferredGenerationSetting.js';

export * from './planDeferredGenerationSetting.js';
export * from './planDeferredGenerationSweep.js';

/** Generates the plan of the given run: on success the plan is at `review` with its items (as `generatePlan` leaves it). */
export type DeferredPlanGenerator = (input: { draftId: string; runId: string; repository: string; baseBranch: string | null; importing: boolean }) => Promise<void>;

/** Publishes the plan's items as GitHub issues (the REST publication, `executeDraft`). */
export type DeferredPlanPublisher = (draftId: string, userId: string, correlationId: string, claim: DeferredPublicationClaim) => Promise<{ success: boolean; results?: unknown[] }>;

/**
 * How long a publication claim belongs to the process that took it. A plan still `executing` under the chain's
 * `publishing` step after this long was left by a process that stopped: the recovery sweep resumes it when it
 * created no issue, and otherwise stops it for a person to finish.
 */
export const DEFERRED_PUBLICATION_LEASE_MS = 30 * 60_000;

export interface DeferredGenerationOptions {
    database?: Knex;
    log?: Log;
    /** Overrides the generator (tests). */
    generate?: DeferredPlanGenerator;
    /** Overrides the publisher (tests). */
    publish?: DeferredPlanPublisher;
    /** Overrides how an interrupted publication's evidence is read (tests). */
    publicationEvidence?: DeferredPublicationEvidence;
    /** Overrides the registered start runner (tests). */
    run?: PlanStartRunner;
    now?: () => number;
}

/** What one attempt to advance a deferred plan did. */
export type DeferredGenerationOutcome =
    | 'not_deferred' | 'not_ready' | 'in_progress'
    | 'generated' | 'generation_failed' | 'publish_failed'
    | WaitingStartOutcome;

/** Plans this process is advancing now: a sweep or a second landing does not enter them again. */
const advancing = new Set<string>();

let generatorOverride: DeferredPlanGenerator | null = null;
let publisherOverride: DeferredPlanPublisher | null = null;
let evidenceOverride: DeferredPublicationEvidence | null = null;

/** Replaces the default generator, publisher and publication evidence of this process (tests); null restores the defaults. */
export function setDeferredGenerationDependencies(deps: {
    generate?: DeferredPlanGenerator | null; publish?: DeferredPlanPublisher | null; publicationEvidence?: DeferredPublicationEvidence | null;
}): void {
    if (deps.generate !== undefined) generatorOverride = deps.generate;
    if (deps.publish !== undefined) publisherOverride = deps.publish;
    if (deps.publicationEvidence !== undefined) evidenceOverride = deps.publicationEvidence;
}

/** The default generator: the repository at the base branch head, then `generatePlan` under the planner abort context. */
const defaultGenerator: DeferredPlanGenerator = async ({ draftId, runId, repository, baseBranch, importing }) => {
    const [{ getGitHubInstallationToken }, { ensureRepoCloned }, { generatePlan }, { runWithPlannerAbortContext }] = await Promise.all([
        import('../../auth/githubAuth.js'), import('../../git/repoManager.js'), import('../taskPlanningService.js'),
        import('../../claude/docker/dockerAbortController.js'),
    ]);
    const [owner, repoName] = repository.split('/');
    if (!owner || !repoName) throw new Error(`Invalid repository format: ${repository}`);
    const authToken = await getGitHubInstallationToken();
    const worktreePath = importing ? undefined : await ensureRepoCloned({
        repoUrl: `https://github.com/${owner}/${repoName}.git`, owner, repoName, authToken, ...(baseBranch ? { baseBranch } : {}),
    });
    await runWithPlannerAbortContext(draftId, runId, () => generatePlan({ draftId, worktreePath, githubToken: authToken, correlationId: runId, runId }));
};

const defaultPublisher: DeferredPlanPublisher = async (draftId, userId, correlationId, claim) => {
    const { executeDraft } = await import('../taskExecutionService.js');
    return executeDraft(draftId, userId, correlationId, claim);
};

/**
 * Advances a deferred plan from the step it is at: generates a plan whose prerequisites have all
 * landed and whose generation never started; for `generate`, notifies that a generated plan is ready;
 * for `generate_and_start`, publishes a generated plan and starts a published one. Each step is taken
 * with a compare-and-swap on the plan row, so it runs once however many processes see the landing.
 */
export async function advanceDeferredPlan(draftId: string, options: DeferredGenerationOptions = {}): Promise<DeferredGenerationOutcome> {
    if (advancing.has(draftId)) return 'in_progress';
    advancing.add(draftId);
    try {
        return await advance(draftId, options);
    } finally {
        advancing.delete(draftId);
    }
}

async function advance(draftId: string, options: DeferredGenerationOptions): Promise<DeferredGenerationOutcome> {
    const context = { ...options, database: options.database ?? db, log: options.log ?? logger };
    let outcome: DeferredGenerationOutcome = 'not_ready';
    // Each pass takes one step; a step that completes lets the next pass take the following one.
    for (let pass = 0; pass < 8; pass++) {
        const draft = await readDraft(context.database, draftId);
        if (!draft) return 'not_deferred';
        const config = parseConfig(draft.context_config);
        // An owed generation event is appended first, even when the setting was turned off since.
        const owing = markerOf(config);
        if (owing?.pendingEvent && await deliverPendingEvent(draft, owing, context)) continue;
        // So is an owed failure notification: it reports a step that already failed, and nothing is resumed.
        const stopped = markerOf(config);
        if (stopped?.step === 'stopped' && stopped.notificationPending) {
            await deliverFailureNotification(draft, stopped, context);
            return stoppedOutcome(stopped);
        }
        const setting = settingOf(config);
        if (setting === 'none') return 'not_deferred';
        const step = await generationStep(draft, setting, markerOf(config), context) ?? await laterStep(draft, setting, markerOf(config), context);
        if (!step) return outcome;
        if ('done' in step) return step.done;
        if (step.next) outcome = step.next;
    }
    return outcome;
}

/** What one step did: the chain stops (`done`), or goes on to the next step (`next`, the outcome so far); null when no step applies. */
type StepResult = { done: DeferredGenerationOutcome } | { next?: DeferredGenerationOutcome } | null;
type StepContext = DeferredGenerationOptions & { database: Knex; log: Log };

/** The generation steps: generate a ready draft, record a generation that completed unrecorded, then notify or publish. */
async function generationStep(draft: DraftRow, setting: OnPrerequisitesLanded, marker: DeferredMarker | null, context: StepContext): Promise<StepResult> {
    const status = draft.status ?? 'draft';
    if (!marker && status === 'draft') {
        const generated = await generateDeferredPlan(draft, setting, context);
        return generated === 'generated' ? { next: 'generated' } : { done: generated };
    }
    if (status !== 'review') return null;
    // The generation committed (the plan is at Review for this run) before its step was recorded: a stop in between.
    if (marker?.step === 'generating' && await hasOutstandingPlannerOperation(context.database, draft.draft_id)) return { done: 'in_progress' };
    if (marker?.step === 'generating') return await recordGenerated(draft, marker, setting, context) ? { next: 'generated' } : { done: 'in_progress' };
    if (marker?.step !== 'generated') return null;
    if (setting === 'generate') {
        await notifyGenerated(draft, marker, context);
        return { done: 'generated' };
    }
    const published = await publishDeferredPlan(draft, marker, context);
    return published === 'published' || published === 'moved' ? {} : { done: published };
}

/** The later steps: record a publication that completed unrecorded, request the start, record its outcome. */
async function laterStep(draft: DraftRow, setting: OnPrerequisitesLanded, marker: DeferredMarker | null, context: StepContext): Promise<StepResult> {
    const executed = draft.status === 'executed';
    // A terminal publication may have committed before its step was recorded. Its exact
    // receipt, not the independently updated draft status, proves it is safe to settle.
    if (marker?.step === 'publishing' && (executed || draft.status === 'failed')) {
        const published = await finishPublication(draft, marker, { source: 'sweep' }, context);
        return published === 'published' || published === 'moved' ? {} : { done: published };
    }
    // The publication's process stopped while the plan was `executing` (before or during `executeDraft`).
    if (marker?.step === 'publishing' && draft.status === 'executing') return await recoverInterruptedPublication(draft, marker, setting, context);
    if (marker?.step === 'published' && executed && setting === 'generate_and_start') return { done: await requestDeferredStart(draft, marker, context) };
    if (marker?.step === 'start_requested') return { done: await reconcileRequestedStart(draft, marker, context.database) };
    return null;
}

/** The outcome a stopped chain reports: the step that failed. */
function stoppedOutcome(marker: DeferredMarker): DeferredGenerationOutcome {
    return marker.failedStep === 'generation' ? 'generation_failed' : marker.failedStep === 'publish' ? 'publish_failed' : 'refused';
}

/** Whether the plan has prerequisites and every one has landed. */
async function prerequisitesLanded(database: Knex, draftId: string): Promise<boolean> {
    const prerequisites = await listPlanPrerequisites(draftId, { database });
    return prerequisites.length > 0 && prerequisites.every(prerequisite => prerequisite.landedAt);
}

class GenerationStartNotStored extends Error {}

/** Claims a ready draft for a deferred generation (`draft` → `generating`, one `generation_started` event), under the plan row's lock. */
async function claimDeferredGeneration(draft: DraftRow, setting: OnPrerequisitesLanded,
    { runId, startedAt, config, importing }: { runId: string; startedAt: string; config: Record<string, unknown>; importing: boolean },
    { database, log }: { database: Knex; log: Log }): Promise<'claimed' | 'in_progress' | 'not_ready'> {
    const draftId = draft.draft_id;
    const claim = database.transaction(async (trx): Promise<'claimed' | 'in_progress' | 'not_ready'> => {
        const row = await lockPlanRow<{ status?: string | null; context_config?: unknown }>(trx, draftId, ['status', 'context_config']);
        if (!row || (row.status ?? 'draft') !== 'draft' || row.context_config !== draft.context_config) return 'in_progress';
        // Checked again under the plan row's lock: a prerequisite change (it takes the same lock) is ordered
        // before this check (and seen) or after the claim, so an unlanded prerequisite added meanwhile holds the generation.
        if (!(await prerequisitesLanded(trx, draftId))) return 'not_ready';
        const changed = await claimPlannerOperation(trx, { draftId, runId, operation: 'generation' }, async () => Boolean(await trx('task_drafts').where({ draft_id: draftId })
            .where(query => query.where('status', 'draft').orWhereNull('status'))
            .update({
                status: 'generating',
                generation_trace: JSON.stringify({ steps: importing ? [{ name: 'import', status: 'pending' }] : [], startedAt, runId }),
                context_config: JSON.stringify({ ...config, [MARKER_KEY]: { runId, step: 'generating', startedAt } satisfies DeferredMarker }),
                updated_at: trx.fn.now(),
            })));
        if (!changed) return 'in_progress';
        const appended = await appendRepositoryEvent(trx, {
            repository: String(draft.repository), domain: 'plan', type: 'generation_started', entityId: draftId, planId: draftId,
            payload: { runId, onPrerequisitesLanded: setting }, dedupeKey: `plan-generation-started:${draftId}:${runId}`, occurredAt: startedAt,
        }, { log });
        // The start event commits with the claim or not at all (a failed append does not roll an SQLite
        // transaction back by itself): the plan stays at draft and a later sweep claims it again.
        if (appended.status === 'failed') throw new GenerationStartNotStored(appended.error);
        return 'claimed';
    });
    try {
        return await claim;
    } catch (error) {
        if (!(error instanceof GenerationStartNotStored)) throw error;
        log.warn({ draftId, error: error.message }, 'Could not record the start of a deferred generation; the plan stays at draft for a later sweep');
        return 'not_ready';
    }
}

function configuredDeferredBase(config: Record<string, unknown>): string | null {
    return typeof config.baseBranch === 'string' && config.baseBranch.trim() ? config.baseBranch.trim() : null;
}

/** Claims and runs the generation: `draft` → `generating` → `review`, or `failed` with one notification. */
async function generateDeferredPlan(draft: DraftRow, setting: OnPrerequisitesLanded, options: DeferredGenerationOptions & { database: Knex; log: Log }): Promise<DeferredGenerationOutcome> {
    const { database, log } = options;
    const draftId = draft.draft_id;
    if (!String(draft.initial_prompt ?? '').trim() || hasPlanItems(draft.plan_json)) return 'not_ready';
    if (!(await prerequisitesLanded(database, draftId))) return 'not_ready';
    const runId = randomUUID();
    const startedAt = new Date((options.now ?? Date.now)()).toISOString();
    const config = parseConfig(draft.context_config);
    const importing = config.mode === 'import';
    const claimed = await claimDeferredGeneration(draft, setting, { runId, startedAt, config, importing }, { database, log });
    if (claimed !== 'claimed') return claimed;
    log.info({ draftId, runId, setting }, 'Generating a deferred plan: its prerequisites have landed');
    const generate = options.generate ?? generatorOverride ?? defaultGenerator;
    const outcome = await withPlannerOperationCompletion(database, draftId, runId, async () => {
        try {
          await generate({ draftId, runId, repository: String(draft.repository), baseBranch: configuredDeferredBase(config), importing });
          return 'generated' as const;
        } catch (error) {
          log.warn({ draftId, runId, error: (error as Error)?.message ?? String(error) }, 'The deferred generation of a plan failed');
          await recordGenerationFailure({ draftId, runId, setting, error }, { database, log });
          return 'generation_failed' as const;
        }
    });
    if (outcome === 'generation_failed') return outcome;
    if (await hasOutstandingPlannerOperation(database, draftId)) return 'in_progress';
    const generated = await readDraft(database, draftId);
    const marker = generated ? markerOf(parseConfig(generated.context_config)) : null;
    // Aborted, reset or replaced meanwhile: the plan is no longer this run's to advance.
    if (!generated || marker?.runId !== runId || marker.step !== 'generating') return 'in_progress';
    return await recordGenerated(generated, marker, setting, { database, log }) ? 'generated' : 'in_progress';
}

/**
 * Records a completed generation (`generating` → `generated`, one `generated` event): the plan is at
 * Review and its generation trace is this run's. Used right after the generation and by the recovery
 * of a generation that completed before the step was recorded; the compare-and-swap records it once.
 */
async function recordGenerated(draft: DraftRow, marker: DeferredMarker, setting: OnPrerequisitesLanded, { database, log }: { database: Knex; log: Log }): Promise<boolean> {
    const draftId = draft.draft_id;
    // Another run (a manual regeneration) owns a plan whose trace is not this run's.
    if (draft.status !== 'review' || parseConfig(draft.generation_trace).runId !== marker.runId) return false;
    // The `generated` event is owed with the step: a stop (or a failed append) before it is in the journal leaves it for the sweep.
    // Recorded under the plan row's lock over the context as it is now: a setting saved since the plan was read is kept.
    let generated: DeferredMarker = marker;
    const stored = await recordGenerationOutcome(database, { draftId, runId: marker.runId, status: 'review', build: row => {
        generated = { ...marker, step: 'generated', pendingEvent: {
            type: 'generated', dedupeKey: `plan-generated:${draftId}:${marker.runId}`,
            payload: { runId: marker.runId, onPrerequisitesLanded: setting, itemCount: parsePlanItems(row.plan_json).length },
        } };
        return { marker: generated };
    } });
    if (!stored) return false;
    await deliverPendingEvent(stored, generated, { database, log });
    return true;
}

/** A failed generation: the plan is `failed` (as a failed manual generation leaves it), with one event and one notification. */
async function recordGenerationFailure({ draftId, runId, setting, error }: { draftId: string; runId: string; setting: OnPrerequisitesLanded; error: unknown },
    { database, log }: { database: Knex; log: Log }): Promise<void> {
    const reason = getSafePlannerFailureMessage(error);
    // The marker owes the `generation_failed` event and the notification with the step: the sweep delivers either if a stop leaves it out.
    const marker: DeferredMarker = { runId, step: 'stopped', failedStep: 'generation', reason, notificationPending: true, pendingEvent: {
        type: 'generation_failed', dedupeKey: `plan-generation-failed:${draftId}:${runId}`, payload: { runId, onPrerequisitesLanded: setting, reason },
    } };
    // Checked and written under the plan row's lock, over the context as it is now: a setting saved during
    // the generation is kept, and the failure is not dropped because the context changed since it was read.
    // An aborted or replaced run is no longer this chain's: the abort (or the new run) owns the plan's state.
    const stored = await recordGenerationOutcome(database, { draftId, runId, status: 'generating', build: row => {
        const trace = parseConfig(row.generation_trace);
        const steps = Array.isArray(trace.steps) ? trace.steps as Array<{ status?: string }> : [];
        const failedTrace = { ...trace, steps: steps.map(step => step.status === 'pending' || step.status === 'in_progress' ? { ...step, status: 'failed' } : step),
            runId, error: reason, failedAt: new Date().toISOString() };
        return { marker, extra: { status: 'failed', generation_trace: JSON.stringify(failedTrace) } };
    } });
    if (!stored) return;
    const delivered = await deliverPendingEvent(stored, marker, { database, log });
    // Still owed: the sweep appends the event first, then delivers the notification from the marker as it is then.
    if (!delivered) return;
    const current = await readDraft(database, draftId);
    if (current) await deliverFailureNotification(current, delivered, { database, log });
}

/** `generate`: one notification that the plan is ready for review, then the chain is done. */
async function notifyGenerated(draft: DraftRow, marker: DeferredMarker, { database, log }: { database: Knex; log: Log }): Promise<void> {
    const delivered = await notify(database, draft, {
        key: `plan-generated:${draft.draft_id}:${marker.runId}`, severity: 'info', event: 'plan.generated',
        title: 'Plan generated and ready for review',
        body: `${planLabel(draft, 'Your plan')} was generated against the base branch now that its prerequisite plans have landed. Review it, then publish and start it.`,
    }, log);
    // Kept at `generated` when the notification could not be recorded: the sweep tries it again (it is deduplicated).
    if (delivered) await updateMarker(database, { draftId: draft.draft_id, from: { context_config: draft.context_config, status: 'review' }, marker: { ...marker, step: 'done' } });
}

/** `generate_and_start`: publishes the generated plan through `executeDraft`. */
async function publishDeferredPlan(draft: DraftRow, marker: DeferredMarker, options: DeferredGenerationOptions & { database: Knex; log: Log }): Promise<DeferredGenerationOutcome | 'published' | 'moved'> {
    const { database } = options;
    const draftId = draft.draft_id;
    // The claim: `review` → `executing`, as a REST publication claims it, dated for its lease. A publication whose
    // process stops before it is recorded is reconciled by the sweep once the lease lapses (`recoverInterruptedPublication`).
    const publishing: DeferredMarker = { ...marker, step: 'publishing', publicationStopped: undefined, publishingAt: new Date((options.now ?? Date.now)()).toISOString() };
    if (!(await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'review' }, marker: publishing, extra: { status: 'executing' } }))) return 'in_progress';
    return runPublication(draft, publishing, options);
}

/** Runs the publisher under a `publishing` claim, then records its outcome. */
async function runPublication(draft: DraftRow, publishing: DeferredMarker,
    options: DeferredGenerationOptions & { database: Knex; log: Log }): Promise<'published' | 'publish_failed' | 'in_progress' | 'moved'> {
    const { database, log } = options;
    const draftId = draft.draft_id;
    if (!publishing.publishingAt) return 'in_progress';
    const publish = options.publish ?? publisherOverride ?? defaultPublisher;
    let failure: string | null = null;
    try {
        const result = await publish(draftId, String(draft.user_id), publishing.runId, { deferred: { runId: publishing.runId, publishingAt: publishing.publishingAt } });
        if (!result.success) failure = 'No issue could be created on GitHub.';
    } catch (error) {
        failure = (error as Error)?.message || String(error);
    }
    const after = await readDraft(database, draftId);
    if (!after) return 'publish_failed';
    return finishPublication(after, publishing, { source: 'callback', failure }, { database, log });
}

/**
 * A publication whose process stopped while the plan was `executing` under this chain's `publishing` step:
 * before `executeDraft` began, or after it created some issues. Once the claim's lease has lapsed (no process
 * runs it any more), the issues it created are read back (`readPublicationEvidence`). Only a publication that
 * created none is resumed: the claim is taken again (compare-and-swap) and the plan is published and started.
 * One that created some is not resumed or reconciled: the chain stops at publish, the plan is `failed`, and
 * one `generation_failed` event and one notification name the publication step and the issues it created,
 * so a person finishes the plan. Evidence that cannot be read leaves the claim for a later sweep.
 *
 * Unavoidable: an issue GitHub created whose response never reached the process, and that GitHub does not
 * list yet when the evidence is read, cannot be seen; the label listing narrows that window to its indexing delay.
 */
async function recoverInterruptedPublication(draft: DraftRow, marker: DeferredMarker, setting: OnPrerequisitesLanded, context: StepContext): Promise<StepResult> {
    const { database, log } = context;
    const draftId = draft.draft_id;
    const now = (context.now ?? Date.now)();
    const claimedAt = Date.parse(marker.publishingAt ?? '');
    if (Number.isFinite(claimedAt) && now - claimedAt < DEFERRED_PUBLICATION_LEASE_MS) return null;
    // The `generated` event still owed is appended first (the marker holds one owed event): a later sweep stops the chain.
    if (marker.pendingEvent) return { done: 'in_progress' };
    const readEvidence = context.publicationEvidence ?? evidenceOverride ?? readPublicationEvidence;
    let published: number[];
    try {
        const evidence = await readEvidence({ database, draftId, repository: String(draft.repository), since: Number.isFinite(claimedAt) ? marker.publishingAt! : null });
        published = publishedIssuesOfPlan(parsePlanItems(draft.plan_json), evidence);
    } catch (error) {
        log.warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Could not read what an interrupted deferred publication created; it is reconciled by a later sweep');
        return { done: 'in_progress' };
    }
    if (published.length) return { done: await stopPartialPublication(draft, marker, { setting, published }, context) };
    const publishing: DeferredMarker = { ...marker, publishingAt: new Date(now).toISOString() };
    if (!(await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'executing' }, marker: publishing }))) return { done: 'in_progress' };
    log.info({ draftId }, 'Resuming a deferred publication its process left before it created any issue');
    const outcome = await runPublication({ ...draft, context_config: JSON.stringify({ ...parseConfig(draft.context_config), [MARKER_KEY]: publishing }) }, publishing, context);
    return outcome === 'published' || outcome === 'moved' ? {} : { done: outcome };
}

/**
 * An interrupted publication that created some issues: the chain stops at publish and the plan is `failed`, with
 * one `generation_failed` event and one notification owed in the marker (the sweep delivers either if a stop leaves it out).
 */
async function stopPartialPublication(draft: DraftRow, marker: DeferredMarker,
    { setting, published }: { setting: OnPrerequisitesLanded; published: number[] }, { database, log }: StepContext): Promise<DeferredGenerationOutcome> {
    const draftId = draft.draft_id;
    const reason = `The publication step was interrupted after creating ${published.map(number => `#${number}`).join(', ')}; it was not resumed, and nothing was started.`;
    const stopped: DeferredMarker = { ...marker, step: 'stopped', failedStep: 'publish', publicationStopped: undefined, reason, publishedIssues: published, notificationPending: true, pendingEvent: {
        type: 'generation_failed', dedupeKey: `plan-publication-interrupted:${draftId}:${marker.runId}`, payload: { runId: marker.runId, onPrerequisitesLanded: setting, reason },
    } };
    const stored = await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'executing' }, marker: stopped, extra: { status: 'failed' } });
    if (!stored) return 'in_progress';
    log.warn({ draftId, published }, 'A deferred publication was interrupted after creating issues; the plan is failed for a person to finish');
    const failed: DraftRow = { ...draft, status: 'failed', context_config: stored };
    const delivered = await deliverPendingEvent(failed, stopped, { database, log });
    // Still owed: the sweep appends the event first, then delivers the notification from the marker as it is then.
    if (!delivered) return 'publish_failed';
    const current = await readDraft(database, draftId);
    if (current) await deliverFailureNotification(current, delivered, { database, log });
    return 'publish_failed';
}

/**
 * The start of a published `generate_and_start` plan: the stored execution settings, for every
 * published issue, stored as the plan's start and run through `startWaitingPlan` (its prerequisites
 * have landed), i.e. through the start path the setting was saved on. A refused start is recorded
 * there: one notification naming the reason and one `start_refused` event. The marker says
 * `start_requested` until the start's outcome is known (`done` once it ran, `stopped` once refused).
 */
async function requestDeferredStart(draft: DraftRow, marker: DeferredMarker, options: DeferredGenerationOptions & { database: Knex; log: Log }): Promise<DeferredGenerationOutcome> {
    const { database, log } = options;
    const draftId = draft.draft_id;
    const config = parseConfig(draft.context_config);
    const settings = storedDeferredExecutionSettings(config);
    const requester = config[REQUESTER_KEY] as DeferredStartRequester | undefined;
    const issues = (await database('plan_issues').where({ draft_id: draftId }).orderBy('id').select('issue_number') as Array<{ issue_number: number }>)
        .map(row => Number(row.issue_number));
    if (!settings || !requester?.userId || !issues.length || draft.pending_start) {
        const reason = !settings ? 'The plan has no stored execution settings.' : !requester?.userId ? 'The plan does not record who asked for the start.'
            : !issues.length ? 'The plan has no published issues.' : 'Another start of the plan is already stored.';
        const stopped: DeferredMarker = { ...marker, step: 'stopped', failedStep: 'start', reason, notificationPending: true };
        const stored = await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'executed' }, marker: stopped });
        if (!stored) return 'in_progress';
        await deliverFailureNotification({ ...draft, context_config: stored }, stopped, { database, log });
        return 'refused';
    }
    const { source, ...requestedBy } = requester;
    const requestedAt = new Date((options.now ?? Date.now)()).toISOString();
    const request: PlanStartRequest = {
        source, args: deferredStartArgs(source, { repository: String(draft.repository), planId: draftId, issues }, settings), requestedBy,
        requestedAt, origin: 'generate_and_start',
    };
    const requested: DeferredMarker = { ...marker, step: 'start_requested', requestedAt };
    const stored = await database.transaction(async trx => {
        const row = await lockPlanRow<{ pending_start?: unknown; context_config?: unknown }>(trx, draftId, ['pending_start', 'context_config']);
        if (!row || row.pending_start || row.context_config !== draft.context_config) return false;
        await trx('task_drafts').where({ draft_id: draftId }).update({ pending_start: JSON.stringify(request),
            context_config: JSON.stringify({ ...config, [MARKER_KEY]: requested }) });
        return true;
    });
    if (!stored) return 'in_progress';
    const outcome = await startWaitingPlan(draftId, { database, log, ...(options.run ? { run: options.run } : {}), ...(options.now ? { now: options.now } : {}) });
    // A start that ran or was refused now is recorded now; any other outcome (it is still stored) is recorded once it ran, by the sweep.
    // The start may have changed the plan's context meanwhile (it records its settings there): only the marker is compared.
    if (outcome === 'started') await replaceMarker(database, draftId, requested, { ...requested, step: 'done' });
    if (outcome === 'refused') await replaceMarker(database, draftId, requested, refusedMarker(requested, await findStartRefusal(database, draft, requestedAt)));
    return outcome;
}
