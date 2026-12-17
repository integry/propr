import { UnrecoverableError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import { ReviewModelResolutionError, UnknownAgentAliasError, type getAuthenticatedOctokit, type IssueJobData, type IssueRetryRequest, type JobResult, type RetryRunChild } from '@propr/core';
import { durableIssueChildKey } from './issueDispatchIdentity.js';
import type { DispatcherDeps, Submission } from './issueJobDispatcher.js';
import { publishRepeatedNotice } from './repeatedNoticeComment.js';

// Only ordinary selected polls are consumed. Deferred deliveries, retries
// and submissions must still reconcile their own receipts. A dispatch attempt
// may fail before the first GitHub read, let alone publishing a marker.
export async function isDuplicatePoll(issue: IssueJobData, submission: Submission, request: IssueRetryRequest | null, deps: DispatcherDeps): Promise<boolean> {
    if (!issue.legacyPollEventId || deps.persistMatrix || submission || request || issue.pluginCommand) return false;
    if (deps.claimPoll) return !await deps.claimPoll(issue);
    const { redisClient } = await import('./issueJob/config.js');
    const { claimLegacyPoll } = await import('@propr/core');
    return !await claimLegacyPoll(redisClient, issue);
}

/**
 * A label delivery can wait in a separate instance's queue while the first
 * worker starts. Check the dispatcher's fresh GET, not the intake snapshot.
 * After the first snapshot we may be resuming a partial publication behind
 * our own children. Explicit commands and retries have separate receipts.
 */
export function firstDeliveryMarkers(
    issue: IssueJobData, { submission, retryRequest }: { submission: Submission; retryRequest: IssueRetryRequest | null },
): string[] | undefined {
    if (issue.dispatchIssueLabels || submission || retryRequest || issue.pluginCommand) return;
    return issue.durableTriggerEventId
        ? issue.durableTriggerExclusions?.filter(label => label.endsWith('-processing'))
        : issue.legacyProcessingMarkers;
}

export function skipClaimedDelivery(
    issue: IssueJobData, labels: Array<{ name: string } | string>, markers: string[] | undefined, log: Logger,
): JobResult | undefined {
    if (!markers?.length) return;
    const configured = new Set(markers.map(marker => marker.toLowerCase()));
    const marker = labels.map(label => typeof label === 'string' ? label : label.name).find(name => configured.has(name.toLowerCase()));
    if (!marker) return;
    log.info({ repository: `${issue.repoOwner}/${issue.repoName}`, issue: issue.number, marker },
        'Issue already processing before first dispatch; leaving the existing claim untouched');
    return { status: 'skipped', reason: 'issue_already_processing', issueNumber: issue.number };
}

export async function handleDispatchFailure(
    error: unknown,
    context: { job: Job<IssueJobData>; issueRef: IssueJobData; submission: Submission; octokit?: Awaited<ReturnType<typeof getAuthenticatedOctokit>>; log: Logger },
    deps: DispatcherDeps,
): Promise<never> {
    const { job, issueRef, submission, octokit, log } = context;
    const { id: jobId } = job;
    if ((error instanceof UnknownAgentAliasError || error instanceof ReviewModelResolutionError) && octokit) {
        // Explicit model labels must fail closed. Changing agent configuration
        // or the label, not retrying this same delivery, is what can unblock it.
        const unknownAgent = error instanceof UnknownAgentAliasError;
        const body = unknownAgent
            ? error.message
            : 'ProPR did not start work because a model label does not identify a unique enabled agent with that model selected. Check the model label and your agent settings, then reapply the issue’s trigger label to retry.';
        log.error({
            jobId, issue: issueRef.number,
            ...(unknownAgent ? { agentAlias: error.alias } : { modelLabels: error.unresolvedTokens }),
        }, body);
        // Notice delivery must not turn a terminal dispatch rejection into a retry.
        try {
            await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
                kind: 'agent-configuration', scope: 'dispatch',
                fingerprint: unknownAgent ? error.alias : JSON.stringify(error.unresolvedTokens), body,
            }, { log });
        } catch (noticeError) {
            log.warn({ jobId, issue: issueRef.number, err: noticeError }, 'Could not publish terminal dispatch notice');
        }
        if (submission && !deps.persistMatrix) await deps.recordDispatchFailure(submission.id, body);
        throw new UnrecoverableError(body);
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
    { issueRef, request, submission, receiptEventId, children, markers }: {
        issueRef: IssueJobData; request: IssueRetryRequest | null; submission: Submission;
        receiptEventId: string | undefined; children: RetryRunChild[]; markers?: string[];
    },
    deps: DispatcherDeps,
    publishLegacy: () => Promise<boolean>,
): Promise<JobResult | undefined> {
    // Match the publisher's deduplication identity. Separate durable routes
    // can share a hyphen-joined legacy job ID, while aliases can be duplicates.
    const hasSibling = new Set(children.map(child =>
        deps.persistMatrix ? durableIssueChildKey(child.data) : child.opts.jobId,
    )).size > 1;
    for (const child of children) {
        child.data.hasDispatchSibling = hasSibling;
        // A sibling may legitimately publish the marker before this child starts.
        if (!hasSibling && markers?.length) child.data.initialProcessingMarkers = markers;
    }
    if (deps.persistMatrix) {
        await deps.registerRequest?.(issueRef);
        await deps.persistMatrix(children, { request, submission, triggerEventId: receiptEventId, observedEventId: submission?.retry_event_id ?? null });
        return { status: 'dispatched', jobsEnqueued: children.length, issueNumber: issueRef.number };
    }
    if (await publishLegacy()) return undefined;
    return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
}
