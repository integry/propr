import { isSyntheticPoolFailureMessage, usageLimitProviderLabel } from '@propr/core/usage-limits';
import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import {
    isBookkeepingCancellation,
    safeRemoveLabel,
    safeAddLabel,
    formatRetryTime,
    hoursUntil,
    issueQueue,
    recordLLMMetrics,
    updateWithdrawnIssueLabels
} from '@propr/core';
import type { ClaudeResult, IssueJobData, JobResult, WorkerStateManager, ClaudeCodeResponse, WorktreeInfo } from '@propr/core';
import { sanitizeErrorMessage } from './errorSanitizer.js';
import { completeProviderReplacement, isAgentExecutionFailure, prepareProviderReplacement } from './providerReplacement.js';
import { publishRepeatedNotice } from './repeatedNoticeComment.js';

type Octokit = {
    request: <T = unknown>(endpoint: string, options: Record<string, unknown>) => Promise<T>;
};

export type UsageLimitError = import('@propr/core/usage-limits').UsageLimitRetry;

interface UsageLimitErrorOptions {
    octokit: Octokit;
    correlatedLogger: Logger;
    stateManager: WorkerStateManager;
    taskId: string;
    AI_PROCESSING_TAG?: string;
    AI_WAITING_TAG?: string;
    waitForRateLimit?: (payload: IssueJobData, retryAt: number) => Promise<void>;
}

export interface GenericErrorOptions extends UsageLimitErrorOptions {
    claudeResult: ClaudeCodeResponse | null;
    worktreeInfo: WorktreeInfo | undefined;
    AI_PROCESSING_TAG: string;
    dispatchManaged?: boolean;
    processingLabelPending?: boolean;
}

interface PostErrorCommentOptions {
    octokit: Octokit;
    /** Retry notice or attempt lineage appended to the failure comment. */
    replacementSection?: string;
    errorCategory: string;
    claudeResult: ClaudeCodeResponse | null;
    worktreeInfo: WorktreeInfo | undefined;
    AI_PROCESSING_TAG: string;
    correlatedLogger: Logger;
    dispatchManaged?: boolean;
    processingLabelPending?: boolean;
}

function toClaudeResult(response: ClaudeCodeResponse): ClaudeResult {
    return {
        executionId: response.executionId,
        model: response.model,
        success: response.success,
        executionTime: response.executionTime,
        sessionId: response.sessionId,
        conversationId: response.conversationId,
        finalResult: response.finalResult,
        conversationLog: response.conversationLog as ClaudeResult['conversationLog'],
        error: response.error,
        tokenUsage: response.tokenUsage,
        computeUsage: response.computeUsage,
        ...(response.providerCostUsd !== undefined && { providerCostUsd: response.providerCostUsd })
    };
}

/** A usage-limit retry due sooner than this runs straight away and posts no waiting notice. */
export const IMMEDIATE_RETRY_MS = 2 * 60 * 1000;
/** Rate-limit notices of one issue within this window are one waiting period. */
const RATE_LIMIT_NOTICE_WINDOW_MS = 12 * 60 * 60 * 1000;
/** Cancellation notices of one issue within this window report one stop. */
const CANCELLATION_NOTICE_WINDOW_MS = 10 * 60 * 1000;

export function calculateUsageLimitDelay(error: UsageLimitError): number {
    const resetTimeMs = error.resetTimestamp ? (error.resetTimestamp * 1000) : (Date.now() + 60 * 60 * 1000);
    const jitter = Math.floor(Math.random() * 60 * 1000);
    return Math.max(0, error.minimumRetryDelayMs ?? 0, (resetTimeMs - Date.now()) + jitter);
}

export async function handleSimpleUsageLimitError(
    error: UsageLimitError,
    job: Job<IssueJobData>,
    correlatedLogger: Logger,
    repository: string
): Promise<JobResult> {
    correlatedLogger.warn({ repository, resetTimestamp: error.resetTimestamp, providers: usageLimitProviderLabel(error) }, 'Agent usage limit hit during processing. Requeueing job.');
    const delay = calculateUsageLimitDelay(error);
    await issueQueue.add(job.name, job.data, { delay: Math.max(0, delay) });
    return { status: 'requeued', repository, delay };
}

function formatRateLimitComment(error: UsageLimitError, retryTimestamp: number): string {
    const rawMessage = error.rawErrorMessage || 'Usage limit reached';
    const resetTimeStr = error.resetTimestamp ? formatRetryTime(error.resetTimestamp) : 'Unknown';
    const retryTimeStr = formatRetryTime(retryTimestamp);
    const hoursRemaining = error.resetTimestamp ? hoursUntil(error.resetTimestamp) : 1;
    const hoursText = hoursRemaining < 1
        ? 'less than an hour'
        : `approximately ${Math.ceil(hoursRemaining)} hour${Math.ceil(hoursRemaining) > 1 ? 's' : ''}`;

    return `⌛ **Rate Limit Reached**

**Agent(s):** ${usageLimitProviderLabel(error)}

**Error from agent:**
> ${rawMessage}

**Reset time:** ${resetTimeStr} (in ${hoursText})
**Next retry:** ${retryTimeStr}

---
*The task will automatically resume after the rate limit resets. No action needed.*`;
}

/** A "resets …" clause as `parseResetTimeFromMessage` reads it: optional date, time, optional zone. */
const RESET_CLAUSE_TEXT = /\breset(?:s)?(?:\s+at)?\s+(?:[a-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*\([^)]+\))?/gi;

/**
 * The limit a usage-limit message reports, without when it resets: a later
 * report of the same limit with a new reset time ("1pm", "1:30pm", another
 * day) is a repeat, while a different limit (weekly vs five-hour) is not.
 */
export function rateLimitNoticeFingerprint(message: string): string {
    return message.replace(RESET_CLAUSE_TEXT, 'resets <reset>').replace(/\d+/g, '#');
}

async function postRateLimitNotice(octokit: Octokit, issueRef: IssueJobData, options: {
    error: UsageLimitError; delay: number; retryTimestamp: number; correlatedLogger: Logger;
}): Promise<void> {
    const { error, delay, retryTimestamp, correlatedLogger } = options;
    if (delay < IMMEDIATE_RETRY_MS) {
        // The retry starts right away (the limit already reset, or the next
        // attempt runs on another account): nothing is waiting to report.
        correlatedLogger.info({ issueNumber: issueRef.number, delay }, 'Usage limit retry starts immediately; no rate-limit notice posted');
        return;
    }
    try {
        // Each retry of the task, and each sibling run that hits the same
        // limit, updates one notice with the latest reset time and a count.
        await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
            kind: 'rate-limit', scope: 'issue', body: formatRateLimitComment(error, retryTimestamp),
            fingerprint: rateLimitNoticeFingerprint(error.rawErrorMessage || 'Usage limit reached'),
        }, { log: correlatedLogger, withinMs: RATE_LIMIT_NOTICE_WINDOW_MS });
    } catch (commentError) {
        correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post usage limit delay comment to issue.');
    }
}

async function requireIssueRetry(jobId: string, correlationId: string): Promise<Job<IssueJobData> | null> {
    const retry = await issueQueue.getJob(jobId);
    if (!retry || !('isRetryFromRateLimit' in retry.data) || !retry.data.isRetryFromRateLimit || !('correlationId' in retry.data) || retry.data.correlationId !== correlationId) {
        throw new Error(`Unable to persist issue usage-limit retry ${jobId}`);
    }
    const state = await retry.getState();
    if (state === 'unknown') throw new Error(`Unable to persist issue usage-limit retry ${jobId}`);
    if (['completed', 'failed'].includes(state)) return null;
    return retry as Job<IssueJobData>;
}

async function issueRetryWasStopped(stateManager: WorkerStateManager, taskId: string): Promise<boolean> {
    const state = await stateManager.getTaskState(taskId);
    return state?.state === 'cancelled' && !isBookkeepingCancellation(state);
}

function issueUsageLimitRetryJobId(issueRef: IssueJobData, attempt: string): string {
    return `issue-${issueRef.repoOwner}-${issueRef.repoName}-${issueRef.number}-${issueRef.agentAlias || 'default'}-${issueRef.modelName || 'default'}-${issueRef.baseBranch || 'main'}-ratelimit-retry-${attempt}`;
}

export async function handleUsageLimitError(
    error: UsageLimitError,
    job: Job<IssueJobData>,
    issueRef: IssueJobData,
    options: UsageLimitErrorOptions
): Promise<void> {
    const { octokit, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG, AI_WAITING_TAG } = options;
    const jobId = job.id;

    correlatedLogger.warn({
        jobId,
        issueNumber: issueRef.number,
        resetTimestamp: error.resetTimestamp,
        rawErrorMessage: error.rawErrorMessage, providers: usageLimitProviderLabel(error)
    }, 'Agent usage limit hit during issue processing. Requeueing job with AI-waiting label.');

    const delay = calculateUsageLimitDelay(error);
    const retryTimestamp = Math.floor((Date.now() + delay) / 1000);

    if (octokit && AI_PROCESSING_TAG && AI_WAITING_TAG) {
        try {
            await safeAddLabel(
                { octokit, owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number, logger: correlatedLogger },
                AI_WAITING_TAG
            );
            await safeRemoveLabel(
                { octokit, owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number, logger: correlatedLogger },
                AI_PROCESSING_TAG
            );
            correlatedLogger.info({ issueNumber: issueRef.number, AI_PROCESSING_TAG, AI_WAITING_TAG }, 'Swapped processing label to waiting label');
        } catch (labelError) {
            correlatedLogger.warn({ error: (labelError as Error).message }, 'Failed to update labels for rate limit');
        }
    }

    if (octokit) await postRateLimitNotice(octokit, issueRef, { error, delay, retryTimestamp, correlatedLogger });

    // Keep the task/correlation identity (including goal parent links). Only
    // the queue job identity changes, so each delayed handoff can be verified.
    const attempt = createHash('sha256').update(JSON.stringify({ taskId, sourceJobId: job.id })).digest('hex').slice(0, 16);
    const requeuedJobData: IssueJobData = {
        ...job.data,
        isRetryFromRateLimit: true
    };

    if (options.waitForRateLimit) {
        if (!await issueRetryWasStopped(stateManager, taskId)) await options.waitForRateLimit(requeuedJobData, Math.max(Date.now(), retryTimestamp * 1000));
        return;
    }
    const requeueJobId = issueUsageLimitRetryJobId(issueRef, attempt);

    if (await issueRetryWasStopped(stateManager, taskId)) return;
    const retryJob = await issueQueue.add(job.name, requeuedJobData, {
        jobId: requeueJobId,
        delay: Math.max(0, delay)
    });
    let persistedRetry = await requireIssueRetry(String(retryJob.id ?? requeueJobId), requeuedJobData.correlationId!);
    for (let generation = 0; !persistedRetry && generation <= (job.attemptsMade ?? 0); generation++) {
        // Retain a live handoff across BullMQ attempts; only replace a terminal
        // owner. Preserve the task/correlation identity in the new queue job.
        if (await issueRetryWasStopped(stateManager, taskId)) return;
        const retryAttempt = createHash('sha256').update(JSON.stringify({ attempt, generation })).digest('hex').slice(0, 16);
        const replacementId = `${requeueJobId}-${retryAttempt}`;
        const replacement = await issueQueue.add(job.name, requeuedJobData, { jobId: replacementId, delay: Math.max(0, delay) });
        persistedRetry = await requireIssueRetry(String(replacement.id ?? replacementId), requeuedJobData.correlationId!);
    }
    if (!persistedRetry) throw new Error(`Unable to persist issue usage-limit retry ${requeueJobId}`);
    if (await issueRetryWasStopped(stateManager, taskId)) {
        await persistedRetry.remove();
        return;
    }

    try {
        await stateManager.updateTaskState(taskId, 'processing', {
            reason: 'Rate limit reached - waiting for retry',
            historyMetadata: {
                rateLimitError: true,
                resetTimestamp: error.resetTimestamp,
                retryTimestamp,
                rawErrorMessage: error.rawErrorMessage
            }
        });
    } catch (stateError) {
        correlatedLogger.warn({ error: (stateError as Error).message }, 'Failed to update task state for rate limit wait');
    }
    if (await issueRetryWasStopped(stateManager, taskId)) await persistedRetry.remove();
}

function categorizeError(errorMessage: string | undefined): string {
    if (isSyntheticPoolFailureMessage(errorMessage)) return 'synthetic_pool_exhausted';
    if (errorMessage?.includes('<!DOCTYPE html>') || errorMessage?.includes('Unicorn')) return 'github_server_error';
    if (errorMessage?.includes('authentication')) return 'auth_error';
    if (errorMessage?.includes('network')) return 'network_error';
    if (errorMessage?.includes('git')) return 'git_error';
    if (errorMessage?.includes('GitHub')) return 'github_api_error';
    if (errorMessage?.includes('timeout')) return 'timeout_error';
    return 'unknown_error';
}

export async function postCancellationNotice(
    issueRef: IssueJobData,
    options: GenericErrorOptions,
): Promise<void> {
    if (options.processingLabelPending) return;
    const { octokit, correlatedLogger } = options;
    try {
        // Every handler and sibling run that observes one stop shares one notice.
        await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
            kind: 'cancelled', scope: 'issue',
            body: `🛑 **Execution Cancelled**\n\nThe task processing was stopped by user request.\n\nYou can remove and re-add the trigger label to restart processing.`,
        }, { log: correlatedLogger, withinMs: CANCELLATION_NOTICE_WINDOW_MS });
    } catch (commentError) {
        correlatedLogger.warn({ error: (commentError as Error).message }, 'Failed to post cancellation notice');
    }
}

function completeLegacyProviderReplacement(options: GenericErrorOptions, error: Error, fromAgentExecution: boolean): Promise<void> {
    return options.dispatchManaged ? Promise.resolve() : completeProviderReplacement({
        taskId: options.taskId, error, fromAgentExecution, correlatedLogger: options.correlatedLogger,
    });
}

async function cleanupUserAbort(issueRef: IssueJobData, options: GenericErrorOptions): Promise<void> {
    if (options.processingLabelPending) return;
    const { taskId, AI_PROCESSING_TAG, correlatedLogger } = options;
    try {
        await updateWithdrawnIssueLabels(
            { ...issueRef, kind: 'issue', triggeringLabel: AI_PROCESSING_TAG.replace(/-processing$/, '') },
            [], 'cancelled_by_user', taskId,
        );
    } catch (cleanupError) {
        correlatedLogger.warn({ error: (cleanupError as Error).message }, 'Failed to clean up user-stopped issue');
    }
}

export async function handleGenericError(
    error: Error,
    job: Job<IssueJobData>,
    issueRef: IssueJobData,
    options: GenericErrorOptions
): Promise<void> {
    const { octokit, claudeResult, worktreeInfo, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG } = options;
    const errorCategory = error.name === 'RepositoryRepairRequiredError'
        ? 'repository_repair_required'
        : error.name === 'RepositoryPreparationBusyError'
            ? 'repository_preparation_busy'
            : categorizeError(error.message);
    const isUserCancelled = error.message?.includes('aborted by user');

    const sanitizedMessage = sanitizeErrorMessage(error.message, isSyntheticPoolFailureMessage(error.message) ? 4000 : undefined);
    correlatedLogger.error({
        jobId: job.id,
        issueNumber: issueRef.number,
        repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
        correlationId: issueRef.correlationId,
        taskId,
        errMessage: sanitizedMessage,
        stack: error.stack,
        status: 'system_error',
        resolution: 'failed',
        failureCategory: errorCategory,
        claudeAttempted: !!claudeResult,
        claudeSuccess: claudeResult?.success || false,
        worktreeCreated: !!worktreeInfo,
        timestamp: new Date().toISOString(),
        systemVersion: process.env.npm_package_version || 'unknown'
    }, 'Error processing GitHub issue job - enhanced error metrics logged');

    if (claudeResult) {
        try {
            await recordLLMMetrics(toClaudeResult(claudeResult), { number: issueRef.number, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName }, { jobType: 'issue', correlationId: issueRef.correlationId, taskId, reasoningLevel: claudeResult.reasoningLevel });
            correlatedLogger.info({ correlationId: issueRef.correlationId, issueNumber: issueRef.number }, 'LLM metrics recorded for failed job');
        } catch (metricsError) {
            correlatedLogger.error({ error: (metricsError as Error).message, correlationId: issueRef.correlationId }, 'Failed to record LLM metrics for failed job');
        }
    }

    // Decided before the failure is reported, so the comment and Inbox reflect a pending replacement.
    // Only an error the agent's execution threw can be a provider failure; GitHub and git errors are not.
    const fromAgentExecution = isAgentExecutionFailure(error);
    const replacementSection = isUserCancelled || options.dispatchManaged ? '' : await prepareProviderReplacement({ taskId, error, fromAgentExecution, correlatedLogger });
    if (octokit && !isUserCancelled) {
        await postErrorComment(issueRef, error, { octokit, errorCategory, claudeResult, worktreeInfo, AI_PROCESSING_TAG, correlatedLogger, replacementSection, dispatchManaged: options.dispatchManaged, processingLabelPending: options.processingLabelPending });
    } else if (octokit && isUserCancelled) {
        await postCancellationNotice(issueRef, options);
        await cleanupUserAbort(issueRef, options);
    }

    try {
        const currentState = await stateManager.getTaskState(taskId);
        const TERMINAL_STATES = ['completed', 'failed', 'cancelled'];
        if (currentState && TERMINAL_STATES.includes(currentState.state)) {
            correlatedLogger.info({ taskId, currentState: currentState.state }, 'Task already in terminal state, skipping error handler state update');
            return;
        }

        if (isUserCancelled) {
            await stateManager.markTaskCancelled(taskId, 'user', { historyMetadata: { originalError: error.message } });
            correlatedLogger.info({ taskId }, 'Task marked as cancelled due to user abort');
        } else {
            await stateManager.markTaskFailed(taskId, error, { errorCategory });
            await completeLegacyProviderReplacement(options, error, fromAgentExecution);
        }
    } catch (stateError) {
        correlatedLogger.warn({ error: (stateError as Error).message }, 'Failed to update task state');
    }
}

async function postErrorComment(issueRef: IssueJobData, error: Error, options: PostErrorCommentOptions): Promise<void> {
    const { octokit, errorCategory, claudeResult, worktreeInfo, AI_PROCESSING_TAG, correlatedLogger, replacementSection = '', dispatchManaged = false } = options;
    try {
        const categoryHints: Record<string, string> = {
            github_server_error: 'GitHub API returned a server error (5xx). This is a temporary issue on GitHub\'s side. The system will automatically retry.\n\n',
            git_error: 'This appears to be a Git-related issue. The system may have encountered a corrupted repository or git operation failure. The issue will be automatically retried, and any corrupted repositories will be cleaned up.\n\n',
            auth_error: 'This is an authentication issue. Please ensure the GitHub token has proper permissions.\n\n',
            network_error: 'This is a network connectivity issue. The system will automatically retry.\n\n'
        };
        const sanitizedMessage = sanitizeErrorMessage(error.message, isSyntheticPoolFailureMessage(error.message) ? 4000 : undefined);
        const sanitizedStack = error.stack ? sanitizeErrorMessage(error.stack) : sanitizedMessage;
        const retryNotice = error.name === 'RepositoryRepairRequiredError'
            ? 'Automatic retries stopped. Repair the repository cache, then request processing again.'
            : dispatchManaged ? 'A new attempt will not start until this execution is confirmed stopped.'
                : errorCategory === 'synthetic_pool_exhausted' ? 'Check the individual member failures before requesting another attempt.'
                    : 'The system will automatically retry this task. If the issue persists, please contact support.';
        const errorMessage = `❌ **Failed to process this issue**\n\n**Error Category:** ${errorCategory.replaceAll('_', ' ')}\n**Error Message:** ${sanitizedMessage}\n\n${dispatchManaged ? '' : categoryHints[errorCategory] || ''}**Processing Stage:** ${errorCategory === 'synthetic_pool_exhausted' ? 'Agent routing or execution' : claudeResult ? 'Post-processing (after AI analysis)' : 'Pre-processing (before AI analysis)'}\n${worktreeInfo ? `**Branch:** ${worktreeInfo.branchName}\n` : ''}\n<details><summary>Technical Details</summary>\n\n\`\`\`\n${sanitizedStack}\n\`\`\`\n</details>${replacementSection}\n\n---\n*${retryNotice}*`;
        if (error.name === 'RepositoryRepairRequiredError') {
            await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
                kind: 'repository-repair-required', scope: 'issue', fingerprint: 'repository-repair-required', body: errorMessage,
            }, { log: correlatedLogger });
        } else {
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number, body: errorMessage });
        }
        if (!options.processingLabelPending) await safeRemoveLabel({ octokit, owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number, logger: correlatedLogger }, AI_PROCESSING_TAG);
    } catch (commentError) {
        correlatedLogger.error({ error: (commentError as Error).message, issueNumber: issueRef.number }, 'Failed to post error comment to GitHub issue');
    }
}
