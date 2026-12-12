import { UnrecoverableError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import { UnknownAgentAliasError, type getAuthenticatedOctokit, type IssueJobData, type IssueRetryRequest, type JobResult, type RetryRunChild } from '@propr/core';
import type { DispatcherDeps, Submission } from './issueJobDispatcher.js';
import { publishRepeatedNotice } from './repeatedNoticeComment.js';

export async function handleDispatchFailure(
    error: unknown,
    context: { job: Job<IssueJobData>; issueRef: IssueJobData; submission: Submission; octokit?: Awaited<ReturnType<typeof getAuthenticatedOctokit>>; log: Logger },
    deps: DispatcherDeps,
): Promise<never> {
    const { job, issueRef, submission, octokit, log } = context;
    const { id: jobId } = job;
    if (error instanceof UnknownAgentAliasError && octokit) {
        log.error({ jobId, issue: issueRef.number, agentAlias: error.alias }, error.message);
        await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
            kind: 'agent-configuration', scope: 'dispatch', fingerprint: error.alias, body: error.message,
        }, { log });
        if (submission && !deps.persistMatrix) await deps.recordDispatchFailure(submission.id, error.message);
        throw new UnrecoverableError(error.message);
    }
    if (submission && !deps.persistMatrix && (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1)) await deps.recordDispatchFailure(submission.id, (error as Error).message);
    log.error({
        jobId,
        issue: issueRef.number,
        errMessage: (error as Error).message,
        stack: (error as Error).stack
    }, 'Error in matrix dispatcher, job will fail and not dispatch children');
    throw error;
}

export async function commitMatrix(
    { issueRef, request, submission, receiptEventId, children }: {
        issueRef: IssueJobData; request: IssueRetryRequest | null; submission: Submission;
        receiptEventId: string | undefined; children: RetryRunChild[];
    },
    deps: DispatcherDeps,
    publishLegacy: () => Promise<boolean>,
): Promise<JobResult | undefined> {
    if (deps.persistMatrix) {
        await deps.registerRequest?.(issueRef);
        await deps.persistMatrix(children, { request, submission, triggerEventId: receiptEventId, observedEventId: submission?.retry_event_id ?? null });
        return { status: 'dispatched', jobsEnqueued: children.length, issueNumber: issueRef.number };
    }
    if (await publishLegacy()) return undefined;
    return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
}
