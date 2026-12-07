/**
 * The single dispatch record of an issue.
 *
 * Every trigger (webhook, poll, plan, submission, retry) enqueues its issue
 * job through `enqueueIssueDispatch`. One SQLite row per issue decides, in one
 * transaction, whether it starts a dispatch: when there is no row, or the
 * row's dispatch is over. Otherwise the trigger is answered "already queued".
 * Each dispatch has a job ID of its own, so nothing in BullMQ is ever replaced
 * or deleted to make room for it and failed jobs stay for inspection.
 *
 *   queued ──admitted──▶ running ──▶ dispatched   the matrix children were added
 *     │                     ├──────▶ failed       its attempts are spent
 *     │                     ├──────▶ refused      ... on a disk-pressure refusal
 *     └─────────────────────┴──────▶ abandoned    its job is gone from the queue
 *
 * A row is committed before its job is added. A producer that stops in between
 * loses nothing: the next trigger (with its own data), or `recoverIssueDispatches`,
 * adds the row's job, and a duplicate add is ignored under the same job ID.
 * A dispatch whose job is gone is taken over only while the row is still as it
 * was when the queue was read (`revision`). The `generation` a job carries is
 * checked when a worker admits it, so a producer that resumes after a takeover
 * can add its job but never run it.
 */
import { randomBytes } from 'node:crypto';
import type { JobsOptions } from 'bullmq';
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import type { IssueJobData } from './taskQueue.types.js';
import { ISSUE_JOB_NAME } from './issueDiskPressureDeferral.js';

export type IssueDispatchState = 'queued' | 'running' | 'dispatched' | 'failed' | 'refused' | 'abandoned';
export type IssueDispatchEnd = Exclude<IssueDispatchState, 'queued' | 'running'>;

export const LIVE_DISPATCH_STATES: readonly IssueDispatchState[] = ['queued', 'running'];

export interface IssueDispatchRow {
    repository: string;
    issue_number: number;
    dispatch_id: string;
    generation: number;
    revision: number;
    state: IssueDispatchState;
    job_id: string;
    correlation_id: string | null;
    job_data: string | null;
    failure: string | null;
    enqueued_at: number | null;
    started_at: number | null;
    finished_at: number | null;
    created_at: number;
    updated_at: number;
}

/** The part of the issue queue a dispatch uses. */
export interface DispatchQueue {
    add(name: string, data: IssueJobData, opts: JobsOptions): Promise<unknown>;
    getJob(jobId: string): Promise<{ failedReason?: string; getState(): Promise<string> } | null | undefined>;
}

const DAY_SECONDS = 24 * 3600;
/** Failed jobs are kept for inspection, as under the queue's default options; completed ones are recorded on the row. */
export const KEEP_FAILED_JOB = { age: 7 * DAY_SECONDS };

const DISPATCH_JOB_OPTIONS: JobsOptions = {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: true,
    removeOnFail: KEEP_FAILED_JOB,
};

export const isLiveDispatch = (row: Pick<IssueDispatchRow, 'state'>): boolean => LIVE_DISPATCH_STATES.includes(row.state);

export const dispatchRepository = (owner: string, repo: string): string => `${owner}/${repo}`.toLowerCase();

/** One part without hyphens, so readers that drop a job ID's last part still find the issue. */
const newDispatchId = (): string => randomBytes(8).toString('hex');

export const issueDispatchJobId = (owner: string, repo: string, issueNumber: number, dispatchId: string): string =>
    `issue-${owner}-${repo}-${issueNumber}-${dispatchId}`;

/** The ID every issue's job had before dispatch records. */
export const legacyIssueJobId = (owner: string, repo: string, issueNumber: number): string => `issue-${owner}-${repo}-${issueNumber}`;

const ENDED_JOB_STATES = new Set(['completed', 'failed', 'unknown']);

export type QueuedJobState = { live: true } | { live: false; end: 'completed' | 'failed' | 'absent'; failedReason?: string };

/** Whether the queue may still run the job; how it ended otherwise. */
export async function readQueuedJob(queue: Pick<DispatchQueue, 'getJob'>, jobId: string): Promise<QueuedJobState> {
    const job = await queue.getJob(jobId);
    if (!job) return { live: false, end: 'absent' };
    const state = await job.getState();
    if (!ENDED_JOB_STATES.has(state)) return { live: true };
    // Unknown: removed between the read and its state.
    if (state === 'unknown') return { live: false, end: 'absent' };
    return { live: false, end: state as 'completed' | 'failed', ...(job.failedReason ? { failedReason: job.failedReason } : {}) };
}

export async function readIssueDispatch(database: Knex, owner: string, repo: string, issueNumber: number): Promise<IssueDispatchRow | undefined> {
    return database<IssueDispatchRow>('issue_dispatch').where({ repository: dispatchRepository(owner, repo), issue_number: issueNumber }).first();
}

/**
 * The data of the issue's job, the evidence a claimed plugin command reads:
 * the job of the issue's dispatch while the queue holds it, the data its live
 * dispatch record committed for its add otherwise, or a job queued before
 * dispatch records under the issue's old job ID.
 */
export async function readIssueDispatchJobData(
    queue: { getJob(jobId: string): Promise<{ data?: unknown } | null | undefined> },
    { owner, repo, issueNumber }: Pick<IssueDispatchRequest, 'owner' | 'repo' | 'issueNumber'>, database: Knex = db,
): Promise<unknown> {
    const row = await readIssueDispatch(database, owner, repo, issueNumber);
    if (!row) return (await queue.getJob(legacyIssueJobId(owner, repo, issueNumber)))?.data;
    const job = await queue.getJob(row.job_id);
    if (job) return job.data;
    return isLiveDispatch(row) && row.job_data ? JSON.parse(row.job_data) as unknown : undefined;
}

export interface IssueDispatchRequest {
    owner: string;
    repo: string;
    issueNumber: number;
    /** The issue job's data, without the dispatch fields this adds. */
    data: IssueJobData;
    /** The plan the trigger came from; otherwise the issue's newest plan issue waits for the dispatch. */
    draftId?: string;
}

export interface IssueDispatchResult {
    /** `already_queued`: a live dispatch of the issue keeps the request, and nothing was added. */
    outcome: 'enqueued' | 'already_queued';
    jobId: string;
    /** Absent for a live job from before dispatch records. */
    dispatchId?: string;
}

export interface IssueDispatchDeps {
    queue: DispatchQueue;
    database?: Knex;
    now?: () => number;
    newId?: () => string;
    /** Wraps the queue add, as with the caller's retries: adding the same job again is ignored by the queue. */
    retryAdd?: (add: () => Promise<unknown>) => Promise<unknown>;
}

const OPEN_PLAN_STATUSES = ['pending', 'processing'];

/**
 * Points the plan issue that waits for this dispatch at it: the draft's, or
 * the issue's newest one while it is not finished. A plan that starts its own
 * issue marks it processing next, so its row is linked whatever its status.
 * Historical plan issues are never linked, so a refusal can never reset them.
 */
async function linkPlanIssue(trx: Knex, { owner, repo, issueNumber, draftId }: IssueDispatchRequest, dispatchId: string): Promise<void> {
    const rows = trx('plan_issues').whereRaw('lower(repository) = ?', [dispatchRepository(owner, repo)]).where({ issue_number: issueNumber });
    if (draftId) void rows.where({ draft_id: draftId });
    const row = await rows.orderBy('created_at', 'desc').orderBy('id', 'desc').first('id', 'status', 'task_id', 'issue_dispatch_id') as
        { id: number; status: string; task_id: string | null; issue_dispatch_id: string | null } | undefined;
    if (!row || (!draftId && !OPEN_PLAN_STATUSES.includes(row.status)) || row.issue_dispatch_id === dispatchId) return;
    await trx('plan_issues').where({ id: row.id }).update({ issue_dispatch_id: dispatchId, issue_dispatch_task_id: row.task_id });
}

const jobDataOf = (request: IssueDispatchRequest, { dispatch_id, generation }: Pick<IssueDispatchRow, 'dispatch_id' | 'generation'>): string =>
    JSON.stringify({ ...request.data, issueDispatchId: dispatch_id, issueDispatchGeneration: generation } satisfies IssueJobData);

type Claim = { row: IssueDispatchRow; claimed: boolean };

/**
 * Starts a dispatch unless a live one exists. `ended` names a live row whose
 * job the queue no longer runs: it is taken over only while its generation and
 * revision are as they were when the queue was read.
 */
async function claimDispatch(
    database: Knex, request: IssueDispatchRequest, ended: IssueDispatchRow | null, { now, newId }: { now: () => number; newId: () => string },
): Promise<Claim> {
    const { owner, repo, issueNumber } = request;
    return database.transaction(async trx => {
        const key = { repository: dispatchRepository(owner, repo), issue_number: issueNumber };
        const current = await trx<IssueDispatchRow>('issue_dispatch').where(key).first();
        const takeover = ended !== null && current?.generation === ended.generation && current.revision === ended.revision;
        if (current && isLiveDispatch(current) && !takeover) {
            await linkPlanIssue(trx, request, current.dispatch_id);
            if (current.state !== 'queued' || current.enqueued_at !== null) return { row: current, claimed: false };
            // Not added yet: this trigger's data runs. A retry request the earlier data carried is selected from its
            // own record while it is owed; carried on, it would keep a later, independent trigger from running.
            const renewed = { correlation_id: request.data.correlationId ?? null, job_data: jobDataOf(request, current), revision: current.revision + 1, updated_at: now() };
            await trx<IssueDispatchRow>('issue_dispatch').where(key).update(renewed);
            return { row: { ...current, ...renewed }, claimed: false };
        }
        const dispatchId = newId();
        const generation = (current?.generation ?? 0) + 1;
        const timestamp = now();
        const row: IssueDispatchRow = {
            ...key, dispatch_id: dispatchId, generation, revision: 1, state: 'queued', job_id: issueDispatchJobId(owner, repo, issueNumber, dispatchId),
            correlation_id: request.data.correlationId ?? null, job_data: jobDataOf(request, { dispatch_id: dispatchId, generation }), failure: null,
            enqueued_at: null, started_at: null, finished_at: null, created_at: timestamp, updated_at: timestamp,
        };
        await trx<IssueDispatchRow>('issue_dispatch').insert(row).onConflict(['repository', 'issue_number']).merge();
        await linkPlanIssue(trx, request, dispatchId);
        return { row, claimed: true };
    });
}

/**
 * Adds the row's job, whichever producer committed the row, and records that
 * the queue has it. Returns whether this call was the one that recorded it.
 * A producer whose dispatch was taken over meanwhile adds nothing; should it
 * be taken over during the add itself, the worker refuses its generation.
 */
export async function addDispatchJob(row: IssueDispatchRow, { queue, database = db, now = Date.now, retryAdd = add => add() }: IssueDispatchDeps): Promise<boolean> {
    const own = { dispatch_id: row.dispatch_id, generation: row.generation };
    const pending = () => database<IssueDispatchRow>('issue_dispatch').where(own).whereNull('enqueued_at');
    const current = await pending().where({ state: 'queued' }).first();
    if (!current?.job_data) return false;
    const data = JSON.parse(current.job_data) as IssueJobData;
    await retryAdd(() => queue.add(ISSUE_JOB_NAME, data, { ...DISPATCH_JOB_OPTIONS, jobId: current.job_id }));
    return Number(await pending().update({ enqueued_at: now(), updated_at: now() })) === 1;
}

/** An issue job added before dispatch records that the queue may still run; only an issue without a row can have one. */
async function liveLegacyJob(queue: DispatchQueue, { owner, repo, issueNumber }: IssueDispatchRequest): Promise<string | null> {
    const jobId = legacyIssueJobId(owner, repo, issueNumber);
    return (await readQueuedJob(queue, jobId)).live ? jobId : null;
}

/** Enqueues the issue's job, or keeps the live one. Throws when the queue could not be reached; the dispatch is then still owed, and recovered. */
export async function enqueueIssueDispatch(request: IssueDispatchRequest, deps: IssueDispatchDeps): Promise<IssueDispatchResult> {
    const { database = db, now = Date.now, newId = newDispatchId, queue } = deps;
    const seen = await readIssueDispatch(database, request.owner, request.repo, request.issueNumber);
    let ended: IssueDispatchRow | null = null;
    if (!seen) {
        const legacy = await liveLegacyJob(queue, request);
        if (legacy) return { outcome: 'already_queued', jobId: legacy };
    } else if (isLiveDispatch(seen) && (seen.enqueued_at !== null || seen.state === 'running')) {
        ended = (await readQueuedJob(queue, seen.job_id)).live ? null : seen;
    }
    const { row, claimed } = await claimDispatch(database, request, ended, { now, newId });
    if (claimed && ended) {
        logger.warn({ repository: row.repository, issueNumber: row.issue_number, jobId: ended.job_id, generation: ended.generation, replacement: row.job_id },
            'Took over an issue dispatch whose job is no longer in the queue');
    }
    // Not claimed and not added yet: its producer is between its commit and its add, or stopped there.
    const added = await addDispatchJob(row, deps);
    return { outcome: added ? 'enqueued' : 'already_queued', jobId: row.job_id, dispatchId: row.dispatch_id };
}

/**
 * A worker admitted the job and is about to run its processor. False when the
 * job's dispatch is over or another generation replaced it: it must not run.
 */
export async function startIssueDispatch(dispatchId: string, generation: number | undefined, { database = db, now = Date.now }: { database?: Knex; now?: () => number } = {}): Promise<boolean> {
    const timestamp = now();
    const updated = await database('issue_dispatch').where({ dispatch_id: dispatchId, generation: generation ?? 0 }).whereIn('state', [...LIVE_DISPATCH_STATES])
        .update({
            state: 'running', revision: database.raw('revision + 1'), updated_at: timestamp,
            started_at: database.raw('coalesce(started_at, ?)', [timestamp]), enqueued_at: database.raw('coalesce(enqueued_at, ?)', [timestamp]),
        });
    return Number(updated) === 1;
}

/**
 * Ends a live dispatch. False when it was already over, or is no longer the
 * issue's. `seen` limits it to the revision its evidence was read for.
 */
export async function endIssueDispatch(
    dispatchId: string, state: IssueDispatchEnd, failure: string | null = null,
    { database = db, now = Date.now, seen }: { database?: Knex; now?: () => number; seen?: Pick<IssueDispatchRow, 'revision'> } = {},
): Promise<boolean> {
    const timestamp = now();
    const updated = await database('issue_dispatch').where({ dispatch_id: dispatchId, ...(seen ? { revision: seen.revision } : {}) })
        .whereIn('state', [...LIVE_DISPATCH_STATES])
        .update({ state, failure, job_data: null, finished_at: timestamp, updated_at: timestamp, revision: database.raw('revision + 1') });
    return Number(updated) === 1;
}
