import { KEEP_FAILED_JOB, type ClaimedExecution, type IssueExecutionClaim, type IssueJobData, type RetryRunChild } from '@propr/core';

/** The execution records of the issue's dispatches (`queue/issueExecutions.ts` in core). */
export interface IssueExecutionStore {
    /** Commits the execution before its job is added; throws once the dispatch is no longer current. */
    claim(claim: IssueExecutionClaim): Promise<ClaimedExecution>;
    enqueued(jobId: string): Promise<void>;
}

interface ChildDeps { executions?: IssueExecutionStore }

/** The dispatch record the parent job belongs to, when its children are recorded on it. */
export function dispatchRecordOf(issueRef: IssueJobData, deps: ChildDeps): { id: string; generation: number } | null {
    if (!deps.executions || !issueRef.issueDispatchId || issueRef.issueDispatchGeneration === undefined) return null;
    return { id: issueRef.issueDispatchId, generation: issueRef.issueDispatchGeneration };
}

const executionTarget = (child: RetryRunChild): string => `${child.data.agentAlias}-${child.data.modelName}-${child.data.baseBranch}`;

/**
 * Records the run's children on its dispatch before any is added. A child of an earlier dispatch that still
 * waits or runs for the same target is kept in place of a new one; a submission's and a retry request's
 * children keep the IDs their own records fence.
 */
export async function claimChildren(issueRef: IssueJobData, children: RetryRunChild[], fenced: boolean, deps: ChildDeps): Promise<Map<RetryRunChild, ClaimedExecution>> {
    const claims = new Map<RetryRunChild, ClaimedExecution>();
    const dispatch = dispatchRecordOf(issueRef, deps);
    if (!dispatch) return claims;
    for (const child of children) {
        const claimed = await deps.executions!.claim({
            dispatchId: dispatch.id, generation: dispatch.generation, target: executionTarget(child), jobId: child.opts.jobId,
            fenced, correlationId: child.data.correlationId,
        });
        child.opts = { ...child.opts, jobId: claimed.jobId };
        child.data = { ...child.data, issueExecutionJobId: claimed.jobId };
        claims.set(child, claimed);
    }
    return claims;
}

/**
 * A child's queue options. A dispatch with a record gives an ordinary run's children IDs of its own, and
 * keeps the failed ones; a submission's children keep theirs until its durable dispatch receipt exists,
 * which late webhook deliveries consult, even after queue cleanup.
 */
export function childOptions(childJobId: string, { fenced, submission, issueRef }: { fenced: boolean; submission: unknown; issueRef: IssueJobData }): RetryRunChild['opts'] {
    if (fenced) return { jobId: `${childJobId}-${issueRef.issueDispatchId}`, removeOnComplete: true, removeOnFail: KEEP_FAILED_JOB };
    return { jobId: childJobId, removeOnComplete: !submission, removeOnFail: !submission };
}

/** Whether the run's children have IDs its dispatch record alone fences; a submission's or retry request's own records fence theirs. */
export const hasOwnChildIds = (issueRef: IssueJobData, deps: ChildDeps, recorded: { submission: unknown; request: unknown; retry: unknown }): boolean =>
    dispatchRecordOf(issueRef, deps) !== null && !recorded.submission && !recorded.request && !recorded.retry;

/** The dispatch was taken over: its dispatcher adds no more children. */
export const isSupersededDispatch = (error: unknown): boolean => (error as Error).name === 'IssueDispatchSupersededError';
