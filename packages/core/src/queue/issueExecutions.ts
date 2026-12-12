/**
 * The executions of an issue's dispatches: one per model and base of its
 * matrix, each a child job.
 *
 * A dispatch ends once its children are added, so a later one may find an
 * earlier dispatch's child still waiting or running for the same target. It
 * keeps that child instead of adding a second one, and takes responsibility
 * for it: the child's outcome settles the dispatch that last kept it.
 * A child refused for disk pressure therefore always settles the dispatch its
 * plan issue waits for.
 */
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import { readQueuedJob, type DispatchQueue, type IssueDispatchRow } from './issueDispatch.js';

export type IssueExecutionState = 'queued' | 'running' | 'completed' | 'failed' | 'refused' | 'abandoned';
export type IssueExecutionEnd = Exclude<IssueExecutionState, 'queued' | 'running'>;
export const LIVE_EXECUTION_STATES: readonly IssueExecutionState[] = ['queued', 'running'];

export interface IssueExecutionRow {
    job_id: string;
    repository: string;
    issue_number: number;
    target: string;
    dispatch_id: string;
    fenced: boolean | number;
    revision: number;
    state: IssueExecutionState;
    correlation_id: string | null;
    failure: string | null;
    enqueued_at: number | null;
    started_at: number | null;
    finished_at: number | null;
    created_at: number;
    updated_at: number;
}

/** The dispatcher's own dispatch is over or was taken over: it must add nothing more. */
export class IssueDispatchSupersededError extends Error {
    constructor(dispatchId: string) {
        super(`Issue dispatch ${dispatchId} is no longer current`);
        this.name = 'IssueDispatchSupersededError';
    }
}

export interface IssueExecutionClaim {
    /** The dispatch that adds the execution, as its job carries it. */
    dispatchId: string;
    generation: number;
    /** What runs: the model and base, unique within the issue. */
    target: string;
    jobId: string;
    /** Whether the record alone fences the job ID; false for IDs other records fence, which are always added. */
    fenced: boolean;
    correlationId?: string;
}

export interface ClaimedExecution {
    /** The job to add, or the live one kept. */
    jobId: string;
    /** Whether the job is still to be added. */
    add: boolean;
}

type Deps = { database?: Knex; now?: () => number };
const isLive = (row: Pick<IssueExecutionRow, 'state'>) => LIVE_EXECUTION_STATES.includes(row.state);

async function claimOnce(
    claim: IssueExecutionClaim, ended: IssueExecutionRow | null, { database, now }: Required<Deps>,
): Promise<{ row: IssueExecutionRow; claimed: boolean }> {
    return database.transaction(async trx => {
        const dispatch = await trx<IssueDispatchRow>('issue_dispatch')
            .where({ dispatch_id: claim.dispatchId, generation: claim.generation, state: 'running' }).first();
        if (!dispatch) throw new IssueDispatchSupersededError(claim.dispatchId);
        const timestamp = now();
        const executions = () => trx<IssueExecutionRow>('issue_dispatch_executions');
        const keep = async (row: IssueExecutionRow) => {
            if (row.dispatch_id !== claim.dispatchId) {
                await executions().where({ job_id: row.job_id }).update({ dispatch_id: claim.dispatchId, revision: row.revision + 1, updated_at: timestamp });
            }
            return { row, claimed: false };
        };
        const own = await executions().where({ job_id: claim.jobId }).first();
        if (own) return keep(own);
        if (claim.fenced) {
            const live = await executions().where({ repository: dispatch.repository, issue_number: dispatch.issue_number, target: claim.target })
                .whereIn('state', [...LIVE_EXECUTION_STATES]).orderBy('created_at', 'desc').first();
            if (live && !(ended?.job_id === live.job_id && ended.revision === live.revision)) return keep(live);
            if (live) await executions().where({ job_id: live.job_id }).update({ state: 'abandoned', finished_at: timestamp, updated_at: timestamp, revision: live.revision + 1 });
        }
        const row: IssueExecutionRow = {
            job_id: claim.jobId, repository: dispatch.repository, issue_number: dispatch.issue_number, target: claim.target, dispatch_id: claim.dispatchId,
            fenced: claim.fenced, revision: 1, state: 'queued', correlation_id: claim.correlationId ?? null, failure: null,
            enqueued_at: null, started_at: null, finished_at: null, created_at: timestamp, updated_at: timestamp,
        };
        await executions().insert(row);
        return { row, claimed: true };
    });
}

/** Claims one execution of a running dispatch, committed before its job is added. */
export async function claimIssueExecution(
    claim: IssueExecutionClaim, { queue, database = db, now = Date.now }: Deps & { queue: Pick<DispatchQueue, 'getJob'> },
): Promise<ClaimedExecution> {
    let { row, claimed } = await claimOnce(claim, null, { database, now });
    // Another dispatch's child that the queue no longer holds is not one to keep.
    if (!claimed && row.job_id !== claim.jobId && row.enqueued_at !== null && !(await readQueuedJob(queue, row.job_id)).live) {
        const live = await database<IssueExecutionRow>('issue_dispatch_executions').where({ job_id: row.job_id }).first();
        // Only while it is as it was kept; a child that moved since is still the target's.
        const unchanged = live && isLive(live) && live.state === row.state && live.started_at === row.started_at;
        ({ row, claimed } = await claimOnce(claim, unchanged ? live : null, { database, now }));
    }
    return { jobId: row.job_id, add: claimed || !claim.fenced || (isLive(row) && row.enqueued_at === null) };
}

/** The queue accepted the execution's job. */
export async function markIssueExecutionEnqueued(jobId: string, { database = db, now = Date.now }: Deps = {}): Promise<void> {
    await database('issue_dispatch_executions').where({ job_id: jobId }).whereNull('enqueued_at').update({ enqueued_at: now(), updated_at: now() });
}

export const readIssueExecution = (database: Knex, jobId: string): Promise<IssueExecutionRow | undefined> =>
    database<IssueExecutionRow>('issue_dispatch_executions').where({ job_id: jobId }).first();

/** A worker admitted the child and is about to run it. False when its record is over: it must not run again. */
export async function startIssueExecution(jobId: string, { database = db, now = Date.now }: Deps = {}): Promise<boolean> {
    const timestamp = now();
    const updated = await database('issue_dispatch_executions').where({ job_id: jobId })
        .where(rows => rows.whereIn('state', [...LIVE_EXECUTION_STATES]).orWhere({ fenced: false }))
        .update({
            state: 'running', finished_at: null, failure: null, revision: database.raw('revision + 1'), updated_at: timestamp,
            started_at: database.raw('coalesce(started_at, ?)', [timestamp]), enqueued_at: database.raw('coalesce(enqueued_at, ?)', [timestamp]),
        });
    if (Number(updated) === 1) return true;
    // Without a record (a job from before them) there is nothing to fence it by.
    return !await readIssueExecution(database, jobId);
}

/**
 * Ends an execution. False when it was already over. `seen` limits it to the
 * revision its evidence was read for; `handedOff` also ends one whose job
 * completed by handing its work to another job (a usage-limit retry).
 */
export async function endIssueExecution(
    jobId: string, state: IssueExecutionEnd, failure: string | null = null,
    { database = db, now = Date.now, seen, handedOff = false }: Deps & { seen?: Pick<IssueExecutionRow, 'revision'>; handedOff?: boolean } = {},
): Promise<boolean> {
    const timestamp = now();
    const from: IssueExecutionState[] = handedOff ? [...LIVE_EXECUTION_STATES, 'completed', 'failed', 'abandoned'] : [...LIVE_EXECUTION_STATES];
    const updated = await database('issue_dispatch_executions').where({ job_id: jobId, ...(seen ? { revision: seen.revision } : {}) }).whereIn('state', from)
        .update({ state, failure, finished_at: timestamp, updated_at: timestamp, revision: database.raw('revision + 1') });
    return Number(updated) === 1;
}
