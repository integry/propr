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
 * however many processes see the landing. The claim stays stored (with a stable execution identity
 * and the plan's start state when claimed) until the start's outcome is recorded, so a process that
 * stops between the claim and that record does not lose the request: once the claim's lease lapses,
 * the recovery sweep finishes it (see `startWaitingPlan`). A refused automatic start leaves the plan
 * not waiting, with one Inbox notification and one `plan` / `start_refused` event: the refusal is
 * stored in the transaction that releases the claim, and kept until both are recorded
 * (`planStartRefusal`).
 *
 * A start the waiting branch lets through is admitted under the plan row's lock (`planStartAdmission`),
 * and a prerequisite change is refused while that admission or a claim is held, so a prerequisite
 * added while a start is under way cannot be skipped by it.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';
import { unlandedPlanPrerequisites, type PlanPrerequisite } from './planPrerequisites.js';
import { admitPlanStart, lockPlanRow, releasePlanStartAdmission } from './planStartAdmission.js';
import { deliverPendingStartRefusals, deliverStartRefusals, storeStartRefusal } from './planStartRefusal.js';
import { selectSweepWindow } from './planSweepCursor.js';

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
     * `membershipSource` is how a `rest` requester was an instance member when they asked; the
     * automatic start refuses it when that membership has since been revoked.
     */
    requestedBy: { userId: string; login?: string | null; grantId?: string | null; grant?: unknown; membershipSource?: string | null };
    /** ISO timestamp, set when the request is stored. */
    requestedAt?: string;
    /**
     * Set when the request was not made by a start call but stored by the deferred generation of a
     * `generate_and_start` plan once it was generated and published; a refusal names that step.
     */
    origin?: 'generate_and_start';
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
 * A claimed start: the stored request is being run. `id` is the start's stable execution identity
 * (a recovered claim keeps it); `pendingIssues` (the issues the stored request selects that were
 * pending when it was claimed) and `executionId` (the execution active then) are the evidence a
 * recovery compares to tell a start that already dispatched. An execution-queue start selects
 * every pending issue, and only an execution queue it created is evidence of it.
 */
export interface PlanStartClaim {
    id: string;
    claimedAt: string;
    pendingIssues: number[];
    executionId: string | null;
}

/** A stored request, with its claim once one is running it. */
interface StoredPlanStart extends PlanStartRequest { claim?: PlanStartClaim }

/** Which execution of a stored start the runner performs. */
export interface PlanStartExecution {
    /** Stable across a recovery: the same start keeps it, so a runner can make its dispatch idempotent on it. */
    claimId: string;
    /** True when a claim interrupted in another (stopped) process is being finished. */
    recovered: boolean;
    /**
     * Set when the interrupted start had dispatched some of the issues its request selects and not
     * the others: only these (still pending) are left to start. The runner starts just these, and
     * may release the execution receipts its interrupted run took for them.
     */
    remainingIssues?: number[];
}

/**
 * Runs a stored start. Registered by the process that owns the start path (the API server);
 * throwing refuses the start, and the error's `code` and message are recorded as the reason. An
 * error whose `code` is `PLAN_START_DEFERRED` neither starts nor refuses it: the claim is put back
 * as it was before this attempt, so the obligation it carries stays stored and the next landing,
 * resume or sweep tries it again.
 */
export type PlanStartRunner = (draftId: string, request: PlanStartRequest, execution: PlanStartExecution) => Promise<void>;

/**
 * How long a claim belongs to the process that took it. A claim older than this whose process does
 * not run it any more (it stopped) is recovered by the next landing, resume or sweep.
 */
export const PLAN_START_CLAIM_LEASE_MS = 10 * 60_000;

/**
 * The `code` a runner throws when the start can neither run nor be refused yet: something its claim
 * owes (releasing what an interrupted run left) cannot be done in this process now.
 */
export const PLAN_START_DEFERRED = 'PLAN_START_DEFERRED' as const;

/** The error a runner throws to defer a start (see `PLAN_START_DEFERRED`). */
export function planStartDeferral(message: string): Error & { code: typeof PLAN_START_DEFERRED } {
    return Object.assign(new Error(message), { code: PLAN_START_DEFERRED });
}

/** Claims this process is running now; never recovered here, however long they take. */
const runningClaims = new Set<string>();

let runner: PlanStartRunner | null = null;

/** Registers (or clears) the runner of automatic starts. */
export function setPlanStartRunner(next: PlanStartRunner | null): void {
    runner = next;
}

export function getPlanStartRunner(): PlanStartRunner | null {
    return runner;
}

interface DatabaseOption { database?: Knex }

function parseRequest(raw: unknown): StoredPlanStart | null {
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const parsed = JSON.parse(raw) as StoredPlanStart;
        if (!parsed || typeof parsed !== 'object' || (parsed.source !== 'mcp' && parsed.source !== 'rest') || !parsed.args || !parsed.requestedBy?.userId) return null;
        return parsed;
    } catch {
        return null;
    }
}

function withoutClaim(stored: StoredPlanStart): PlanStartRequest {
    const request: StoredPlanStart = { ...stored };
    delete request.claim;
    return request;
}

async function readStoredStart(draftId: string, database: Knex): Promise<{ raw: string; stored: StoredPlanStart } | null> {
    const row = await database('task_drafts').where({ draft_id: draftId }).first('pending_start') as { pending_start?: unknown } | undefined;
    const stored = parseRequest(row?.pending_start);
    return stored ? { raw: row!.pending_start as string, stored } : null;
}

/** The stored start request, or null when the plan is not waiting (none is stored, or a claimed one is being started). */
export async function getPendingPlanStart(draftId: string, { database = db }: DatabaseOption = {}): Promise<PlanStartRequest | null> {
    const found = await readStoredStart(draftId, database);
    return found && !found.stored.claim ? withoutClaim(found.stored) : null;
}

/** The claim of a stored start being run (or interrupted), or null. */
export async function getPlanStartClaim(draftId: string, { database = db }: DatabaseOption = {}): Promise<PlanStartClaim | null> {
    return (await readStoredStart(draftId, database))?.stored.claim ?? null;
}

/** Removes a stored request that is not claimed (compare-and-swap); a claimed one is left to its start. */
async function clearUnclaimedStart(draftId: string, database: Knex): Promise<boolean> {
    const found = await readStoredStart(draftId, database);
    if (!found || found.stored.claim) return false;
    return await database('task_drafts').where({ draft_id: draftId, pending_start: found.raw }).update({ pending_start: null }) > 0;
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

/**
 * The outcome of offering a start to the waiting branch. A start let through is admitted:
 * `release` gives the admission up, and a start that is then refused must call it so the plan's
 * prerequisites can change again (an accepted start leaves it to lapse).
 */
export type PlanStartGate =
    | { waiting: false; admission?: string; release?: () => Promise<void> }
    | { waiting: true; replaced: boolean; waitingFor: PlanPrerequisite[]; requestedAt: string };

/**
 * The waiting branch in front of every start. While a prerequisite has not landed, stores the
 * request (replacing a stored one), appends one `plan` / `waiting` event and reports `waiting`.
 * Otherwise clears any stored request (this start supersedes it), admits the start and lets the
 * caller start now. The prerequisites are read under the plan row's lock and the admission is
 * stored in the same transaction, so a prerequisite change is ordered before the check (and seen)
 * or after the admission (and refused).
 */
export async function gateWaitingPlanStart(draftId: string, request: PlanStartRequest,
    { database = db, now = Date.now }: DatabaseOption & { now?: () => number } = {}): Promise<PlanStartGate> {
    const requestedAt = new Date(now()).toISOString();
    const stored: PlanStartRequest = { ...request, requestedAt };
    const outcome = await database.transaction(async trx => {
        const draft = await lockPlanRow<{ repository?: string; pending_start?: unknown }>(trx, draftId, ['repository', 'pending_start']);
        if (!draft?.repository) throw new Error('Plan not found');
        const previous = parseRequest(draft.pending_start);
        const waitingFor = await unlandedPlanPrerequisites(draftId, { database: trx });
        if (!waitingFor.length) {
            // A claimed request is not cleared: its start is running (or is recovered), and its outcome releases it.
            if (previous && !previous.claim) await trx('task_drafts').where({ draft_id: draftId }).update({ pending_start: null });
            return { waiting: false as const, admission: await admitPlanStart(trx, draftId, now) };
        }
        await trx('task_drafts').where({ draft_id: draftId }).update({ pending_start: JSON.stringify(stored) });
        const wasStored = Boolean(previous && !previous.claim);
        await appendRepositoryEvent(trx, {
            repository: draft.repository, domain: 'plan', type: 'waiting', entityId: draftId, planId: draftId,
            payload: { ...journalWaitingFor(draft.repository, waitingFor), source: request.source, replaced: wasStored },
            occurredAt: requestedAt,
        });
        return { waiting: true as const, replaced: wasStored, waitingFor, requestedAt };
    });
    if (outcome.waiting) return outcome;
    const { admission } = outcome;
    return { waiting: false, admission, release: () => releasePlanStartAdmission(draftId, admission, { database }) };
}

/**
 * The prerequisites a `plan` / `waiting` event names. The event is read by whoever can read the
 * plan's repository journal, which may not cover a prerequisite's repository (an MCP grant limited
 * to this repository): only the ids of prerequisites in the plan's own repository are listed, and
 * the others are counted.
 */
function journalWaitingFor(repository: string, waitingFor: PlanPrerequisite[]): { waitingFor: string[]; waitingForElsewhere: number } {
    const here = waitingFor.filter(prerequisite => prerequisite.repository?.toLowerCase() === repository.toLowerCase());
    return { waitingFor: here.map(prerequisite => prerequisite.planId), waitingForElsewhere: waitingFor.length - here.length };
}

/**
 * Cancels a waiting start: the stored request is removed and the plan is as it was before. A start
 * already claimed (its prerequisites landed and it is being started) is not cancelled.
 */
export async function cancelPendingPlanStart(draftId: string, { database = db }: DatabaseOption = {}): Promise<boolean> {
    return clearUnclaimedStart(draftId, database);
}

/**
 * What one attempt to start a waiting plan did. `claimed`: another attempt holds the start now.
 * `deferred`: the runner could not run or refuse it yet; it is kept and tried again.
 */
export type WaitingStartOutcome = 'started' | 'refused' | 'not_waiting' | 'not_ready' | 'paused' | 'no_runner' | 'claimed' | 'deferred';

export interface StartWaitingPlanOptions extends DatabaseOption {
    log?: Log;
    /** Overrides the registered runner (tests). */
    run?: PlanStartRunner;
    /** The clock claims are dated and their leases judged by (tests). */
    now?: () => number;
}

type DraftRow = { pending_start?: string | null; paused?: unknown; repository?: string; user_id?: string | null; name?: string | null };

/**
 * The issues a stored request selects: the `implement_plan` issues, the issue of an implement-route
 * start, or null for an execution-queue start (it queues every pending issue).
 */
function selectedIssues(request: PlanStartRequest): number[] | null {
    const numbers = (values: unknown[]) => values.map(Number).filter(value => Number.isInteger(value) && value > 0);
    if (request.source === 'mcp') return Array.isArray(request.args.issues) ? numbers(request.args.issues as unknown[]) : [];
    if (request.args.route === 'implement') return numbers([request.args.issueNumber]);
    return null;
}

/** The plan's start state for a request: the evidence a recovered claim compares with the one it recorded. */
async function readStartEvidence(draftId: string, request: PlanStartRequest, database: Knex): Promise<Pick<PlanStartClaim, 'pendingIssues' | 'executionId'>> {
    const selected = selectedIssues(request);
    const query = database('plan_issues').where({ draft_id: draftId, status: 'pending' });
    if (selected) query.whereIn('issue_number', selected);
    const pending = await query.orderBy('issue_number').select('issue_number') as Array<{ issue_number: number }>;
    const queue = await database('epic_execution_queues').where({ draft_id: draftId, status: 'active' }).first('execution_id') as { execution_id?: string } | undefined;
    return { pendingIssues: pending.map(row => Number(row.issue_number)), executionId: queue?.execution_id ?? null };
}

/**
 * How far the claimed start got: `none` (nothing it dispatched), `complete`, or `partial` with the
 * selected issues it has not started yet.
 */
type StartProgress = { kind: 'none' } | { kind: 'complete' } | { kind: 'partial'; remaining: number[] };

/**
 * How far the claimed start has run since the claim recorded the plan's state. Only evidence of the
 * stored request counts, never another start of the plan's other issues, and the start is complete
 * only once every selected issue pending then is accounted for: dispatched since (a closed one needs
 * no start), or held by a sequential or graph execution queue that was not active then (it starts
 * the issues it holds itself, whichever start created it). A parallel queue only tracks the issues
 * its start dispatched, so it holds nothing here. A queue that holds only some of them (another
 * start of a subset of the request, or one interrupted between dispatches) does not discharge the
 * rest: they are still owed. A start that dispatches its selected issues itself is then `partial`
 * with the issues left; an execution-queue start (which queues every pending issue behind what runs)
 * is run again. With no evidence at all it is `none`.
 */
async function startProgressSince(draftId: string, request: PlanStartRequest, claim: PlanStartClaim, database: Knex): Promise<StartProgress> {
    const selected = selectedIssues(request);
    // A claim recorded every pending issue before claims were scoped to their request: only the request's own count.
    const issues = selected ? claim.pendingIssues.filter(issue => selected.includes(issue)) : claim.pendingIssues;
    if (!issues.length) return { kind: 'none' };
    const held = await heldByNewQueue(draftId, claim, issues, database);
    const rows = await database('plan_issues').where({ draft_id: draftId }).whereIn('issue_number', issues)
        .select('issue_number', 'status') as Array<{ issue_number: number; status: string }>;
    const dispatched = rows.some(row => row.status !== 'pending' && row.status !== 'closed');
    // An execution-queue start is only evidenced by a queue; a start of selected issues also by their dispatch.
    if (!held.size && (!selected || !dispatched)) return { kind: 'none' };
    const owed = rows.filter(row => row.status === 'pending' && !held.has(Number(row.issue_number)))
        .map(row => Number(row.issue_number)).sort((left, right) => left - right);
    if (!owed.length) return { kind: 'complete' };
    return selected ? { kind: 'partial', remaining: owed } : { kind: 'none' };
}

/**
 * The issues (of `issues`) a sequential or graph execution queue that became active after the claim
 * recorded the plan's state holds; empty when there is none, or it is a parallel queue.
 */
async function heldByNewQueue(draftId: string, claim: PlanStartClaim, issues: number[], database: Knex): Promise<Set<number>> {
    const current = await database('epic_execution_queues').where({ draft_id: draftId, status: 'active' })
        .first('execution_id', 'parallel') as { execution_id?: string; parallel?: unknown } | undefined;
    if (!current?.execution_id || current.execution_id === claim.executionId || current.parallel) return new Set();
    const rows = await database('epic_execution_queue_issues').where({ draft_id: draftId, execution_id: current.execution_id })
        .whereIn('issue_number', issues).select('issue_number') as Array<{ issue_number: number }>;
    return new Set(rows.map(row => Number(row.issue_number)));
}

/**
 * How far an interrupted claim's start had got (`none` for a stored request not claimed yet). A
 * start found complete is released here: running it again would start the plan twice.
 */
async function recoveredProgress(draftId: string, raw: string, stored: StoredPlanStart, { database, log }: { database: Knex; log: Log }): Promise<StartProgress> {
    if (!stored.claim) return { kind: 'none' };
    const progress = await startProgressSince(draftId, withoutClaim(stored), stored.claim, database);
    if (progress.kind === 'complete') {
        // The interrupted start dispatched before its outcome was recorded.
        await releaseClaim(draftId, raw, database);
        log.info({ draftId, claimId: stored.claim.id }, 'An interrupted automatic start of a waiting plan had already started it');
    }
    return progress;
}

/** Releases a claim once its outcome is recorded (compare-and-swap: a newer request is kept). */
async function releaseClaim(draftId: string, claimedRaw: string, database: Knex): Promise<void> {
    await database('task_drafts').where({ draft_id: draftId, pending_start: claimedRaw }).update({ pending_start: null });
}

/**
 * Starts a waiting plan from its stored request once every prerequisite has landed and the plan is
 * not paused. The request is claimed under a compare-and-swap before it runs, so it runs once; the
 * claim stays stored, with a stable execution identity, until the start's outcome is recorded.
 *
 * A claim whose lease has lapsed and that no attempt in this process runs was interrupted (its
 * process stopped). It is recovered under the same identity: when the plan's state shows the start
 * already dispatched everything it selected it is only released; when it dispatched some selected
 * issues and not others, the runner starts the rest (`remainingIssues`); otherwise the start runs
 * again (`recovered: true`), which a runner can make idempotent on the identity. A refusal is recorded (one notification and one
 * `start_refused` event) before the claim is released.
 */
export async function startWaitingPlan(draftId: string, { database = db, log = logger, run, now = Date.now }: StartWaitingPlanOptions = {}): Promise<WaitingStartOutcome> {
    const draft = await database('task_drafts').where({ draft_id: draftId })
        .first('pending_start', 'paused', 'repository', 'user_id', 'name') as DraftRow | undefined;
    const stored = parseRequest(draft?.pending_start);
    if (!draft || !stored) return 'not_waiting';
    if (draft.paused) return 'paused';
    const claim = stored.claim;
    if (claim && (runningClaims.has(claim.id) || now() - Date.parse(claim.claimedAt) < PLAN_START_CLAIM_LEASE_MS)) return 'claimed';
    if (!claim && (await unlandedPlanPrerequisites(draftId, { database })).length) return 'not_ready';
    const start = run ?? runner;
    if (!start) {
        log.info({ draftId }, 'A waiting plan is ready to start, but this process has no start runner; another process will start it');
        return 'no_runner';
    }
    const progress = await recoveredProgress(draftId, draft.pending_start!, stored, { database, log });
    if (progress.kind === 'complete') return 'started';
    const taken = await takeClaim(draftId, draft.pending_start!, stored, { now, database });
    if (taken === 'not_ready' || taken === 'claimed') return taken;
    const { claim: next, claimedRaw } = taken;
    // A start interrupted between its dispatches finishes the issues it had not started; the claim is kept until it does.
    return runClaimedStart({ draftId, draft, request: withoutClaim(stored), claim: next, readRaw: draft.pending_start!, claimedRaw, recovered: Boolean(claim),
        remainingIssues: progress.kind === 'partial' ? progress.remaining : undefined, start, database, log });
}

/**
 * Claims the stored request (compare-and-swap on the request read) under the plan row's lock. A new
 * claim checks the prerequisites again under that lock: a prerequisite change is ordered before it
 * (and seen) or after it (and refused while the claim is held, see `planStartAdmission`).
 */
async function takeClaim(draftId: string, readRaw: string, stored: StoredPlanStart, { now, database }: { now: () => number; database: Knex }):
    Promise<{ claim: PlanStartClaim; claimedRaw: string } | 'not_ready' | 'claimed'> {
    return database.transaction(async trx => {
        const row = await lockPlanRow<{ pending_start?: unknown }>(trx, draftId, ['pending_start']);
        if (row?.pending_start !== readRaw) return 'claimed';
        const request = withoutClaim(stored);
        if (!stored.claim && (await unlandedPlanPrerequisites(draftId, { database: trx })).length) return 'not_ready';
        const claim: PlanStartClaim = stored.claim ? { ...stored.claim, claimedAt: new Date(now()).toISOString() }
            : { id: randomUUID(), claimedAt: new Date(now()).toISOString(), ...await readStartEvidence(draftId, request, trx) };
        const claimedRaw = JSON.stringify({ ...request, claim });
        const taken = await trx('task_drafts').where({ draft_id: draftId, pending_start: readRaw }).update({ pending_start: claimedRaw });
        return taken ? { claim, claimedRaw } : 'claimed';
    });
}

async function runClaimedStart({ draftId, draft, request, claim, readRaw, claimedRaw, recovered, remainingIssues, start, database, log }: {
    draftId: string; draft: DraftRow; request: PlanStartRequest; claim: PlanStartClaim; readRaw: string; claimedRaw: string; recovered: boolean;
    remainingIssues?: number[]; start: PlanStartRunner; database: Knex; log: Log;
}): Promise<WaitingStartOutcome> {
    runningClaims.add(claim.id);
    if (remainingIssues) log.info({ draftId, claimId: claim.id, remainingIssues }, 'An interrupted automatic start of a waiting plan started some of its issues; starting the rest');
    try {
        await start(draftId, request, { claimId: claim.id, recovered, ...(remainingIssues ? { remainingIssues } : {}) });
    } catch (error) {
        if ((error as { code?: unknown } | null)?.code === PLAN_START_DEFERRED) {
            // Put back as read (compare-and-swap): a recovered claim keeps its lapsed lease, so the next attempt retries it.
            await database('task_drafts').where({ draft_id: draftId, pending_start: claimedRaw }).update({ pending_start: readRaw });
            log.info({ draftId, claimId: claim.id, reason: (error as Error).message }, 'The automatic start of a waiting plan was deferred; it is tried again');
            return 'deferred';
        }
        await recordStartRefusal({ draftId, draft, request, claimedRaw, error, database, log });
        return 'refused';
    } finally {
        runningClaims.delete(claim.id);
    }
    await releaseClaim(draftId, claimedRaw, database);
    log.info({ draftId, source: request.source, claimId: claim.id, recovered }, 'Started a waiting plan: its prerequisites have landed');
    return 'started';
}

function refusalOf(error: unknown): { code: string; reason: string } {
    const candidate = error as { code?: unknown; message?: unknown } | null;
    const code = typeof candidate?.code === 'string' && candidate.code ? candidate.code : 'START_FAILED';
    const reason = typeof candidate?.message === 'string' && candidate.message ? candidate.message : String(error);
    return { code, reason: reason.slice(0, 1000) };
}

/**
 * Records a refused start: the refusal is stored in the transaction that releases the claim, so the
 * owed event and notification survive any failure to record them now (the sweep retries them), and
 * the refused start is not run again.
 */
async function recordStartRefusal({ draftId, draft, request, claimedRaw, error, database, log }: {
    draftId: string; draft: DraftRow; request: PlanStartRequest; claimedRaw: string; error: unknown; database: Knex; log: Log;
}): Promise<void> {
    const { code, reason } = refusalOf(error);
    log.warn({ draftId, code, reason }, 'The automatic start of a waiting plan was refused');
    const userId = typeof draft.user_id === 'string' && draft.user_id ? draft.user_id : request.requestedBy.userId;
    const refusal = { key: `plan-start-refused:${draftId}:${request.requestedAt ?? ''}`, code, reason, source: request.source, userId,
        refusedAt: new Date().toISOString(), ...(request.origin ? { origin: request.origin } : {}) };
    await database.transaction(async trx => {
        await storeStartRefusal(trx, draftId, refusal);
        await releaseClaim(draftId, claimedRaw, trx);
    });
    // Whatever is not recorded now stays owed and is recorded by the recovery sweep.
    await deliverStartRefusals(draftId, { database, log })
        .catch(deliveryError => log.warn({ draftId, error: (deliveryError as Error)?.message ?? String(deliveryError) }, 'Failed to record a refused plan start; it is retried'));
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

/** At most this many waiting plans are tried per sweep; each sweep continues where the last one stopped. */
const SWEEP_LIMIT = 25;

/**
 * Recovery sweep: starts waiting plans whose prerequisites have all landed and that are not paused,
 * so a landing hook that never ran (another process, a crash) is repaired, and finishes claims a
 * stopped process left (see `startWaitingPlan`).
 */
export async function startReadyWaitingPlans(options: StartWaitingPlanOptions = {}): Promise<{ started: number; refused: number }> {
    const database = options.database ?? db;
    // Refusals whose event or notification could not be recorded when the start was refused.
    await deliverPendingStartRefusals({ database, log: options.log ?? logger })
        .catch(error => (options.log ?? logger).warn({ error: (error as Error)?.message ?? String(error) }, 'Failed to record refused plan starts'));
    if (!(options.run ?? runner)) return { started: 0, refused: 0 };
    // A rotating window: plans tried here and left waiting (a deferred start, a claim another process
    // holds) do not keep the plans after them from being tried.
    const draftIds = await selectSweepWindow(database, 'ready-waiting-plans', SWEEP_LIMIT, () => database('task_drafts')
        .whereNotNull('pending_start').where(query => query.where('paused', false).orWhereNull('paused'))
        .whereNotExists(database('task_draft_dependencies as d').join('task_drafts as p', 'p.draft_id', 'd.depends_on_draft_id')
            .whereRaw('?? = ??', ['d.draft_id', 'task_drafts.draft_id']).whereNull('p.landed_at').select(database.raw('1'))));
    let started = 0, refused = 0;
    for (const draftId of draftIds) {
        try {
            const outcome = await startWaitingPlan(draftId, options);
            if (outcome === 'started') started++;
            if (outcome === 'refused') refused++;
        } catch (error) {
            (options.log ?? logger).warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Failed to start a waiting plan');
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
