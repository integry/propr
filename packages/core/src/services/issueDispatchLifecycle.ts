/**
 * What happens to an issue job, recorded on its dispatch or execution: the
 * worker admitted it, it completed, or it failed for good; and the recovery of
 * records whose producer or worker stopped before recording it.
 */
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { isWorktreeDiskPressureError } from '../storage/lifecycle.js';
import type { IssueJobData } from '../queue/taskQueue.types.js';
import {
    addDispatchJob, endIssueDispatch, LIVE_DISPATCH_STATES, readQueuedJob, startIssueDispatch,
    type DispatchQueue, type IssueDispatchRow, type QueuedJobState,
} from '../queue/issueDispatch.js';
import {
    endIssueExecution, LIVE_EXECUTION_STATES, readIssueExecution, startIssueExecution, type IssueExecutionRow,
} from '../queue/issueExecutions.js';
import { commentIssueDiskPressureRefusal, type DiskPressureRefusalOctokit, type RefusedIssueJob } from './issueDiskPressureRefusal.js';
import { releaseLinkedRefusedDispatches, releaseRefusedDispatch, type PlanIssueRelease } from './issueDispatchPlan.js';

interface Deps { database?: Knex; now?: () => number }
interface ReportDeps extends Deps { octokit?: DiskPressureRefusalOctokit }

/** What an issue job runs: a dispatch, an execution, a job an execution handed its work to, or neither (jobs from before these records). */
type Subject =
    | { kind: 'dispatch'; dispatchId: string; generation: number | undefined }
    | { kind: 'execution' | 'handoff'; jobId: string; dispatchId: string }
    | { kind: 'untracked' };

interface IssueJob { id?: string; data: unknown }

function subjectOf(job: IssueJob): Subject {
    const data = (job.data ?? {}) as Partial<IssueJobData>;
    if (!data.issueDispatchId) return { kind: 'untracked' };
    if (data.issueExecutionJobId) {
        return { kind: data.issueExecutionJobId === job.id ? 'execution' : 'handoff', jobId: data.issueExecutionJobId, dispatchId: data.issueDispatchId };
    }
    return data.isChildJob ? { kind: 'untracked' } : { kind: 'dispatch', dispatchId: data.issueDispatchId, generation: data.issueDispatchGeneration };
}

/** The job is about to enter its processor, with `started_at` recorded first. False when it must not: its record is over, or another dispatch replaced it. */
export async function admitIssueJob(job: IssueJob, deps: Deps = {}): Promise<boolean> {
    const subject = subjectOf(job);
    const admitted = subject.kind === 'dispatch' ? await startIssueDispatch(subject.dispatchId, subject.generation, deps)
        : subject.kind === 'execution' ? await startIssueExecution(subject.jobId, deps)
        : true;
    if (!admitted) logger.warn({ jobId: job.id, subject }, 'Skipping an issue job whose dispatch is over or was replaced');
    return admitted;
}

/** The dispatch an execution settles: the one that last kept it. */
async function settledDispatch(database: Knex, jobId: string, fallback: string): Promise<string> {
    return (await readIssueExecution(database, jobId))?.dispatch_id ?? fallback;
}

async function release(dispatchId: string, deps: Deps): Promise<PlanIssueRelease> {
    try {
        return await releaseRefusedDispatch(dispatchId, deps);
    } catch (error) {
        logger.warn({ dispatchId, error: (error as Error).message }, 'Could not update the plan issue of a refused issue dispatch');
        return { planIssueReleased: false, queueBlocked: false };
    }
}

/** The processor returned. Best effort: a completion left unrecorded is recovered, and must not fail, and so rerun, the job. */
export async function completeIssueJob(job: IssueJob, deps: Deps = {}): Promise<void> {
    try {
        const { database = db } = deps;
        const subject = subjectOf(job);
        if (subject.kind === 'dispatch') {
            if (await endIssueDispatch(subject.dispatchId, 'dispatched', null, deps)) await release(subject.dispatchId, deps);
        } else if (subject.kind === 'execution') {
            if (await endIssueExecution(subject.jobId, 'completed', null, deps)) await release(await settledDispatch(database, subject.jobId, subject.dispatchId), deps);
        }
    } catch (error) {
        logger.warn({ jobId: job.id, error: (error as Error).message }, 'Could not record a completed issue job');
    }
}

/** Whether an attempt of the run entered its processor. */
async function runStarted(database: Knex, subject: Subject, job: RefusedIssueJob): Promise<boolean> {
    if (subject.kind === 'untracked') return job.data.issueJobAdmitted === true;
    if (subject.kind === 'dispatch') {
        const row = await database<IssueDispatchRow>('issue_dispatch').where({ dispatch_id: subject.dispatchId }).first();
        if (row?.started_at) return true;
    }
    const dispatchId = subject.kind === 'dispatch' ? subject.dispatchId : await settledDispatch(database, subject.jobId, subject.dispatchId);
    return Boolean(await database('issue_dispatch_executions').where({ dispatch_id: dispatchId }).whereNotNull('started_at').first('job_id'));
}

export interface FailedIssueJobOutcome extends PlanIssueRelease {
    /** This call recorded the failure; false when it already was, or the job's dispatch was replaced. */
    recorded: boolean;
    commented: boolean;
}

/** Ends the failed job's record and releases its plan issue. */
async function recordFailure(subject: Subject, state: 'failed' | 'refused', reason: string, deps: Deps): Promise<PlanIssueRelease & { recorded: boolean }> {
    const none = { recorded: false, planIssueReleased: false, queueBlocked: false };
    if (subject.kind === 'untracked') return none;
    if (subject.kind === 'dispatch') {
        return await endIssueDispatch(subject.dispatchId, state, reason, deps) ? { recorded: true, ...await release(subject.dispatchId, deps) } : none;
    }
    // Only the execution's own job, or a refused one it handed its work to, ends it.
    if (subject.kind === 'handoff' && state !== 'refused') return none;
    if (!await endIssueExecution(subject.jobId, state, reason, { ...deps, handedOff: subject.kind === 'handoff' })) return none;
    return { recorded: true, ...await release(await settledDispatch(deps.database ?? db, subject.jobId, subject.dispatchId), deps) };
}

/**
 * An issue job failed for good. A disk-pressure refusal is reported on the
 * issue by whoever recorded it, once; a job from before these records has only
 * the report. Never throws.
 */
export async function settleFailedIssueJob(job: RefusedIssueJob, error: Error, deps: ReportDeps = {}): Promise<FailedIssueJobOutcome> {
    const { database = db, octokit } = deps;
    const outcome: FailedIssueJobOutcome = { recorded: false, commented: false, planIssueReleased: false, queueBlocked: false };
    try {
        const subject = subjectOf(job);
        const refused = isWorktreeDiskPressureError(error);
        Object.assign(outcome, await recordFailure(subject, refused ? 'refused' : 'failed', error.message, { database, now: deps.now }));
        if (refused && (outcome.recorded || subject.kind === 'untracked')) {
            const started = await runStarted(database, subject, job);
            outcome.commented = await commentIssueDiskPressureRefusal(job, { octokit, database, now: deps.now, error, started });
        }
    } catch (settleError) {
        logger.warn({ jobId: job.id, error: (settleError as Error).message }, 'Could not record a failed issue job');
    }
    return outcome;
}

/** A producer or dispatcher may still be between its commit and its add for this long. */
const PENDING_ADD_GRACE_MS = 60_000;

type RecoveryDeps = ReportDeps & { queue: DispatchQueue };

const refusalOf = (state: QueuedJobState): Error | null => {
    if (state.live || !state.failedReason) return null;
    const error = new Error(state.failedReason);
    return isWorktreeDiskPressureError(error) ? error : null;
};

/** The refused job as its record and the queue still describe it, for the report. */
async function refusedJob(queue: DispatchQueue, row: { job_id: string; repository: string; issue_number: number; correlation_id: string | null }): Promise<RefusedIssueJob> {
    const kept = await queue.getJob(row.job_id) as { data?: RefusedIssueJob['data'] } | null | undefined;
    const [repoOwner, repoName] = row.repository.split('/');
    return { id: row.job_id, data: { repoOwner, repoName, number: row.issue_number, correlationId: row.correlation_id ?? undefined, ...kept?.data } };
}

async function report(subject: Subject, row: Parameters<typeof refusedJob>[1], error: Error, deps: RecoveryDeps): Promise<void> {
    const { database = db, octokit, now } = deps;
    const job = await refusedJob(deps.queue, row);
    await commentIssueDiskPressureRefusal(job, { octokit, database, now, error, started: await runStarted(database, subject, job) });
}

async function recoverDispatch(row: IssueDispatchRow, deps: RecoveryDeps): Promise<boolean> {
    if (row.state === 'queued' && row.enqueued_at === null) return addDispatchJob(row, deps);
    const queued = await readQueuedJob(deps.queue, row.job_id);
    if (queued.live) return false;
    const refusal = refusalOf(queued);
    const state = queued.end === 'completed' ? 'dispatched' : queued.end === 'absent' ? 'abandoned' : refusal ? 'refused' : 'failed';
    if (!await endIssueDispatch(row.dispatch_id, state, queued.failedReason ?? null, { ...deps, seen: row })) return false;
    await release(row.dispatch_id, deps);
    if (refusal) await report({ kind: 'dispatch', dispatchId: row.dispatch_id, generation: row.generation }, row, refusal, deps);
    return true;
}

async function recoverExecution(row: IssueExecutionRow, deps: RecoveryDeps): Promise<boolean> {
    const queued = await readQueuedJob(deps.queue, row.job_id);
    if (queued.live) return false;
    const refusal = refusalOf(queued);
    const state = queued.end === 'completed' ? 'completed' : queued.end === 'absent' ? 'abandoned' : refusal ? 'refused' : 'failed';
    if (!await endIssueExecution(row.job_id, state, queued.failedReason ?? null, { ...deps, seen: row })) return false;
    const dispatchId = await settledDispatch(deps.database ?? db, row.job_id, row.dispatch_id);
    await release(dispatchId, deps);
    if (refusal) await report({ kind: 'execution', jobId: row.job_id, dispatchId }, row, refusal, deps);
    return true;
}

/**
 * Adds the jobs of dispatches whose producer stopped before the queue had
 * them, ends the records of jobs the queue no longer runs, and releases plan
 * issues still linked to a refused dispatch that has nothing left to run.
 * Returns how many records it changed.
 */
export async function recoverIssueDispatches(deps: RecoveryDeps): Promise<number> {
    const { database = db, now = Date.now } = deps;
    // Recent changes are still being made by their producer or worker.
    const before = now() - PENDING_ADD_GRACE_MS;
    const dispatches = await database<IssueDispatchRow>('issue_dispatch').whereIn('state', [...LIVE_DISPATCH_STATES]).where('updated_at', '<', before);
    const executions = await database<IssueExecutionRow>('issue_dispatch_executions').whereIn('state', [...LIVE_EXECUTION_STATES])
        .whereNotNull('enqueued_at').where('updated_at', '<', before);
    let changed = 0;
    const each = async <R extends { job_id: string }>(rows: R[], recover: (row: R, recoveryDeps: RecoveryDeps) => Promise<boolean>) => {
        for (const row of rows) {
            try {
                if (await recover(row, deps)) changed += 1;
            } catch (error) {
                logger.warn({ jobId: row.job_id, error: (error as Error).message }, 'Could not recover an issue dispatch');
            }
        }
    };
    await each(executions, recoverExecution);
    await each(dispatches, recoverDispatch);
    // Ends recorded earlier, here or by a worker, whose release did not happen or failed.
    changed += await releaseLinkedRefusedDispatches({ database, now: deps.now });
    return changed;
}

const issueQueue = async (): Promise<DispatchQueue> => await (await import('../queue/taskQueue.js')).getIssueQueue() as DispatchQueue;

/** Runs the recovery now and at an interval; `close` stops it. */
export function startIssueDispatchRecovery(
    { intervalMs = PENDING_ADD_GRACE_MS, queueOf = issueQueue, ...deps }: ReportDeps & { intervalMs?: number; queueOf?: () => Promise<DispatchQueue> } = {},
): { close(): Promise<void> } {
    let running: Promise<unknown> = Promise.resolve();
    let busy = false;
    const run = () => {
        if (busy) return;
        busy = true;
        running = queueOf().then(queue => recoverIssueDispatches({ ...deps, queue }))
            .catch(error => logger.warn({ error: (error as Error).message }, 'Issue dispatch recovery failed'))
            .finally(() => { busy = false; });
    };
    run();
    const timer = setInterval(run, intervalMs);
    timer.unref();
    return { close: async () => { clearInterval(timer); await running; } };
}
