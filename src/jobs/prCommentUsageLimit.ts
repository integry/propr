import { usageLimitProviderLabel, type UsageLimitRetry } from '@propr/core/usage-limits';
import type { Job } from 'bullmq';
import { formatResetTime, issueQueue, TaskStates, type CommentJobData } from '@propr/core';
import type { JobErrorOptions } from './prCommentJobUtils.js';
import { schedulePRCommentUsageLimitRetry } from './prCommentUsageLimitRecovery.js';

const REQUEUE_BUFFER_MS = parseInt(process.env.REQUEUE_BUFFER_MS || String(5 * 60 * 1000), 10);
const REQUEUE_JITTER_MS = parseInt(process.env.REQUEUE_JITTER_MS || String(2 * 60 * 1000), 10);

export async function handlePRCommentUsageLimitError(error: Readonly<UsageLimitRetry>, job: Job<CommentJobData>, options: JobErrorOptions): Promise<void> {
    const { pullRequestNumber, repoOwner, repoName, authorsText, octokit, correlatedLogger } = options;
    const providers = usageLimitProviderLabel(error);
    correlatedLogger.warn({ pullRequestNumber, resetTimestamp: error.resetTimestamp, providers }, 'Agent usage limit hit during PR comment processing. Requeueing job.');

    const resetTimeUTC = error.resetTimestamp ? (error.resetTimestamp * 1000) : (Date.now() + 60 * 60 * 1000);
    const delay = Math.max(error.minimumRetryDelayMs ?? 0, (resetTimeUTC - Date.now()) + REQUEUE_BUFFER_MS + Math.floor(Math.random() * REQUEUE_JITTER_MS));
    const readableRetryTime = formatResetTime(Math.ceil((Date.now() + Math.max(0, delay)) / 1000));

    // Use deterministic jobId to prevent duplicate jobs if requeue is triggered multiple times
    const llmSlug = (job.data.llm || 'default').replace(/[^a-zA-Z0-9-]/g, '-');
    const branchSlug = (job.data.branchName || 'main').replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 30);
    const requeueJobId = `pr-comments-batch-${repoOwner}-${repoName}-${pullRequestNumber}-${llmSlug}-${branchSlug}-ratelimit-retry`;

    if ((await options.stateManager.getTaskState(options.taskId))?.state === TaskStates.CANCELLED) return;
    const retryComments = options.retryComments ?? job.data.comments ?? [];
    // Throws when the handoff cannot durably record the retry's ownership: the
    // retry is then never added, and the failure propagates past the handoff's
    // error settlement so recovery remains the claim's only owner.
    await options.checkpointUsageLimitRetry?.('scheduling');
    const durableRetryJobId = await schedulePRCommentUsageLimitRetry(job, retryComments, requeueJobId, Math.max(0, delay));

    if ((await options.stateManager.getTaskState(options.taskId))?.state === TaskStates.CANCELLED) {
        await (await issueQueue.getJob(durableRetryJobId))?.remove();
        return;
    }
    // The retry job now owns the claimed comments; recovery must not requeue them.
    await options.checkpointUsageLimitRetry?.('scheduled');
    if (octokit) {
        try {
            const details = error.rawErrorMessage && error.pool ? `\n\n${error.rawErrorMessage}` : '';
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner: repoOwner, repo: repoName, issue_number: pullRequestNumber,
                body: `${options.publicationStatus ? options.publicationStatus + '\n\n' : ''}⌛ **Processing Delayed:** Usage limit reached for ${providers} while processing requests from ${authorsText}.\n\nThe job has been automatically rescheduled and will restart ${readableRetryTime}.${details}\n\n---\n*Job ID: ${durableRetryJobId} will run again after delay.*`
            });
        } catch (commentError) {
            correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post usage limit delay comment to PR.');
        }
    }

}
