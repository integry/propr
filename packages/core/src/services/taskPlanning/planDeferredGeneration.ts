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
 * one whose start was not requested is started. A failed step stops the chain where it failed, leaves
 * the plan as that step leaves it, and sends one Inbox notification naming the step and the reason.
 * Nothing is retried automatically: saving the setting again re-arms a plan that is back at draft.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { getSafePlannerFailureMessage } from '../planning/plannerFailureMessage.js';
import { planLabel, repositoryNotificationsEnabled } from './epicQueueBlockedNotify.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';
import { listPlanPrerequisites } from './planPrerequisites.js';
import { lockPlanRow } from './planStartAdmission.js';
import { selectSweepWindow } from './planSweepCursor.js';
import { startWaitingPlan, type PlanStartRequest, type PlanStartRunner, type PlanStartSource, type WaitingStartOutcome } from './planWaitingStart.js';
import {
    hasPlanItems, markerOf, MARKER_KEY, parseConfig, REQUESTER_KEY, SETTING_KEY, settingOf, storedDeferredExecutionSettings,
    type DeferredExecutionSettings, type DeferredMarker, type DeferredStartRequester, type OnPrerequisitesLanded,
} from './planDeferredGenerationSetting.js';

export * from './planDeferredGenerationSetting.js';

type Log = Pick<typeof logger, 'info' | 'warn'>;

/** Generates the plan of the given run: on success the plan is at `review` with its items (as `generatePlan` leaves it). */
export type DeferredPlanGenerator = (input: { draftId: string; runId: string; repository: string; baseBranch: string | null; importing: boolean }) => Promise<void>;

/** Publishes the plan's items as GitHub issues (the REST publication, `executeDraft`). */
export type DeferredPlanPublisher = (draftId: string, userId: string, correlationId: string) =>
    Promise<{ success: boolean; results?: unknown[] }>;

export interface DeferredGenerationOptions {
    database?: Knex;
    log?: Log;
    /** Overrides the generator (tests). */
    generate?: DeferredPlanGenerator;
    /** Overrides the publisher (tests). */
    publish?: DeferredPlanPublisher;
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

/** Replaces the default generator and publisher of this process (tests); null restores the defaults. */
export function setDeferredGenerationDependencies(deps: { generate?: DeferredPlanGenerator | null; publish?: DeferredPlanPublisher | null }): void {
    if (deps.generate !== undefined) generatorOverride = deps.generate;
    if (deps.publish !== undefined) publisherOverride = deps.publish;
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

const defaultPublisher: DeferredPlanPublisher = async (draftId, userId, correlationId) => {
    const { executeDraft } = await import('../taskExecutionService.js');
    return executeDraft(draftId, userId, correlationId);
};

type DraftRow = {
    draft_id: string; repository?: string | null; user_id?: string | null; name?: string | null; status?: string | null;
    context_config?: unknown; initial_prompt?: string | null; plan_json?: unknown; generation_trace?: unknown; pending_start?: unknown;
};

const DRAFT_COLUMNS = ['draft_id', 'repository', 'user_id', 'name', 'status', 'context_config', 'initial_prompt', 'plan_json', 'generation_trace', 'pending_start'];

async function readDraft(database: Knex, draftId: string): Promise<DraftRow | undefined> {
    return database('task_drafts').where({ draft_id: draftId }).first(DRAFT_COLUMNS) as Promise<DraftRow | undefined>;
}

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
    const database = options.database ?? db;
    const log = options.log ?? logger;
    let outcome: DeferredGenerationOutcome = 'not_ready';
    // Each pass takes one step; a step that completes lets the next pass take the following one.
    for (let pass = 0; pass < 5; pass++) {
        const draft = await readDraft(database, draftId);
        if (!draft) return 'not_deferred';
        const config = parseConfig(draft.context_config);
        const setting = settingOf(config);
        if (setting === 'none') return 'not_deferred';
        const marker = markerOf(config);
        const status = draft.status ?? 'draft';
        if (!marker && status === 'draft') {
            const generated = await generateDeferredPlan(draft, setting, { ...options, database, log });
            if (generated !== 'generated') return generated;
            outcome = 'generated';
            continue;
        }
        if (marker?.step === 'generated' && status === 'review') {
            if (setting === 'generate') {
                await notifyGenerated(draft, marker, { database, log });
                return 'generated';
            }
            const published = await publishDeferredPlan(draft, marker, { ...options, database, log });
            if (published !== 'published') return published;
            continue;
        }
        if (marker?.step === 'published' && status === 'executed' && setting === 'generate_and_start') {
            return requestDeferredStart(draft, marker, { ...options, database, log });
        }
        return outcome;
    }
    return outcome;
}

/** Whether the plan has prerequisites and every one has landed. */
async function prerequisitesLanded(database: Knex, draftId: string): Promise<boolean> {
    const prerequisites = await listPlanPrerequisites(draftId, { database });
    return prerequisites.length > 0 && prerequisites.every(prerequisite => prerequisite.landedAt);
}

/** Records the chain's step (compare-and-swap on the plan's context and status as read), with `extra` column updates. */
async function updateMarker(database: Knex, { draftId, from, marker, extra = {} }: {
    draftId: string; from: { context_config: unknown; status?: string }; marker: DeferredMarker; extra?: Record<string, unknown>;
}): Promise<boolean> {
    const config = { ...parseConfig(from.context_config), [MARKER_KEY]: marker };
    const query = database('task_drafts').where({ draft_id: draftId, context_config: from.context_config as string });
    if (from.status) query.where({ status: from.status });
    return Number(await query.update({ context_config: JSON.stringify(config), ...extra, updated_at: database.fn.now() })) === 1;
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
    const claimed = await database.transaction(async trx => {
        const row = await lockPlanRow<{ status?: string | null; context_config?: unknown }>(trx, draftId, ['status', 'context_config']);
        if (!row || (row.status ?? 'draft') !== 'draft' || row.context_config !== draft.context_config) return false;
        const changed = await trx('task_drafts').where({ draft_id: draftId })
            .where(query => query.where('status', 'draft').orWhereNull('status'))
            .update({
                status: 'generating',
                generation_trace: JSON.stringify({ steps: importing ? [{ name: 'import', status: 'pending' }] : [], startedAt, runId }),
                context_config: JSON.stringify({ ...config, [MARKER_KEY]: { runId, step: 'generating', startedAt } satisfies DeferredMarker }),
                updated_at: trx.fn.now(),
            });
        if (!changed) return false;
        await appendRepositoryEvent(trx, {
            repository: String(draft.repository), domain: 'plan', type: 'generation_started', entityId: draftId, planId: draftId,
            payload: { runId, onPrerequisitesLanded: setting }, dedupeKey: `plan-generation-started:${draftId}:${runId}`, occurredAt: startedAt,
        }, { log });
        return true;
    });
    if (!claimed) return 'in_progress';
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
    if (!generated || generated.status !== 'review' || marker?.runId !== runId) return 'in_progress';
    const itemCount = countItems(generated.plan_json);
    if (!(await updateMarker(database, { draftId, from: { context_config: generated.context_config, status: 'review' }, marker: { runId, step: 'generated', startedAt } }))) return 'in_progress';
    await appendRepositoryEvent(database, {
        repository: String(draft.repository), domain: 'plan', type: 'generated', entityId: draftId, planId: draftId,
        payload: { runId, onPrerequisitesLanded: setting, itemCount }, dedupeKey: `plan-generated:${draftId}:${runId}`,
    }, { log });
    return 'generated';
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
    const draft = await readDraft(database, draftId);
    if (!draft) return;
    const trace = parseConfig(draft.generation_trace);
    // An aborted or replaced run is no longer this chain's: the abort (or the new run) owns the plan's state.
    if (draft.status !== 'generating' || trace.runId !== runId) return;
    const steps = Array.isArray(trace.steps) ? trace.steps as Array<{ status?: string }> : [];
    const failedTrace = { ...trace, steps: steps.map(step => step.status === 'pending' || step.status === 'in_progress' ? { ...step, status: 'failed' } : step),
        runId, error: reason, failedAt: new Date().toISOString() };
    if (!(await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'generating' },
        marker: { runId, step: 'stopped', failedStep: 'generation', reason }, extra: { status: 'failed', generation_trace: JSON.stringify(failedTrace) } }))) return;
    await appendRepositoryEvent(database, {
        repository: String(draft.repository), domain: 'plan', type: 'generation_failed', entityId: draftId, planId: draftId,
        payload: { runId, onPrerequisitesLanded: setting, reason }, dedupeKey: `plan-generation-failed:${draftId}:${runId}`,
    }, { log });
    await notify(database, draft, {
        key: `plan-generation-failed:${draftId}:${runId}`, severity: 'warning', event: 'plan.generation_failed',
        title: 'Plan generation failed after its prerequisites landed',
        body: `${planLabel(draft, 'Your plan')} was to be generated when its prerequisite plans landed, but the generation step failed: ${reason} `
            + 'Nothing was published. Generate the plan again from the Planner once the cause is fixed.',
    }, log);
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
async function publishDeferredPlan(draft: DraftRow, marker: DeferredMarker, options: DeferredGenerationOptions & { database: Knex; log: Log }): Promise<DeferredGenerationOutcome | 'published'> {
    const { database, log } = options;
    const draftId = draft.draft_id;
    // The claim: `review` → `executing`, as a REST publication claims it. A publication interrupted after
    // this (its issues may exist) is never repeated by the sweep: the plan stays at `executing`.
    if (!(await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'review' }, marker: { ...marker, step: 'publishing' }, extra: { status: 'executing' } }))) return 'in_progress';
    const publish = options.publish ?? publisherOverride ?? defaultPublisher;
    let failure: string | null = null;
    try {
        const result = await publish(draftId, String(draft.user_id), marker.runId);
        if (!result.success) failure = 'No issue could be created on GitHub.';
    } catch (error) {
        failure = (error as Error)?.message || String(error);
    }
    const after = await readDraft(database, draftId);
    if (!after) return 'publish_failed';
    const failures = parseConfig(after.context_config).executionFailures;
    if (!failure && Array.isArray(failures) && failures.length) {
        failure = `${failures.length} issue${failures.length === 1 ? '' : 's'} could not be created: `
            + failures.map(entry => `"${String((entry as { title?: unknown }).title ?? '')}" (${String((entry as { error?: unknown }).error ?? 'unknown error')})`).join('; ');
    }
    if (!failure) {
        if (await updateMarker(database, { draftId, from: { context_config: after.context_config, status: 'executed' }, marker: { ...marker, step: 'published' } })) return 'published';
        return 'in_progress';
    }
    log.warn({ draftId, reason: failure }, 'The deferred publication of a generated plan failed');
    // A publication that never got going leaves the plan at Review, as a refused REST publication does.
    const extra = after.status === 'executing' ? { status: 'review' } : {};
    await updateMarker(database, { draftId, from: { context_config: after.context_config, status: after.status ?? undefined },
        marker: { ...marker, step: 'stopped', failedStep: 'publish', reason: failure.slice(0, 1000) }, extra });
    await notify(database, draft, {
        key: `plan-publish-failed:${draftId}:${marker.runId}`, severity: 'warning', event: 'plan.publish_failed',
        title: 'Generated plan was not published',
        body: `${planLabel(draft, 'Your plan')} was generated after its prerequisite plans landed, but the publish step failed: ${failure.slice(0, 1000)} `
            + 'Nothing was started. Review the plan and publish or start it from the Planner.',
    }, log);
    return 'publish_failed';
}

/**
 * The start of a published `generate_and_start` plan: the stored execution settings, for every
 * published issue, stored as the plan's start and run through `startWaitingPlan` (its prerequisites
 * have landed), i.e. through the start path the setting was saved on. A refused start is recorded
 * there: one notification naming the reason and one `start_refused` event.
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
        await updateMarker(database, { draftId, from: { context_config: draft.context_config, status: 'executed' }, marker: { ...marker, step: 'stopped', failedStep: 'start', reason } });
        await notify(database, draft, {
            key: `plan-start-failed:${draftId}:${marker.runId}`, severity: 'warning', event: 'plan.start_refused',
            title: 'Generated plan did not start', body: `${planLabel(draft, 'Your plan')} was generated and published, but the start step failed: ${reason} Start it from the Planner.`,
        }, log);
        return 'refused';
    }
    const { source, ...requestedBy } = requester;
    const request: PlanStartRequest = {
        source, args: startArgs(source, { repository: String(draft.repository), planId: draftId, issues }, settings), requestedBy,
        requestedAt: new Date((options.now ?? Date.now)()).toISOString(), origin: 'generate_and_start',
    };
    const stored = await database.transaction(async trx => {
        const row = await lockPlanRow<{ pending_start?: unknown; context_config?: unknown }>(trx, draftId, ['pending_start', 'context_config']);
        if (!row || row.pending_start || row.context_config !== draft.context_config) return false;
        await trx('task_drafts').where({ draft_id: draftId }).update({ pending_start: JSON.stringify(request),
            context_config: JSON.stringify({ ...config, [MARKER_KEY]: { ...marker, step: 'start_requested' } satisfies DeferredMarker }) });
        return true;
    });
    if (!stored) return 'in_progress';
    return startWaitingPlan(draftId, { database, log, ...(options.run ? { run: options.run } : {}), ...(options.now ? { now: options.now } : {}) });
}

/** The start request's arguments: `implement_plan` arguments for MCP, the execution-queue start body for REST. */
function startArgs(source: PlanStartSource, { repository, planId, issues }: { repository: string; planId: string; issues: number[] }, settings: DeferredExecutionSettings): Record<string, unknown> {
    const { models, ...rest } = settings;
    const defined = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined && value !== null));
    if (source === 'mcp') return { repository, planId, issues, models, ...defined };
    // The REST start chains every pending issue; it takes no parallel fan-out and no advance policy.
    delete defined.epicAdvanceOn;
    if (defined.epicExecution === 'parallel') delete defined.epicExecution;
    return { models, ...defined };
}

/** Records one Inbox notification to the plan owner (deduplicated on `key`); true once recorded or not owed. */
async function notify(database: Knex, draft: DraftRow, notification: { key: string; severity: 'info' | 'warning'; event: string; title: string; body: string }, log: Log): Promise<boolean> {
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
 */
export async function advanceReadyDeferredPlans(options: DeferredGenerationOptions = {}): Promise<Record<string, DeferredGenerationOutcome>> {
    const database = options.database ?? db;
    const draftIds = await selectSweepWindow(database, 'deferred-plan-generation', SWEEP_LIMIT, () => database('task_drafts')
        .where('context_config', 'like', `%"${SETTING_KEY}":"generate%`)
        .where(query => query
            .where(draft => draft.where(status => status.where('status', 'draft').orWhereNull('status'))
                .whereNot('context_config', 'like', `%"${MARKER_KEY}":%`)
                .whereExists(database('task_draft_dependencies as d').whereRaw('?? = ??', ['d.draft_id', 'task_drafts.draft_id']).select(database.raw('1')))
                .whereNotExists(database('task_draft_dependencies as d').join('task_drafts as p', 'p.draft_id', 'd.depends_on_draft_id')
                    .whereRaw('?? = ??', ['d.draft_id', 'task_drafts.draft_id']).whereNull('p.landed_at').select(database.raw('1'))))
            .orWhere(draft => draft.where('status', 'review').where('context_config', 'like', `%"step":"generated"%`))
            .orWhere(draft => draft.where('status', 'executed').where('context_config', 'like', `%"step":"published"%`))));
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
