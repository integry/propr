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
 * once its claim's lease lapsed) is reconciled with the issues it had created and finished without creating
 * one twice (`recoverInterruptedPublication`). A failed step stops the chain where it failed, leaves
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
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';
import { listPlanPrerequisites } from './planPrerequisites.js';
import {
    deliverFailureNotification, deliverPendingEvent, findStartRefusal, notify, readDraft, reconcileRequestedStart, recordGenerationOutcome, refusedMarker, replaceMarker, sameMarker, updateMarker,
    type DraftRow, type Log,
} from './planDeferredGenerationMarker.js';
import { planLabel } from './epicQueueBlockedNotify.js';
import { lockPlanRow } from './planStartAdmission.js';
import { selectSweepWindow } from './planSweepCursor.js';
import { startWaitingPlan, type PlanStartRequest, type PlanStartRunner, type PlanStartSource, type WaitingStartOutcome } from './planWaitingStart.js';
import { matchPublishedIssues, readPublicationEvidence, type DeferredPublicationEvidence } from './planDeferredPublicationEvidence.js';
import {
    hasPlanItems, markerOf, MARKER_KEY, parseConfig, REQUESTER_KEY, SETTING_KEY, settingOf, storedDeferredExecutionSettings,
    type DeferredExecutionSettings, type DeferredMarker, type DeferredStartRequester, type OnPrerequisitesLanded,
} from './planDeferredGenerationSetting.js';

export * from './planDeferredGenerationSetting.js';

/** Generates the plan of the given run: on success the plan is at `review` with its items (as `generatePlan` leaves it). */
export type DeferredPlanGenerator = (input: { draftId: string; runId: string; repository: string; baseBranch: string | null; importing: boolean }) => Promise<void>;

/** An issue an interrupted publication already created for the plan item at `index`: taken as created, not created again. */
export interface DeferredAdoptedIssue { index: number; number: number; url: string; title: string }

/**
 * Publishes the plan's items as GitHub issues (the REST publication, `executeDraft`). `resume.adopt` names the
 * items an interrupted publication already published: their issues are taken as created, never created again.
 */
export type DeferredPlanPublisher = (draftId: string, userId: string, correlationId: string, resume?: { adopt: DeferredAdoptedIssue[] }) =>
    Promise<{ success: boolean; results?: unknown[] }>;

/**
 * How long a publication claim belongs to the process that took it. A plan still `executing` under the chain's
 * `publishing` step after this long was left by a process that stopped: the recovery sweep reconciles it.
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

const defaultPublisher: DeferredPlanPublisher = async (draftId, userId, correlationId, resume) => {
    const { executeDraft } = await import('../taskExecutionService.js');
    return executeDraft(draftId, userId, correlationId, resume ? { adopt: resume.adopt } : {});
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
    // The publication committed (`executeDraft` left the plan executed) before its step was recorded: never published again.
    if (marker?.step === 'publishing' && executed) {
        const published = await finishPublication(draft, marker, null, context);
        return published === 'published' || published === 'moved' ? {} : { done: published };
    }
    // The publication's process stopped while the plan was `executing` (before or during `executeDraft`).
    if (marker?.step === 'publishing' && draft.status === 'executing') return await recoverInterruptedPublication(draft, marker, context);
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
        const changed = await trx('task_drafts').where({ draft_id: draftId })
            .where(query => query.where('status', 'draft').orWhereNull('status'))
            .update({
                status: 'generating',
                generation_trace: JSON.stringify({ steps: importing ? [{ name: 'import', status: 'pending' }] : [], startedAt, runId }),
                context_config: JSON.stringify({ ...config, [MARKER_KEY]: { runId, step: 'generating', startedAt } satisfies DeferredMarker }),
                updated_at: trx.fn.now(),
            });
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
    try {
        await generate({ draftId, runId, repository: String(draft.repository), baseBranch: typeof config.baseBranch === 'string' && config.baseBranch.trim() ? config.baseBranch.trim() : null, importing });
    } catch (error) {
        log.warn({ draftId, runId, error: (error as Error)?.message ?? String(error) }, 'The deferred generation of a plan failed');
        await recordGenerationFailure({ draftId, runId, setting, error }, { database, log });
        return 'generation_failed';
    }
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
            payload: { runId: marker.runId, onPrerequisitesLanded: setting, itemCount: countItems(row.plan_json) },
        } };
        return { marker: generated };
    } });
    if (!stored) return false;
    await deliverPendingEvent(stored, generated, { database, log });
    return true;
}

function countItems(raw: unknown): number {
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
        return Array.isArray(parsed) ? parsed.length : 0;
    } catch {
        return 0;
    }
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
    const publishing: DeferredMarker = { ...marker, step: 'publishing', publishingAt: new Date((options.now ?? Date.now)()).toISOString() };
    if (!(await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'review' }, marker: publishing, extra: { status: 'executing' } }))) return 'in_progress';
    return runPublication(draft, publishing, [], options);
}

/** Runs the publisher under a `publishing` claim (adopting the issues an interrupted run created), then records its outcome. */
async function runPublication(draft: DraftRow, publishing: DeferredMarker, adopt: DeferredAdoptedIssue[],
    options: DeferredGenerationOptions & { database: Knex; log: Log }): Promise<'published' | 'publish_failed' | 'in_progress' | 'moved'> {
    const { database, log } = options;
    const draftId = draft.draft_id;
    const publish = options.publish ?? publisherOverride ?? defaultPublisher;
    let failure: string | null = null;
    try {
        const result = await publish(draftId, String(draft.user_id), publishing.runId, ...(adopt.length ? [{ adopt }] : []));
        if (!result.success) failure = 'No issue could be created on GitHub.';
    } catch (error) {
        failure = (error as Error)?.message || String(error);
    }
    const after = await readDraft(database, draftId);
    if (!after) return 'publish_failed';
    return finishPublication(after, publishing, failure, { database, log });
}

/**
 * A publication whose process stopped while the plan was `executing` under this chain's `publishing` step:
 * before `executeDraft` began, or after it created some issues. Once the claim's lease has lapsed (no process
 * runs it any more), the issues it created are read back (`readPublicationEvidence`) and matched to the plan
 * items, the claim is taken again (compare-and-swap) and the publication finishes: the matched items' issues
 * are adopted, only the others are created. Evidence that cannot be read leaves the claim for a later sweep;
 * an issue of this plan that matches no item stops the chain at publish (nothing more is created), with one
 * notification naming the issues, and returns the plan to Review.
 *
 * Unavoidable: an issue GitHub created whose response never reached the process, and that GitHub does not
 * list yet when the evidence is read, cannot be seen; the label listing narrows that window to its indexing delay.
 */
async function recoverInterruptedPublication(draft: DraftRow, marker: DeferredMarker, context: StepContext): Promise<StepResult> {
    const { database, log } = context;
    const draftId = draft.draft_id;
    const now = (context.now ?? Date.now)();
    const claimedAt = Date.parse(marker.publishingAt ?? '');
    if (Number.isFinite(claimedAt) && now - claimedAt < DEFERRED_PUBLICATION_LEASE_MS) return null;
    const readEvidence = context.publicationEvidence ?? evidenceOverride ?? readPublicationEvidence;
    let match: ReturnType<typeof matchPublishedIssues>;
    try {
        const evidence = await readEvidence({ database, draftId, repository: String(draft.repository), since: Number.isFinite(claimedAt) ? marker.publishingAt! : null });
        match = matchPublishedIssues(parsePlanItems(draft.plan_json), evidence);
    } catch (error) {
        log.warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Could not read what an interrupted deferred publication created; it is reconciled by a later sweep');
        return { done: 'in_progress' };
    }
    if (!match.ok) {
        const reason = `The publication was interrupted after creating ${match.unmatched.map(number => `#${number}`).join(', ')}, which no longer match the plan's items; nothing more was published.`;
        const stopped: DeferredMarker = { ...marker, step: 'stopped', failedStep: 'publish', reason, notificationPending: true };
        const stored = await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'executing' }, marker: stopped, extra: { status: 'review' } });
        if (!stored) return { done: 'in_progress' };
        log.warn({ draftId, unmatched: match.unmatched }, 'An interrupted deferred publication cannot be reconciled with the plan items');
        await deliverFailureNotification({ ...draft, status: 'review', context_config: stored }, stopped, { database, log });
        return { done: 'publish_failed' };
    }
    const publishing: DeferredMarker = { ...marker, publishingAt: new Date(now).toISOString() };
    if (!(await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'executing' }, marker: publishing }))) return { done: 'in_progress' };
    log.info({ draftId, adopted: match.adopt.map(issue => issue.number) }, 'Resuming a deferred publication its process left: publishing the items it had not');
    const published = await runPublication({ ...draft, context_config: JSON.stringify({ ...parseConfig(draft.context_config), [MARKER_KEY]: publishing }) },
        publishing, match.adopt, context);
    return published === 'published' || published === 'moved' ? {} : { done: published };
}

function parsePlanItems(raw: unknown): Array<{ title?: unknown }> {
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
        return Array.isArray(parsed) ? parsed as Array<{ title?: unknown }> : [];
    } catch {
        return [];
    }
}

/**
 * Records a publication's outcome from the plan as `executeDraft` left it: `published`, or `stopped`
 * with the failures it recorded (and one owed notification). Used right after the publication and by
 * the recovery of one that completed (the plan is `executed`) before its outcome was recorded; nothing
 * is published again.
 *
 * Recorded under the plan row's lock while the plan still holds this run's `publishing` step: another
 * process (the sweep) that recorded it meanwhile and moved the chain on is left as it is, and the chain
 * continues from the plan as it is now. The owed generation event is not ownership: one the sweep
 * delivered meanwhile is kept delivered, one still owed stays owed.
 */
async function finishPublication(after: DraftRow, marker: DeferredMarker, thrown: string | null, { database, log }: { database: Knex; log: Log }):
    Promise<'published' | 'publish_failed' | 'in_progress' | 'moved'> {
    const draftId = after.draft_id;
    const recorded = await database.transaction(async trx => {
        const row = await lockPlanRow<{ status?: string | null; context_config?: unknown }>(trx, draftId, ['status', 'context_config']);
        if (!row) return { outcome: 'publish_failed' as const, stopped: null };
        const config = parseConfig(row.context_config);
        const current = markerOf(config);
        if (!current || !sameMarker(current, marker)) return { outcome: 'moved' as const, stopped: null };
        const failure = publicationFailure(thrown, config.executionFailures);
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
        const stopped: DeferredMarker = { ...current, step: 'stopped', failedStep: 'publish', reason: failure.slice(0, 1000), notificationPending: true };
        const stored = await write(stopped, row.status === 'executing' ? { status: 'review' } : {});
        return { outcome: 'publish_failed' as const, failure, stopped, stored, status: row.status === 'executing' ? 'review' : row.status };
    });
    if (!recorded.stopped) return recorded.outcome;
    log.warn({ draftId, reason: recorded.failure }, 'The deferred publication of a generated plan failed');
    await deliverFailureNotification({ ...after, status: recorded.status, context_config: recorded.stored }, recorded.stopped, { database, log });
    return 'publish_failed';
}

/** The publication's failure: the error it threw, or the issues `executeDraft` recorded as not created; null when it succeeded. */
function publicationFailure(thrown: string | null, failures: unknown): string | null {
    if (thrown) return thrown;
    if (!Array.isArray(failures) || !failures.length) return null;
    return `${failures.length} issue${failures.length === 1 ? '' : 's'} could not be created: `
        + failures.map(entry => `"${String((entry as { title?: unknown }).title ?? '')}" (${String((entry as { error?: unknown }).error ?? 'unknown error')})`).join('; ');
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
        source, args: startArgs(source, { repository: String(draft.repository), planId: draftId, issues }, settings), requestedBy,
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

/** The start request's arguments: `implement_plan` arguments for MCP, the execution-queue start body for REST. */
function startArgs(source: PlanStartSource, { repository, planId, issues }: { repository: string; planId: string; issues: number[] }, settings: DeferredExecutionSettings): Record<string, unknown> {
    const { models, ...rest } = settings;
    const defined = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined && value !== null));
    if (source === 'mcp') return { repository, planId, issues, models, ...defined };
    // The REST start applies `epicAdvanceOn` to the epic it creates (a sequential one; a graph advances on merge only,
    // and the save refuses a graph with any other policy). It is meaningless without an epic, so it is not passed then.
    if (defined.useEpic !== true) delete defined.epicAdvanceOn;
    return { models, ...defined };
}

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
            // A publication whose process may have stopped (reconciled once its claim's lease lapses).
            .orWhere(draft => draft.where('status', 'executing').where('context_config', 'like', `%"step":"publishing"%`))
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
