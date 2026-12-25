import type { PullRequestReference } from './prContinuation.js';
import { loadOriginalContributionDiscussion } from './prContributionDiscussion.js';
import { hasQueuedPRCommentPickup } from './prCommentQueuedPickup.js';
import type { Logger } from 'pino';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import {
    generateCorrelationId, handleError, getAuthenticatedOctokit, cleanupWorktree,
    formatResetTime, recordLLMMetrics, issueQueue, TaskStates, getDefaultModel, getModelName,
    resolveModelAlias, getPendingPrCommentsKey,
    buildVisualPreviewPrompt, describeAgentTermination, resolveAgentTerminationReason,
    sanitizeAgentReport, getPushFailure, formatPushFailureMarkdown,
    type WorktreeInfo, type ClaudeCodeResponse, type ClaudeResult,
    type CommentJobData, type UnprocessedComment, type WorkerStateManager, type VisualPreviewSettings,
} from '@propr/core';
import { sanitizeErrorMessage } from './errorSanitizer.js';
import { buildFollowupFailureCommentBody } from './prCommentFailureComment.js';
import { getFixEnvironmentRepairInstructions } from './environmentRepairPrompt.js';
import { extractModelLabelToken } from './prModelLabelUtils.js';
import { buildWorkEvidenceMarker, filterRealComments } from '../shared/workEvidenceMarker.js';
import { formatGitHubActor, REPOSITORY_RELATIVE_SUMMARY_PATHS, type ReasoningLevel } from '@propr/shared';
import { releasePRProcessingLock } from './prProcessingLock.js';
import { DISPOSABLE_CHECKOUT_CLEANUP } from './prGitOperations.js';
import { releaseFollowupCiSuspensionsForTask } from './followupCiSuspension.js';
import type { CiSuspensionOctokit } from './followupCiSuspensionRuns.js';
import { schedulePRCommentUsageLimitRetry } from './prCommentUsageLimitRecovery.js';
import { automaticCiCooldownSchedulingEnabled, settleAutomaticCiRetryActivation, usageLimitRetryBaseJobId, verifyOriginalAutomaticCiHead, withdrawStoppedAutomaticCiRetry, type OfferAutomaticCiRegistration } from './prCommentAutomaticCiRetry.js';
import { automaticRetryFailureMetadata } from './prCommentAutomaticRetry.js';
import { normalFailureHandoffMarkers } from './followupHandoffMarker.js';
import type { JobErrorOptions } from './prCommentJobErrorTypes.js';
import { buildAgentCommitMessage } from './agentCommitMessage.js';
import { recordOwnedTerminalFailure } from './prCommentTerminalFailure.js';

export type { JobErrorOptions } from './prCommentJobErrorTypes.js';

export async function fetchOriginalContributionDiscussion(
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
    ref: PullRequestReference,
    correlationId: string,
): Promise<string> {
    return loadOriginalContributionDiscussion(octokit, { ...ref, correlationId });
}

export function toClaudeResult(response: ClaudeCodeResponse): ClaudeResult {
    return {
        executionId: response.executionId, model: response.model,
        success: response.success,
        executionTime: response.executionTime,
        sessionId: response.sessionId,
        conversationId: response.conversationId,
        finalResult: response.finalResult,
        conversationLog: response.conversationLog as ClaudeResult['conversationLog'],
        error: response.error,
        terminationReason: response.terminationReason,
        tokenUsage: response.tokenUsage,
        usageMetrics: response.usageMetrics ?? undefined,
        computeUsage: response.computeUsage,
        ...(response.providerCostUsd !== undefined && { providerCostUsd: response.providerCostUsd })
    };
}

const REQUEUE_BUFFER_MS = parseInt(process.env.REQUEUE_BUFFER_MS || String(5 * 60 * 1000), 10);
const REQUEUE_JITTER_MS = parseInt(process.env.REQUEUE_JITTER_MS || String(2 * 60 * 1000), 10);
const MODEL_LABEL_PATTERN = process.env.MODEL_LABEL_PATTERN || '^llm-(.+)$';

interface PRComment {
    id: number;
    body: string;
    body_html?: string;  // HTML with signed image URLs
    user: { login: string; type?: string };
    created_at: string;
    pull_request_review_id?: number;
}

export interface CombinedCommentResult {
    combinedCommentBody: string;
    combinedBodyHtml?: string;  // Combined HTML with signed image URLs
    commentAuthors: string[];
}

export function buildCombinedComment(unprocessedComments: UnprocessedComment[]): CombinedCommentResult {
    let combinedCommentBody: string;
    let combinedBodyHtml: string | undefined;
    let commentAuthors: string[] = [];

    if (unprocessedComments.length === 1) {
        combinedCommentBody = unprocessedComments[0].body;
        combinedBodyHtml = unprocessedComments[0].body_html;
        commentAuthors = [unprocessedComments[0].author];
    } else {
        combinedCommentBody = unprocessedComments.map((comment, index) => `**Comment ${index + 1}** (by ${formatGitHubActor(comment.author)}):\n${comment.body}`).join('\n\n---\n\n');
        // Combine HTML content too (for signed image URLs)
        const htmlParts = unprocessedComments.filter(c => c.body_html).map(c => c.body_html);
        combinedBodyHtml = htmlParts.length > 0 ? htmlParts.join('\n') : undefined;
        commentAuthors = [...new Set(unprocessedComments.map(c => c.author))];
    }
    return { combinedCommentBody, combinedBodyHtml, commentAuthors };
}

export function extractModelFromLabels(labels: Array<{ name: string }>, currentLlm: string | null | undefined, pullRequestNumber: number, correlatedLogger: Logger): string | null {
    const modelLabel = extractModelLabelToken(labels, MODEL_LABEL_PATTERN);
    if (modelLabel) {
        const resolvedModel = resolveModelAlias(modelLabel);
        correlatedLogger.info({ pullRequestNumber, modelLabel, resolvedModel }, 'Using model from PR label');
        return modelLabel;
    }
    return currentLlm || null;
}

async function paginateComments(octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>, url: string, params: Record<string, unknown>): Promise<PRComment[]> {
    const results: PRComment[] = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
        const resp = await octokit.request(url, { ...params, per_page: 100, page, mediaType: { format: 'full' } });
        results.push(...(resp.data as PRComment[]));
        const linkHeader = (resp.headers as Record<string, string | undefined>).link;
        hasMore = Boolean(linkHeader && linkHeader.includes('rel="next"'));
        page++;
    }
    return results;
}

export async function fetchAllComments(octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>, repoOwner: string, repoName: string, pullRequestNumber: number): Promise<PRComment[]> {
    const issueComments = await paginateComments(octokit, 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner: repoOwner, repo: repoName, issue_number: pullRequestNumber });
    const reviewComments = await paginateComments(octokit, 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', { owner: repoOwner, repo: repoName, pull_number: pullRequestNumber, sort: 'created', direction: 'desc' });
    return [...issueComments, ...reviewComments];
}

export interface CommitMessageOptions {
    changesSummary: string; unprocessedComments: UnprocessedComment[]; pullRequestNumber: number;
    claudeResult: ClaudeCodeResponse; llm: string | null | undefined; authorsText: string;
    /** PR title, the subject when no generated subject is usable; changed paths, for the conventional-commit type. */
    title?: string | null; paths?: readonly string[];
}

/**
 * The follow-up commit: a short imperative subject (generated, else the PR
 * title, never the summary), the run summary and references in the body, and
 * the `ProPR-Agent` trailer.
 */
export function buildCommitMessage(options: CommitMessageOptions): string {
    const { changesSummary, unprocessedComments, pullRequestNumber, claudeResult, llm, authorsText } = options;
    const publishableSummary = sanitizeAgentReport(changesSummary);
    const commentReferences = unprocessedComments.map(c => `Comment by: ${c.author.startsWith('plugin:') ? c.author : '@' + c.author} (ID: ${c.id})`).join('\n');
    const terminationReason = resolveAgentTerminationReason(claudeResult);
    const partialExecutionNote = terminationReason ? `\n\nPartial execution: ${describeAgentTermination(terminationReason)}` : '';
    const modelId = claudeResult.model || llm || getDefaultModel();
    const references = `PR: #${pullRequestNumber}\n${commentReferences}\nModel: ${modelId ? getModelName(modelId) : 'unconfigured'}${partialExecutionNote}`;
    const body = `${publishableSummary || `Implemented changes requested by ${authorsText}`}\n\n${references}`;
    // No published summary means nothing to describe: the subject is the PR title.
    return buildAgentCommitMessage({ generatedSubject: publishableSummary ? claudeResult.commitSubject : null, title: options.title,
        fallbackSubject: `apply follow-up changes from PR #${pullRequestNumber}`, paths: options.paths, body, agentAlias: claudeResult.agentAlias, model: modelId });
}

export interface PromptOptions {
    pullRequestNumber: number; combinedCommentBody: string; commentHistory: string;
    originalTaskSpec: string; worktreeInfo: WorktreeInfo;
    repoOwner: string; repoName: string; commentCount: number;
    commandMode?: string;
    /** Formatted section of AI review comments gathered for /fix */
    reviewCommentsSection?: string;
    instructionFix?: boolean; instructionReport?: string;
    /**
     * `scopeDecisionsSection`: bound `/scope` decisions the fix must respect, with the newer authorized requests that can supersede them
     * (see `formatScopeDecisionsForFix`). `scopeExclusionsSection`: issue and plan exclusions to respect (`formatScopeExclusionsForFix`),
     * rendered before the scope decisions, which override them.
     */
    scopeDecisionsSection?: string; visualPreviewSettings?: VisualPreviewSettings; scopeExclusionsSection?: string;
}

export function buildPrompt(options: PromptOptions): string {
    const { pullRequestNumber, combinedCommentBody, commentHistory, originalTaskSpec, repoOwner, repoName, commentCount, commandMode, reviewCommentsSection, scopeDecisionsSection, scopeExclusionsSection, visualPreviewSettings } = options;
    const environmentRepairInstructions = getFixEnvironmentRepairInstructions(commandMode);
    const visualPreviewInstructions = visualPreviewSettings ? buildVisualPreviewPrompt(visualPreviewSettings) : '';
    return `You are working on pull request #${pullRequestNumber} to apply follow-up changes.

**New Request${commentCount > 1 ? 's' : ''}:**
${combinedCommentBody.replace(/^/gm, '> ')}
${reviewCommentsSection ? `\n${reviewCommentsSection}\n` : ''}${scopeExclusionsSection ? `\n${scopeExclusionsSection}` : ''}${scopeDecisionsSection ? `\n${scopeDecisionsSection}` : ''}
${commentHistory}${originalTaskSpec ? `**Immutable Original PR Objective:**\n${originalTaskSpec}\n` : ''}

**CRITICAL INSTRUCTIONS:**
- Work in /home/node/workspace, the writable repository mount inside your container. Use this directory for all file edits and verification commands.
- Analyze the existing code on this branch and the comment history provided above.
${commandMode === 'fix' && options.instructionFix
        ? '- Implement ONLY the explicit maintainer items in **New Request(s)** plus the selected F# blockers. The selection limit above applies to review records; it does not exclude the maintainer items. Never infer work from unlisted records, prior reviews, or suggestions. Follow the decline policy for selected F# records.'
        : reviewCommentsSection
        ? '- Implement ONLY the records in **Selected Review Finding Records**. The **New Request(s)** text may constrain how selected records are corrected, but it does not authorize independent work.\n- For /fix, the listed records are the complete implementation scope. An S# suggestion record is listed only because it was explicitly requested; implement it without letting it widen, substitute for, or relax the correction required by any F# record.\n- A selected F# record may be declined only as described under **Declining a selected finding**; never skip one silently.\n- If no record is listed, do not modify files.\n- Do not infer work from prior review prose, scores, or unlisted record IDs.'
        : '- Implement ONLY the changes requested in the **New Request(s)** section.'}
${options.instructionReport || ''}- Treat the original PR objective as immutable context, not as permission to expand the requested work.${scopeDecisionsSection ? '\n- Respect every **Recorded Scope Decision** still in effect. A newer conflicting authorized request supersedes an older decision: a newer scope decision, a newer follow-up request listed with the decisions, or the prose of this run\'s **New Request(s)**. Where an effective decision changes, narrows or settles an original requirement or a review record, it takes precedence; neither a decision nor a request that supersedes one widens the implementation scope defined above.' : ''}
- DO NOT commit your changes - the system will handle the commit for you
- Do not inspect or repair .git permissions. In your final response, do not mention that changes are uncommitted or that you did not create a commit; ProPR creates and reports the commit after you finish.
- ${REPOSITORY_RELATIVE_SUMMARY_PATHS}
- DO NOT create a new pull request
- The repository is ${repoOwner}/${repoName}
${environmentRepairInstructions}
${visualPreviewInstructions}

**Context:**
- This is a follow-up to an existing pull request #${pullRequestNumber}.
- Make sure your changes are compatible with the existing modifications on this branch.`;
}

export function buildStartingWorkCommentBody(authorsText: string, unprocessedComments: UnprocessedComment[], taskUrl: string): string {
    const realComments = filterRealComments(unprocessedComments);
    const plural = unprocessedComments.length > 1 ? 's' : '';
    const commentIdsSuffix = realComments.length > 0
        ? `\n\n---\n_Processing comment ID${realComments.length > 1 ? 's' : ''}: ${realComments.map(c => String(c.id) + '✓').join(', ')}_`
        : '';
    const evidenceMarker = buildWorkEvidenceMarker('started', realComments.map(comment => comment.id));
    return `🔄 **Starting work on follow-up changes** requested by ${authorsText}\n\nI'll analyze the ${unprocessedComments.length} request${plural} and implement the necessary changes.\n\n[View Task Progress](${taskUrl})${commentIdsSuffix}${evidenceMarker ? `\n${evidenceMarker}` : ''}`;
}

export class UsageLimitError extends Error {
    resetTimestamp?: number;
    constructor(message: string, resetTimestamp?: number) {
        super(message);
        this.name = 'UsageLimitError';
        this.resetTimestamp = resetTimestamp;
    }
}

interface CancellationCommentParams {
    publicationStatus?: string;
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    repoOwner: string;
    repoName: string;
    commentId: number;
    correlatedLogger: Logger;
}

async function postCancellationComment(params: CancellationCommentParams): Promise<void> {
    const { octokit, repoOwner, repoName, commentId, correlatedLogger } = params;
    try {
        await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
            owner: repoOwner, repo: repoName, comment_id: commentId,
            body: `${params.publicationStatus ? params.publicationStatus + '\n\n' : ''}🛑 **Execution Cancelled**\n\nThe task processing was stopped by user request.\n\nYou can post a new comment to restart processing.`,
        });
    } catch (commentError) {
        correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post cancellation comment');
    }
}

async function handleUsageLimitError(error: UsageLimitError, job: Job<CommentJobData>, options: JobErrorOptions): Promise<void> {
    const { pullRequestNumber, repoOwner, repoName, authorsText, octokit, correlatedLogger } = options;
    correlatedLogger.warn({ pullRequestNumber, resetTimestamp: error.resetTimestamp }, 'Claude usage limit hit during PR comment processing. Requeueing job.');

    const resetTimeUTC = error.resetTimestamp ? (error.resetTimestamp * 1000) : (Date.now() + 60 * 60 * 1000);
    const delay = (resetTimeUTC - Date.now()) + REQUEUE_BUFFER_MS + Math.floor(Math.random() * REQUEUE_JITTER_MS);
    const readableResetTime = formatResetTime(error.resetTimestamp);

    // Use deterministic jobId to prevent duplicate jobs if requeue is triggered multiple times
    const requeueJobId = usageLimitRetryBaseJobId(job.data, options);

    if ((await options.stateManager.getTaskState(options.taskId))?.state === TaskStates.CANCELLED) return;
    const retryComments = options.retryComments ?? job.data.comments ?? [];
    // Throws when the handoff cannot durably record the retry's ownership: the
    // retry is then never added, and the failure propagates past the handoff's
    // error settlement so recovery remains the claim's only owner.
    await options.checkpointUsageLimitRetry?.('scheduling');
    let register: Parameters<OfferAutomaticCiRegistration>[0] | undefined;
    const delayMs = Math.max(0, delay), timing = automaticCiCooldownSchedulingEnabled() && options.checkpointUsageLimitRetry && octokit ? { delay: delayMs, effectiveModel: options.effectiveModel, proveHead: () => verifyOriginalAutomaticCiHead(retryComments, octokit),
        offerRegistration: (activate: Parameters<OfferAutomaticCiRegistration>[0]) => { register = activate; } } : delayMs;
    const durableRetryJobId = await schedulePRCommentUsageLimitRetry(job, retryComments, requeueJobId, timing);
    if (!await settleAutomaticCiRetryActivation({ isStopped: async () => (await options.stateManager.getTaskState(options.taskId))?.state === TaskStates.CANCELLED,
        remove: async () => { if (register) await withdrawStoppedAutomaticCiRetry(job, durableRetryJobId, options.stateManager); else await (await issueQueue.getJob(durableRetryJobId))?.remove(); },
        confirmHandoff: options.checkpointUsageLimitRetry && (() => options.checkpointUsageLimitRetry!('scheduled')), register,
    })) return;
    if (octokit) {
        try {
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner: repoOwner, repo: repoName, issue_number: pullRequestNumber,
                body: `${options.publicationStatus ? options.publicationStatus + '\n\n' : ''}⌛ **Processing Delayed:** Claude's usage limit was reached while processing requests from ${authorsText}.\n\nThe job has been automatically rescheduled and will restart ${readableResetTime}.\n\n---\n*Job ID: ${durableRetryJobId} will run again after delay.*`
            });
        } catch (commentError) {
            correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post usage limit delay comment to PR.');
        }
    }

}

function ultrafixTerminalMetadata(job: Job<CommentJobData>, outcome: 'stopped' | 'failed'): Record<string, unknown> | undefined {
    if (!job.data.ultrafixMeta) return undefined;
    return {
        ultrafixOutcome: outcome, ...(job.data.ultrafixMeta.pins && { ultrafixPins: job.data.ultrafixMeta.pins, ultrafixCycle: true }),
        ultrafixGoal: job.data.ultrafixMeta.goal,
        ultrafixMaxCycles: job.data.ultrafixMeta.maxCycles,
    };
}

async function postCancellationForStartedJob(options: JobErrorOptions): Promise<void> {
    const { repoOwner, repoName, octokit, startingWorkComment, correlatedLogger } = options;
    if (octokit && startingWorkComment) await postCancellationComment({ octokit, repoOwner, repoName, commentId: startingWorkComment.data.id, correlatedLogger, publicationStatus: options.publicationStatus });
}

async function handleUserCancellation(job: Job<CommentJobData>, options: JobErrorOptions, errorMessage: string): Promise<void> {
    const { correlatedLogger, stateManager, taskId } = options;
    await stateManager.updateTaskState(taskId, TaskStates.CANCELLED, { reason: 'Task cancelled by user', error: { message: errorMessage },
        historyMetadata: ultrafixTerminalMetadata(job, 'stopped') });
    correlatedLogger.info({ taskId }, 'Task marked as cancelled due to user abort');
    await postCancellationForStartedJob(options);
}

async function handleGenericError(error: Error, job: Job<CommentJobData>, options: JobErrorOptions): Promise<void> {
    const { pullRequestNumber, repoOwner, repoName, authorsText, unprocessedComments, octokit, startingWorkComment, claudeResult, correlationId, correlatedLogger, stateManager, taskId } = options;
    handleError(error, 'Failed to process PR comment job', { correlationId });
    const pushFailure = getPushFailure(error);
    // The push failure summary leads with the classification, unblock URL and recovery,
    // so it must not be cut at the generic 500-character limit.
    const sanitizedMessage = sanitizeErrorMessage(error.message, pushFailure ? 4000 : undefined);
    const metadata = { reason: pushFailure ? `PR comment processing failed: ${sanitizedMessage}` : 'PR comment processing failed', error: { message: sanitizedMessage, ...(pushFailure ? { category: 'git_operation' } : {}) },
        // Names this BullMQ attempt, so only the queue's own retry of it can resume the task.
        // A proven terminal disposition intentionally does not grant that authority.
        historyMetadata: { ...ultrafixTerminalMetadata(job, 'failed'), ...(pushFailure ? { pushFailure } : {}), ...(!options.terminalFailure && automaticRetryFailureMetadata(job, taskId)) } };
    const updated = options.terminalFailure ? await recordOwnedTerminalFailure(options, metadata)
        : { state: await stateManager.updateTaskState(taskId, TaskStates.FAILED, metadata), recorded: true };
    if (options.terminalFailure) await options.terminalFailure.assertOwnership();
    if (options.terminalFailure && !updated.recorded) {
        // A Stop or another terminal result may win while the diagnostic is
        // being prepared. Never replace a failure we did not record ourselves.
        if (updated.state.state === TaskStates.CANCELLED) await postCancellationForStartedJob(options);
        return;
    }
    if (claudeResult) {
        try {
            await recordLLMMetrics(toClaudeResult(claudeResult), { number: pullRequestNumber, repoOwner, repoName }, { jobType: 'pr_comment', correlationId, taskId, reasoningLevel: claudeResult.reasoningLevel });
        } catch (metricsError) {
            correlatedLogger.error({ error: (metricsError as Error).message, correlationId }, 'Failed to record LLM metrics for failed PR comment job');
        }
    }
    if (octokit && startingWorkComment) {
        // Never swallow loss of ownership as an ordinary GitHub delivery error.
        if (options.terminalFailure) await options.terminalFailure.assertOwnership();
        try {
            await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
                owner: repoOwner, repo: repoName, comment_id: startingWorkComment.data.id,
                body: buildFollowupFailureCommentBody({ prefixes: [options.followupHandoff && normalFailureHandoffMarkers(options.followupHandoff), options.publicationStatus], authorsText,
                    errorMessage: sanitizedMessage, pushFailureMarkdown: pushFailure ? formatPushFailureMarkdown(pushFailure) : undefined, comments: unprocessedComments, taskId }),
            });
        } catch (commentError) {
            correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post error comment');
        }
    }
}

export async function handleJobError(error: Error, job: Job<CommentJobData>, options: JobErrorOptions): Promise<void> {
    const { repoOwner, repoName, octokit, startingWorkComment, correlatedLogger, stateManager, taskId } = options;

    const isUserCancelled = error.message?.includes('aborted by user');
    const isUsageLimit = error.name === 'UsageLimitError' || error.message?.includes('usage limit');

    const currentState = await stateManager.getTaskState(taskId);
    if (options.terminalFailure) await options.terminalFailure.assertOwnership();

    if (currentState && [TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED].some(state => state === currentState.state)) {
        correlatedLogger.info({ taskId, currentState: currentState.state }, 'Task already in terminal state, skipping error handler state update');
        if (currentState.state === TaskStates.CANCELLED && octokit && startingWorkComment) {
            await postCancellationComment({ octokit, repoOwner, repoName, commentId: startingWorkComment.data.id, correlatedLogger, publicationStatus: options.publicationStatus });
            correlatedLogger.info({ taskId, commentId: startingWorkComment.data.id }, 'Updated GitHub comment for cancelled task');
        }
        return;
    }

    if (isUsageLimit && !options.terminalFailure) {
        await handleUsageLimitError(error as UsageLimitError, job, options);
    } else if (isUserCancelled) {
        await handleUserCancellation(job, options, error.message);
    } else {
        await handleGenericError(error, job, options);
    }
}

export interface CleanupOptions {
    /** False when the attempt failed before publishing its work. */
    success?: boolean;
    /** Releases the lease after cleanup, including stopping any renewal. */
    releaseLock?: () => Promise<boolean>;
    /** Capacity deferral keeps pending work on the same delayed job. */
    skipPendingCommentFollowup?: boolean;
    stateManager: WorkerStateManager; lockKey: string; lockToken: string;
    /** Owner of any follow-up CI suspension released together with the lock. */
    taskId: string; octokit?: CiSuspensionOctokit;
    /** `disposableWorktree`: a reviewer read the worktree, so it is removed whatever the outcome or retention strategy. */
    localRepoPath: string | undefined; worktreeInfo: WorktreeInfo | undefined; disposableWorktree?: boolean;
    repoOwner: string; repoName: string; pullRequestNumber: number;
    jobBranchName: string | undefined; jobLlm: string | null | undefined;
    jobUserId?: string;
    jobReasoningLevel?: ReasoningLevel;
    correlatedLogger: Logger; redisClient: Redis;
}

export async function cleanupJob(options: CleanupOptions): Promise<void> {
    const { lockKey, lockToken, localRepoPath, worktreeInfo, repoOwner, repoName, pullRequestNumber, jobBranchName, jobLlm, jobReasoningLevel, correlatedLogger, redisClient } = options;
    // Implementation is over: a published replacement keeps its own CI, anything
    // else gets the validation of the still-current head back. This runs before the
    // lease is released so the next request for the same PR cannot cancel the runs
    // being restored right now.
    await releaseFollowupCiSuspensionsForTask({ taskId: options.taskId }, { octokit: options.octokit, log: correlatedLogger })
        .catch(error => correlatedLogger.warn({ taskId: options.taskId, error: (error as Error).message }, 'Failed to release follow-up CI suspension; reconciliation will retry it'));

    // The worktree still holds the PR branch until it is removed, and git lets a
    // branch be checked out only once: the next job for this PR must not get the
    // lease while that removal is still running.
    if (localRepoPath && worktreeInfo) {
        try {
            await cleanupWorktree(localRepoPath, worktreeInfo.worktreePath, worktreeInfo.branchName, options.disposableWorktree
                ? { ...DISPOSABLE_CHECKOUT_CLEANUP }
                : { deleteBranch: false, success: options.success ?? true, ...(options.success === false ? { retentionStrategy: 'keep_on_failure' } : {}) });
        } catch (cleanupError) {
            correlatedLogger.warn({ error: (cleanupError as Error).message }, 'Failed to cleanup worktree');
        }
    }

    const releaseLock = options.releaseLock ?? (() => releasePRProcessingLock(redisClient, lockKey, lockToken));
    if (await releaseLock()) {
        correlatedLogger.debug('Released PR processing lock');
    }

    if (options.skipPendingCommentFollowup) return;

    try {
        const pendingCommentsKey = getPendingPrCommentsKey(repoOwner, repoName, pullRequestNumber);
        const remainingPendingComments = await redisClient.llen(pendingCommentsKey);
        if (remainingPendingComments > 0) {
            // A user stop ends this attempt, not independent comments waiting behind it.
            // Read after the pending-list lookup so a closure during that await is observed.
            // A PR job already queued (such as intake's drain job, #3686) claims the list itself,
            // unless it runs only after the list expires (a distant usage-limit retry).
            const terminalState = await options.stateManager.getTaskState(options.taskId);
            if (terminalState?.terminalReason === 'cancelled_pr_closed' || await hasQueuedPRCommentPickup(issueQueue, { repoOwner, repoName, pullRequestNumber }, { redisClient, pendingCommentsKey })) return;
            correlatedLogger.info({ pullRequestNumber, pendingCount: remainingPendingComments }, 'Found pending comments that arrived during processing, queuing follow-up job');

            const followUpJobId = `pr-comments-batch-${repoOwner}-${repoName}-${pullRequestNumber}-${Date.now()}`;
            await issueQueue.add('processPullRequestComment', {
                pullRequestNumber, comments: [], repoOwner, repoName, branchName: jobBranchName,
                llm: jobLlm, correlationId: generateCorrelationId(), reasoningLevel: jobReasoningLevel,
            }, { jobId: followUpJobId, delay: 3000 });

            correlatedLogger.info({ jobId: followUpJobId, pullRequestNumber }, 'Queued follow-up job for pending comments');
        }
    } catch (pendingCheckError) {
        correlatedLogger.warn({ error: (pendingCheckError as Error).message }, 'Failed to check/queue pending comments');
    }
}

export { buildMetricsSection } from './prCommentMetrics.js';

export function parsePendingComment(commentJson: string, correlatedLogger: Logger): UnprocessedComment | null {
    try {
        return JSON.parse(commentJson) as UnprocessedComment;
    } catch (parseError) {
        correlatedLogger.warn({ error: (parseError as Error).message }, 'Failed to parse pending comment');
        return null;
    }
}

export function processPendingComments(commentsToProcess: UnprocessedComment[], pendingComments: string[], correlatedLogger: Logger): void {
    for (const commentJson of pendingComments) {
        const pendingComment = parsePendingComment(commentJson, correlatedLogger);
        if (pendingComment && !commentsToProcess.some(c => c.id === pendingComment.id)) {
            commentsToProcess.push(pendingComment);
        }
    }
}

export async function pickUpPendingComments(commentsToProcess: UnprocessedComment[], options: { repoOwner: string; repoName: string; pullRequestNumber: number; correlatedLogger: Logger; redisClient: Redis }): Promise<UnprocessedComment[]> {
    const { repoOwner, repoName, pullRequestNumber, correlatedLogger, redisClient } = options;
    const pendingCommentsKey = getPendingPrCommentsKey(repoOwner, repoName, pullRequestNumber);
    try {
        const pendingComments = await redisClient.lrange(pendingCommentsKey, 0, -1);
        if (pendingComments.length > 0) {
            await redisClient.del(pendingCommentsKey);
            processPendingComments(commentsToProcess, pendingComments, correlatedLogger);
            correlatedLogger.info({ pullRequestNumber, pendingCount: pendingComments.length, totalCount: commentsToProcess.length }, 'Picked up pending comments from Redis');
        }
    } catch (redisError) {
        correlatedLogger.warn({ error: (redisError as Error).message }, 'Failed to fetch pending comments from Redis');
    }
    return commentsToProcess;
}

export { buildCompletionComment } from './prCompletionComment.js';
export type { CommentContext, UndoLinkContext } from './prCompletionComment.js';
export type { PRFile } from './prFileUtils.js';
export {
    fetchPRFiles, fetchPRFileContents, formatPRDiff, formatPRDiffWithMetadata,
    formatFileContents, agentResultToClaudeResponse,
} from './prFileUtils.js';
export { applyPendingCommentCommandContext } from './prCommentCommandContext.js';
