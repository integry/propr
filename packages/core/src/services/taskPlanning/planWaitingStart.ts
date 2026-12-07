/**
 * Waiting starts: a start requested while one of the plan's prerequisite plans has not landed.
 *
 * Nothing is dispatched. The request (selected issues, models, execution settings) is stored as
 * `task_drafts.pending_start` and the plan reports `waiting`. When the last unlanded prerequisite
 * lands (the `plan landed` hook), or the recovery sweep finds every prerequisite landed, the stored
 * request is run through the same start the caller would have reached, so preflight, the spend
 * ceiling and the pause rules apply then. A paused plan is not started; resuming it starts it.
 *
 * The stored request is claimed with a compare-and-swap before it runs, so it starts at most once
 * however many processes see the landing. A refused automatic start leaves the plan not waiting,
 * with one Inbox notification and one `plan` / `start_refused` event.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { planLabel, repositoryNotificationsEnabled } from './epicQueueBlockedNotify.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';
import { unlandedPlanPrerequisites, type PlanPrerequisite } from './planPrerequisites.js';

type Log = Pick<typeof logger, 'info' | 'warn'>;

/** Where a start was requested. */
export type PlanStartSource = 'mcp' | 'rest';

/**
 * A start request, in the shape the start path receives it. `args` is the request body of that
 * path (for `mcp`, the `implement_plan` arguments; for `rest`, the execution-queue start body).
 */
export interface PlanStartRequest {
    source: PlanStartSource;
    args: Record<string, unknown>;
    /**
     * Who asked: the start runs on their behalf. `grantId` is the MCP grant of an `mcp` start and
     * `grant` the snapshot of a grant the instance does not store (a Connect delegation).
     */
    requestedBy: { userId: string; login?: string | null; grantId?: string | null; grant?: unknown };
    /** ISO timestamp, set when the request is stored. */
    requestedAt?: string;
}

/** The waiting state the plan surfaces report; null when the plan is not waiting. */
export interface PlanWaitingState {
    waiting: true;
    source: PlanStartSource;
    requestedAt: string | null;
    requestedBy: string | null;
    /** The prerequisites that have not landed yet. */
    waitingFor: PlanPrerequisite[];
    /** The stored request's issues and models, when it names them. */
    issues: number[] | null;
}

/**
 * Runs a stored start. Registered by the process that owns the start path (the API server);
 * throwing refuses the start, and the error's `code` and message are recorded as the reason.
 */
export type PlanStartRunner = (draftId: string, request: PlanStartRequest) => Promise<void>;

let runner: PlanStartRunner | null = null;

/** Registers (or clears) the runner of automatic starts. */
export function setPlanStartRunner(next: PlanStartRunner | null): void {
    runner = next;
}

export function getPlanStartRunner(): PlanStartRunner | null {
    return runner;
}

interface DatabaseOption { database?: Knex }

function parseRequest(raw: unknown): PlanStartRequest | null {
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const parsed = JSON.parse(raw) as PlanStartRequest;
        if (!parsed || typeof parsed !== 'object' || (parsed.source !== 'mcp' && parsed.source !== 'rest') || !parsed.args || !parsed.requestedBy?.userId) return null;
        return parsed;
    } catch {
        return null;
    }
}

/** The stored start request, or null when the plan is not waiting. */
export async function getPendingPlanStart(draftId: string, { database = db }: DatabaseOption = {}): Promise<PlanStartRequest | null> {
    const row = await database('task_drafts').where({ draft_id: draftId }).first('pending_start') as { pending_start?: unknown } | undefined;
    return parseRequest(row?.pending_start);
}

/** The plan's waiting state, or null when no start is stored. */
export async function readPlanWaitingState(draftId: string, options: DatabaseOption = {}): Promise<PlanWaitingState | null> {
    const request = await getPendingPlanStart(draftId, options);
    if (!request) return null;
    const issues = Array.isArray(request.args.issues) ? (request.args.issues as unknown[]).filter((value): value is number => typeof value === 'number')
        : typeof request.args.issueNumber === 'number' ? [request.args.issueNumber] : null;
    return {
        waiting: true, source: request.source, requestedAt: request.requestedAt ?? null,
        requestedBy: request.requestedBy.login ?? null,
        waitingFor: await unlandedPlanPrerequisites(draftId, options), issues,
    };
}

/** The outcome of offering a start to the waiting branch. */
export type PlanStartGate =
    | { waiting: false }
    | { waiting: true; replaced: boolean; waitingFor: PlanPrerequisite[]; requestedAt: string };

/**
 * The waiting branch in front of every start. While a prerequisite has not landed, stores the
 * request (replacing a stored one), appends one `plan` / `waiting` event and reports `waiting`.
 * Otherwise clears any stored request (this start supersedes it) and lets the caller start now.
 */
export async function gateWaitingPlanStart(draftId: string, request: PlanStartRequest,
    { database = db, now = Date.now }: DatabaseOption & { now?: () => number } = {}): Promise<PlanStartGate> {
    const waitingFor = await unlandedPlanPrerequisites(draftId, { database });
    if (!waitingFor.length) {
        await database('task_drafts').where({ draft_id: draftId }).whereNotNull('pending_start').update({ pending_start: null });
        return { waiting: false };
    }
    const requestedAt = new Date(now()).toISOString();
    const stored: PlanStartRequest = { ...request, requestedAt };
    const replaced = await database.transaction(async trx => {
        const draft = await trx('task_drafts').where({ draft_id: draftId }).first('repository', 'pending_start') as
            { repository?: string; pending_start?: unknown } | undefined;
        if (!draft?.repository) throw new Error('Plan not found');
        await trx('task_drafts').where({ draft_id: draftId }).update({ pending_start: JSON.stringify(stored) });
        const wasStored = Boolean(parseRequest(draft.pending_start));
        await appendRepositoryEvent(trx, {
            repository: draft.repository, domain: 'plan', type: 'waiting', entityId: draftId, planId: draftId,
            payload: { waitingFor: waitingFor.map(prerequisite => prerequisite.planId), source: request.source, replaced: wasStored },
            occurredAt: requestedAt,
        });
        return wasStored;
    });
    return { waiting: true, replaced, waitingFor, requestedAt };
}

/** Cancels a waiting start: the stored request is removed and the plan is as it was before. */
export async function cancelPendingPlanStart(draftId: string, { database = db }: DatabaseOption = {}): Promise<boolean> {
    const changed = await database('task_drafts').where({ draft_id: draftId }).whereNotNull('pending_start').update({ pending_start: null });
    return changed > 0;
}

/** What one attempt to start a waiting plan did. */
export type WaitingStartOutcome = 'started' | 'refused' | 'not_waiting' | 'not_ready' | 'paused' | 'no_runner';

export interface StartWaitingPlanOptions extends DatabaseOption {
    log?: Log;
    /** Overrides the registered runner (tests). */
    run?: PlanStartRunner;
}

/**
 * Starts a waiting plan from its stored request once every prerequisite has landed and the plan is
 * not paused. The request is claimed (cleared under a compare-and-swap) before it runs, so it runs
 * once. A refusal is recorded with one notification and one `start_refused` event.
 */
export async function startWaitingPlan(draftId: string, { database = db, log = logger, run }: StartWaitingPlanOptions = {}): Promise<WaitingStartOutcome> {
    const draft = await database('task_drafts').where({ draft_id: draftId })
        .first('pending_start', 'paused', 'repository', 'user_id', 'name') as
        { pending_start?: string | null; paused?: unknown; repository?: string; user_id?: string | null; name?: string | null } | undefined;
    const request = parseRequest(draft?.pending_start);
    if (!draft || !request) return 'not_waiting';
    if (draft.paused) return 'paused';
    if ((await unlandedPlanPrerequisites(draftId, { database })).length) return 'not_ready';
    const start = run ?? runner;
    if (!start) {
        log.info({ draftId }, 'A waiting plan is ready to start, but this process has no start runner; another process will start it');
        return 'no_runner';
    }
    const claimed = await database('task_drafts').where({ draft_id: draftId, pending_start: draft.pending_start! }).update({ pending_start: null });
    if (!claimed) return 'not_waiting';
    try {
        await start(draftId, request);
        log.info({ draftId, source: request.source }, 'Started a waiting plan: its prerequisites have landed');
        return 'started';
    } catch (error) {
        await recordStartRefusal({ draftId, draft, request, error, database, log });
        return 'refused';
    }
}

function refusalOf(error: unknown): { code: string; reason: string } {
    const candidate = error as { code?: unknown; message?: unknown } | null;
    const code = typeof candidate?.code === 'string' && candidate.code ? candidate.code : 'START_FAILED';
    const reason = typeof candidate?.message === 'string' && candidate.message ? candidate.message : String(error);
    return { code, reason: reason.slice(0, 1000) };
}

async function recordStartRefusal({ draftId, draft, request, error, database, log }: {
    draftId: string; draft: { repository?: string; user_id?: string | null; name?: string | null }; request: PlanStartRequest;
    error: unknown; database: Knex; log: Log;
}): Promise<void> {
    const { code, reason } = refusalOf(error);
    log.warn({ draftId, code, reason }, 'The automatic start of a waiting plan was refused');
    if (!draft.repository) return;
    const key = `plan-start-refused:${draftId}:${request.requestedAt ?? ''}`;
    await appendRepositoryEvent(database, {
        repository: draft.repository, domain: 'plan', type: 'start_refused', entityId: draftId, planId: draftId,
        payload: { code, reason, source: request.source }, dedupeKey: key,
    }, { log });
    const userId = typeof draft.user_id === 'string' && draft.user_id ? draft.user_id : request.requestedBy.userId;
    try {
        if (!await repositoryNotificationsEnabled(draft.repository)) return;
        const { NotificationService } = await import('../notificationService.js');
        await new NotificationService({ database }).createNotificationEvent({
            deduplicationKey: key,
            kind: 'plan',
            severity: 'warning',
            target: { type: 'plan', repository: draft.repository, draftId },
            title: 'Plan did not start after its prerequisites landed',
            body: `${planLabel(draft, 'Your plan')} was waiting for its prerequisite plans. They have landed, but the start was refused: ${reason} `
                + 'The plan is no longer waiting; start it again once the cause is fixed.',
            actions: ['dismiss'],
            metadata: { event: 'plan.start_refused', code, source: request.source },
        }, [{ userId, pushEnabled: true }]);
    } catch (notifyError) {
        log.warn({ draftId, error: (notifyError as Error)?.message ?? String(notifyError) }, 'Failed to notify a refused automatic plan start');
    }
}

/** Starts the waiting plans that depend on a plan that just landed and have no other unlanded prerequisite. */
export async function startWaitingDependents(landing: Pick<PlanLanding, 'draftId'>, options: StartWaitingPlanOptions = {}): Promise<Record<string, WaitingStartOutcome>> {
    const database = options.database ?? db;
    const rows = await database('task_draft_dependencies as d').join('task_drafts as p', 'p.draft_id', 'd.draft_id')
        .where('d.depends_on_draft_id', landing.draftId).whereNotNull('p.pending_start').select('p.draft_id') as Array<{ draft_id: string }>;
    const outcomes: Record<string, WaitingStartOutcome> = {};
    for (const row of rows) outcomes[row.draft_id] = await startWaitingPlan(row.draft_id, options);
    return outcomes;
}

/** At most this many waiting plans are tried per sweep. */
const SWEEP_LIMIT = 25;

/**
 * Recovery sweep: starts waiting plans whose prerequisites have all landed and that are not paused,
 * so a landing hook that never ran (another process, a crash) is repaired.
 */
export async function startReadyWaitingPlans(options: StartWaitingPlanOptions = {}): Promise<{ started: number; refused: number }> {
    const database = options.database ?? db;
    if (!(options.run ?? runner)) return { started: 0, refused: 0 };
    const rows = await database('task_drafts').whereNotNull('pending_start').where(query => query.where('paused', false).orWhereNull('paused'))
        .whereNotExists(database('task_draft_dependencies as d').join('task_drafts as p', 'p.draft_id', 'd.depends_on_draft_id')
            .whereRaw('?? = ??', ['d.draft_id', 'task_drafts.draft_id']).whereNull('p.landed_at').select(database.raw('1')))
        .orderBy('updated_at').limit(SWEEP_LIMIT).select('draft_id') as Array<{ draft_id: string }>;
    let started = 0, refused = 0;
    for (const row of rows) {
        try {
            const outcome = await startWaitingPlan(row.draft_id, options);
            if (outcome === 'started') started++;
            if (outcome === 'refused') refused++;
        } catch (error) {
            (options.log ?? logger).warn({ draftId: row.draft_id, error: (error as Error)?.message ?? String(error) }, 'Failed to start a waiting plan');
        }
    }
    return { started, refused };
}

let unsubscribe: (() => void) | null = null;

/** Subscribes the automatic start to plan landings (once per process). */
export function installPlanPrerequisiteStarts(): void {
    if (unsubscribe) return;
    unsubscribe = subscribePlanLanded(async landing => { await startWaitingDependents(landing); });
}

/** Removes the landing subscription (tests and shutdown). */
export function uninstallPlanPrerequisiteStarts(): void {
    unsubscribe?.();
    unsubscribe = null;
}
