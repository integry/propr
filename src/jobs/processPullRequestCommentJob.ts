/* eslint-disable max-lines -- admission, execution, failure settlement and handoff ownership share one PR lease lifecycle */
import { formatGitHubActor, formatTaskTerminalReason, taskRunExtensionRequest } from '@propr/shared';
import { pluginCommandRequestText, pluginCommandRunExtensionBase } from './pluginCommandTask.js';
import { prepareRepositoryWorkflow, resolveAttemptRepositoryWorkflow, persistRepositoryWorkflowDeferral, repositoryWorkflowHistoryMetadata,
    withRepositoryWorkflowAdmission, reconcileRepositoryWorkflowAdmission, deferRepositoryWorkflowJob, RepositoryWorkflowCapacityError, nonRetryableRepositoryWorkflowError } from './repositoryWorkflow.js';
import { DelayedError, Job } from 'bullmq';
import type { Logger } from 'pino';
import {
    parentScopeFromCommentJob, runWithAgentAdmissionParent, preventWithdrawnJob, getAuthenticatedOctokit, hashTaskAttemptToken, logger, retryConfigs, runWithExecutionAbortSignal, withRetry,
    getBotUsername, getStateManager, TaskStates, ensureGitRepository, createLogFiles, UsageLimitError, recordLLMMetrics,
    loadPrimaryProcessingLabels, loadRepositoryVisualPreviewSettings,
    refineWorkflowPreviews, repositoryWorkflowPrompt,
    type CommentJobData, type UnprocessedComment, type JobResult,
} from '@propr/core';
import { Redis } from 'ioredis';
import {
    validateAndFilterComments, filterUnprocessedComments, fetchLinkedIssueContext,
    buildCommentHistory, updateTaskTitleForPR, resolvePrReasoningLevelOverride
} from './prCommentJobHelpers.js';
import { localizeContentImages } from './issueJobHelpers.js';
import { hasUnverifiedPRCommentAttempt, assertVerifiedPRCommentAttempt } from './prCommentLaunchEvidence.js';
import { eligibleCiComments, omitWithdrawnCiReports, pullRequestJobEligibility } from './prCommentLabelGate.js';
import { isUnresolvedPRCommentModel, rethrowPRCommentModelAdmissionError } from './prCommentModelAdmissionError.js';
import {
    buildCombinedComment, extractModelFromLabels, fetchAllComments, buildPrompt,
    handleJobError, cleanupJob, toClaudeResult, buildStartingWorkCommentBody
} from './prCommentJobUtils.js';
import { restorePendingComments } from './prPendingComments.js';
import { claimPRCommentBatch } from './prCommentCommandOwnership.js';
import { partitionCommentsByModelOverride, selectSurvivingModelOverride, type ModelOverrideRequest } from './prCommentCommandContext.js';
import { executeReviewProcessing, type PRJobContext } from './prCommentReviewJob.js';
import { applyWorkflowCostCap, pullRequestRunCostCapTarget, withRunCostCap } from './runCostCap.js';
import { workflowReportsBlockers } from './blockedRunText.js';
import { resolveUltrafixFixExecution } from './ultrafixEscalation.js';
import { generateSummaryTitle, resolveAndExecuteAgent, resolvePRCommentModelName } from './prCommentAgentUtils.js';
import { admitAgentCapacity, checkJobAgentCapacity, isAgentCapacityRefusal, persistAgentCapacityDeferral, runWithJobAgentCapacity } from './agentCapacityDeferral.js';
import { isReviewComment } from './reviewCommentFormatter.js';
import { fixInstructions, instructionReportPrompt } from './ultrafixInstructionReport.js';
import { reselectUltrafixStartup, waitingForUltrafixPredecessor } from './ultrafixStartup.js';
import { hasAuthorizedFixFeedback, prepareFixReviewFeedback } from './reviewFindingSelector.js';
import { retainOriginalScope } from './ultrafixOrchestrationService.js';
import {
    handleUltrafixContinuation, markSelectedUltrafixFindings, restorePendingCommentsIfUltrafixJobSuperseded,
} from './ultrafixJobHelpers.js';
import { shouldDeferUltrafixReview, ultrafixReviewDeferralUpdate } from './ultrafixReviewExecutionGate.js';
import { handleNoAuthorizedFindings } from './prCommentNoAuthorizedFindings.js';
import { handlePostExecution } from './prCommentPostExecution.js';
import { noChangeAnalysisSummary } from './prCompletionComment.js';
import {
    buildDeterministicPrTaskSubtitle, buildPrTaskTitle, buildPrTaskTitleContext,
    buildPrTaskTitleContextHistoryMetadata, getPrTaskWorkflowLabel, resolvePrTaskWorkflow,
} from './prTaskTitleHelpers.js';
import type { GitHubToken } from './githubTypes.js';
import {
    acquireCurrentPRProcessingLock, isCurrentPRProcessingLock, persistPRProcessingLockToken, releasePRProcessingLock, startPRProcessingLockHeartbeat,
} from './prProcessingLock.js';
import { createPRCommentTaskStateIfMissing, evaluatePRCommentPreExecutionRecovery, handlePRCommentLockContention } from './prCommentCollisionRecovery.js';
import { checkpointExecutionHandoffUsageLimitRetry, FollowupHandoffOwnershipLostError, gatePredecessorHandoff, markExecutionHandoffAgentExited, markExecutionHandoffCleanupPending, markExecutionHandoffContainer, recordExecutionHandoff, retireExecutionHandoffAfterCleanup, settleExecutionHandoffAfterError, stopAfterHandoffOwnershipLoss, writerOwnedWorktree } from './prCommentHandoffIntegration.js';
import { stopOriginalPRReviewCycle } from './prContinuationReview.js';
import { loadOriginalContributionDiscussion } from './prContributionDiscussion.js';
import { PullRequestPublication } from './prPublication.js';
import { AutomaticCiHeadChanged } from './prAutomaticCiHeadChanged.js';
import { assertFollowupHandoffOwnsPublication, loseFollowupHandoffOwnership } from './prCommentHandoffOwnership.js';
import type { JobErrorOptions } from './prCommentJobErrorTypes.js';
import { HANDOFF_ACTIVE, HANDOFF_AWAITING_OPERATOR, handoffRepositoryKey, loadFollowupHandoff } from './followupHandoffStore.js';
import { recoverPendingPublication, type ProcessingState, type ExecuteProcessingParams } from './prPublicationRecovery.js';
import { findPRContinuation, type Contribution } from './prContinuation.js';
import { suspendObsoleteValidationForImplementation } from './followupCiSuspension.js';
import { stoppedReviewRecap } from './notificationRecap.js';
import { scopeDecisionsSectionForFix } from './reviewFollowupRequests.js';
import { scopeExclusionsSectionForFix, type IssueBodyGitHub } from './reviewScopeExclusions.js';
import { resumeAutomaticPRCommentRetry } from './prCommentAutomaticRetry.js';
import { readPullRequestClosure } from './closedPullRequestHandoffs.js';
import type { HandoffOctokit } from './followupHandoffResumeTypes.js';
import { automaticCiDiscussionCohort, automaticCiPromptCopy, separateAutomaticCiDiscussion } from './prAutomaticCiPrompt.js';
import { activateAutomaticCiBatch, assertAutomaticCiRoute, AutomaticCiRouteChanged, automaticCiBatchHandle, delayAutomaticCiJob, inspectAutomaticCiPrimary, isAutomaticCiDeferralError, provesActiveAutomaticCiDelivery, retainAutomaticCiQuotaDelay, verifyFreshMissingCollector } from './prAutomaticCiBatch.js';

const redisClient = new Redis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    maxRetriesPerRequest: null, enableReadyCheck: false,
});

interface PRData { data: Contribution & { labels: Array<{ name: string }>; state?: string; merged?: boolean } }
interface PRComment { id: number; body: string; body_html?: string; user: { login: string; type?: string }; created_at: string; pull_request_review_id?: number }

interface ValidationResult {
    skip: boolean;
    reason?: string;
    prData?: PRData;
    validatedComments?: UnprocessedComment[];
    withdrawnCiIds?: ReadonlySet<number>;
    unprocessedComments?: UnprocessedComment[];
    llm?: string | null;
    prCommentsForValidation?: PRComment[];
}



/** A /use or /switch model chosen for this run; it beats the pull request's model label. */
type ModelOverrideContext = {
    llmOverride?: string | null;
    /** The comments that asked for llmOverride; it holds only while one of them is still to be processed. */
    modelOverrideRequests?: ModelOverrideRequest[];
    /** The job's model without any /use or /switch override, the label's fallback when the override lapses. */
    llmWithoutOverride?: string | null;
};

type AutomaticCiExecutionContext = { automaticCiHead?: string; automaticCiIds?: ReadonlySet<number>; automaticCiCohortIds?: ReadonlySet<number> };
type AutomaticCiExecuteParams = ExecuteProcessingParams & { context: AutomaticCiExecutionContext };

async function initializePRJobContext(job: Job<CommentJobData>): Promise<PRJobContext & ModelOverrideContext & AutomaticCiExecutionContext & { pickedUpComments: UnprocessedComment[]; originalUltrafixMeta: CommentJobData['ultrafixMeta'] }> {
    const { pullRequestNumber, commentId, commentBody, commentAuthor, comments, repoOwner, repoName, correlationId, ultrafixMeta: originalUltrafixMeta } = job.data;
    const correlatedLogger = logger.withCorrelation(correlationId);

    // Normalize missing commandMode to 'default' for backward compatibility
    if (!job.data.commandMode) {
        job.data.commandMode = 'default';
    }

    correlatedLogger.debug({ commandMode: job.data.commandMode, hasCommandMeta: !!job.data.commandMeta }, 'Normalized command mode for PR comment job');

    const primaryProcessingLabels = await loadPrimaryProcessingLabels();
    const isBatchJob = !!comments && Array.isArray(comments);
    // The rollout flag controls new admission only. A durable generation
    // must keep draining if the operator stops admitting new cohorts.
    const stagedBatch = Boolean(automaticCiBatchHandle(job, '', ''));
    const initialComments: UnprocessedComment[] = isBatchJob ? [...comments] : commentId !== undefined
        ? [{ id: commentId, body: commentBody!, author: commentAuthor!, type: 'issue' as const }] : [];
    const queuedLlm = job.data.llm;
    // A batch never takes a comment another command job owns, and a resumed command stays that command.
    // Claims an earlier attempt kept join the batch, and comments for another /use model are deferred,
    // before the batch's command context is applied.
    const { commentsToProcess, pickedUpComments, modelOverride, modelOverrideRequests } = stagedBatch
        ? { commentsToProcess: initialComments, pickedUpComments: [], modelOverride: undefined, modelOverrideRequests: [] }
        : await claimPRCommentBatch(
            job, initialComments, { redisClient, correlatedLogger },
            settled => deferCommentsForOtherModels(job,
                job.data.pluginCommand ? settled : withRetainedClaims(settled, job.data.claimedPendingComments),
                { repoOwner, repoName, pullRequestNumber, correlatedLogger }),
        );
    // A model the queued /use itself set is not the job's model once that request lapses.
    const llmWithoutOverride = modelOverrideRequests.some(request => request.commentId === job.data.commandCommentId && request.model === queuedLlm) ? null : queuedLlm;
    // Jobs queued before llmOverride existed still carry their /use model in the command fields.
    if (!job.data.llmOverride && modelOverride) {
        job.data.llmOverride = modelOverride;
        job.data.llm = modelOverride;
    }
    const { branchName: jobBranchName, llm: jobLlm, llmOverride } = job.data;
    const jobRequest = { commandMode: job.data.commandMode, ultrafixMeta: job.data.ultrafixMeta, pluginCommand: job.data.pluginCommand };
    return { pullRequestNumber, jobBranchName, repoOwner, repoName, llm: jobLlm, llmOverride, modelOverrideRequests, llmWithoutOverride, correlationId, correlatedLogger, primaryProcessingLabels, isBatchJob, commentsToProcess, pickedUpComments, originalUltrafixMeta, jobRequest };
}

type ClaimedComments = { commentsToProcess: UnprocessedComment[]; pickedUpComments: UnprocessedComment[] };

/**
 * Pending comments an earlier attempt claimed but could not hand back are this
 * attempt's claims too, ahead of the ones it just claimed.
 */
function withRetainedClaims(claimed: ClaimedComments, retained: UnprocessedComment[] | undefined): ClaimedComments {
    if (!retained?.length) return claimed;
    const claimedIds = new Set(claimed.pickedUpComments.map(comment => comment.id));
    const ownComments = claimed.commentsToProcess.filter(comment => !claimedIds.has(comment.id));
    const ownIds = new Set(ownComments.map(comment => comment.id));
    const seen = new Set<number>();
    const pickedUpComments = [...retained, ...claimed.pickedUpComments].filter(comment => {
        if (ownIds.has(comment.id) || seen.has(comment.id)) return false;
        seen.add(comment.id);
        return true;
    });
    return { commentsToProcess: [...ownComments, ...pickedUpComments], pickedUpComments };
}

/**
 * Hand comments that ask for a different /use or /switch model than this run
 * back to the pending list; the cleanup's pending-comment follow-up runs them
 * on their own model. If that hand-back fails, every claimed comment is kept in
 * the job's data before the attempt fails, so the retry claims them again.
 */
async function deferCommentsForOtherModels(
    job: Job<CommentJobData>,
    claimed: ClaimedComments,
    options: { repoOwner: string; repoName: string; pullRequestNumber: number; correlatedLogger: Logger },
): Promise<ClaimedComments & { modelOverride?: string; modelOverrideRequests: ModelOverrideRequest[] }> {
    const partition = partitionCommentsByModelOverride(job.data, claimed.commentsToProcess, claimed.pickedUpComments);
    const { modelOverride, modelOverrideRequests } = partition;
    const { repoOwner, repoName, pullRequestNumber, correlatedLogger } = options;
    const deferredIds = new Set(partition.deferredComments.map(comment => comment.id));
    if (deferredIds.size > 0) {
        try {
            await restorePendingComments(partition.deferredComments, { repoOwner, repoName, pullRequestNumber, redisClient });
        } catch (error) {
            await retainClaimedComments(job, claimed.pickedUpComments, correlatedLogger);
            throw error;
        }
        correlatedLogger.info({
            pullRequestNumber, modelOverride,
            deferredCommentIds: [...deferredIds], deferredModels: [...new Set(partition.deferredComments.map(comment => comment.llmOverride).filter(Boolean))],
        }, 'Batch mixes /use models; deferring comments for another model to a separate run');
    }
    // This attempt now holds the retained claims: they run with it or go back to the pending list.
    if (job.data.claimedPendingComments) {
        delete job.data.claimedPendingComments;
        await job.updateData(job.data);
    }
    return {
        commentsToProcess: partition.commentsToProcess,
        pickedUpComments: claimed.pickedUpComments.filter(comment => !deferredIds.has(comment.id)),
        modelOverride, modelOverrideRequests,
    };
}

/** Keep claimed comments in the job's durable data; the pending list no longer holds them. */
async function retainClaimedComments(job: Job<CommentJobData>, pickedUpComments: UnprocessedComment[], correlatedLogger: Logger): Promise<void> {
    if (pickedUpComments.length === 0) return;
    job.data.claimedPendingComments = pickedUpComments;
    try {
        await job.updateData(job.data);
        correlatedLogger.warn({ commentIds: pickedUpComments.map(comment => comment.id) }, 'Could not return claimed comments to the pending list; kept them on the job for its retry');
    } catch (error) {
        correlatedLogger.error({ commentIds: pickedUpComments.map(comment => comment.id), error: (error as Error).message }, 'Could not keep claimed comments for a retry');
    }
}

async function validatePRAndComments(octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>, context: PRJobContext & ModelOverrideContext & AutomaticCiExecutionContext & { llm: string | null | undefined }): Promise<ValidationResult> {
    const { commentsToProcess, pullRequestNumber, repoOwner, repoName, primaryProcessingLabels, correlatedLogger } = context;
    const prData = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: repoOwner, repo: repoName, pull_number: pullRequestNumber,
        mediaType: { format: 'full' }  // Get body_html with signed image URLs
    }) as PRData;
    // A merged or closed pull request usually has no head branch left to fetch, and
    // nothing to follow up on; queued follow-ups and ultrafix cycles end here.
    if (prData.data.state === 'closed') return { skip: true, reason: prData.data.merged ? 'pull_request_merged' : 'pull_request_closed' };
    const ciChangedHead = context.automaticCiHead && (context.automaticCiHead !== prData.data.head?.sha
        || context.jobBranchName !== prData.data.head?.ref);
    const candidates = ciChangedHead ? commentsToProcess.filter(comment => !context.automaticCiIds?.has(comment.id)) : commentsToProcess;
    const botUsername = getBotUsername() || 'propr-dev[bot]';
    // Fetch ALL comments with pagination to handle PRs with 100+ comments
    const allCommentsForValidation = await fetchAllComments(octokit, repoOwner, repoName, pullRequestNumber);
    // Separate issue comments for unprocessed detection (issue comments are first in the array from fetchAllComments)
    const prCommentsForValidation = allCommentsForValidation.filter(c => !('diff_hunk' in c));
    const existingComments = await validateAndFilterComments(candidates, allCommentsForValidation, pullRequestNumber, correlatedLogger);
    if (existingComments.length === 0) return { skip: true, reason: 'all_comments_deleted' };
    const ci = await eligibleCiComments(existingComments, prData.data.labels, prCommentsForValidation, botUsername);
    if (!ci.eligible.length) return { skip: true, reason: 'missing_required_label' };
    // A processing label opts the PR in. Filter withdrawn provider requests before
    // evaluating unrelated explicit commands so neither policy widens the other.
    const gate = await pullRequestJobEligibility(prData.data.labels, primaryProcessingLabels, { data: context.jobRequest ?? {}, comments: ci.eligible, correlationId: context.correlationId });
    if (!gate.allowed) return { skip: true, reason: 'missing_required_label' };
    const validatedComments = gate.eligible;
    const withdrawnCiIds = gate.withdrawnIds || ci.withdrawnIds ? new Set([...(gate.withdrawnIds ?? []), ...(ci.withdrawnIds ?? [])]) : undefined;
    const unprocessedComments = filterUnprocessedComments(validatedComments, prCommentsForValidation, botUsername, { pullRequestNumber, correlatedLogger });
    if (unprocessedComments.length === 0) return { skip: true, reason: 'already_processed' };
    const llm = resolveRunModel(context, prData.data.labels, unprocessedComments);
    return { skip: false, prData, validatedComments, withdrawnCiIds, unprocessedComments, llm, prCommentsForValidation };
}

/**
 * A /use or /switch model beats the pull request's model label, but only while
 * a request that asked for it is still to be processed: a deleted or already
 * handled /use comment does not choose the model for the comments left.
 */
function resolveRunModel(
    context: ModelOverrideContext & { llm: string | null | undefined; pullRequestNumber: number; correlatedLogger: Logger },
    labels: Array<{ name: string }>,
    unprocessedComments: UnprocessedComment[],
): string | null {
    const { pullRequestNumber, correlatedLogger } = context;
    const llmOverride = context.modelOverrideRequests
        ? selectSurvivingModelOverride(context.modelOverrideRequests, unprocessedComments)
        : context.llmOverride;
    if (llmOverride) {
        correlatedLogger.info({ pullRequestNumber, llmOverride }, 'Using model requested by /use or /switch instead of the PR label');
        return llmOverride;
    }
    if (context.llmOverride) {
        correlatedLogger.info({ pullRequestNumber, droppedLlmOverride: context.llmOverride }, 'No remaining request asks for the /use or /switch model; using the PR model');
        return extractModelFromLabels(labels, context.llmWithoutOverride, pullRequestNumber, correlatedLogger);
    }
    return extractModelFromLabels(labels, context.llm, pullRequestNumber, correlatedLogger);
}

function checkTerminalStateAfterExecution(currentState: { state: string } | null, taskId: string, correlatedLogger: Logger): void {
    const TERMINAL_STATES: string[] = [TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED];
    if (currentState && TERMINAL_STATES.includes(currentState.state)) {
        correlatedLogger.info({ taskId, currentState: currentState.state }, 'Task already in terminal state after agent execution, skipping state update');
        if (currentState.state === TaskStates.CANCELLED) {
            throw new Error('Execution aborted by user request');
        }
        throw new Error(`Task already in terminal state: ${currentState.state}`);
    }
}

function bindAutomaticCiPublication(params: AutomaticCiExecuteParams, publication: PullRequestPublication, signal: AbortSignal) {
    const { taskId, stateManager, lockKey, lockToken, context, state } = params;
    if (!context.automaticCiHead) return;
    publication.pinAutomaticCiHead(context.automaticCiHead, async () => {
        signal.throwIfAborted();
        checkTerminalStateAfterExecution(await stateManager.getTaskState(taskId), taskId, context.correlatedLogger);
        if (state.followupHandoff) {
            await assertFollowupHandoffOwnsPublication(state, redisClient, lockKey, lockToken);
        } else if (!await isCurrentPRProcessingLock(redisClient, { lockKey, lockToken, signal })) {
            throw new Error('PR processing lease lost before acting on automatic CI feedback');
        }
    });
}

async function verifyAutomaticCiPublication(context: AutomaticCiExecutionContext, publication: PullRequestPublication) {
    if (context.automaticCiHead) await publication.assertAutomaticCiHead();
}

async function suspendUnpinnedObsoleteValidation(
    context: PRJobContext & AutomaticCiExecutionContext, publication: PullRequestPublication,
    taskId: string, octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
) {
    // The suspension helper picks the live SHA anew; it must not cancel a newer
    // head's checks on behalf of an exact-head CI cohort.
    if (context.automaticCiHead) return;
    await suspendObsoleteValidationForImplementation(
        { ref: context, continuation: publication.continuation, taskId, correlationId: context.correlationId },
        { octokit, log: context.correlatedLogger },
    );
}

function getWebUiUrl(): string {
    return process.env.WEB_UI_URL || process.env.FRONTEND_URL || 'https://gitfix.dev';
}

async function handleSkippedPRValidation(params: ExecuteProcessingParams, reason: string | undefined): Promise<JobResult> {
    const { context: { pullRequestNumber, correlatedLogger }, taskId, stateManager } = params;
    if (reason === 'pull_request_closed') {
        await stateManager.markTaskCancelled(taskId, 'system', { reason: formatTaskTerminalReason('cancelled_pr_closed'), terminalReason: 'cancelled_pr_closed' });
        return { status: 'cancelled', reason: 'cancelled_pr_closed', pullRequestNumber };
    }
    correlatedLogger.info({ pullRequestNumber, reason }, 'Skipping PR comment processing');
    return { status: 'skipped', reason, pullRequestNumber };
}

async function resolveExecutionReasoning(
    params: ExecuteProcessingParams,
    llm: ExecuteProcessingParams['llm'],
    prLabels: Parameters<typeof resolvePrReasoningLevelOverride>[0],
    linkedIssueLabels: Parameters<typeof resolvePrReasoningLevelOverride>[1],
): Promise<ExecuteProcessingParams['llm']> {
    const { job, context: { repoOwner, repoName, pullRequestNumber, correlatedLogger } } = params;
    job.data.reasoningLevel = resolvePrReasoningLevelOverride(prLabels, linkedIssueLabels, {
        repoOwner, repoName, pullRequestNumber, correlatedLogger,
    });
    if (job.data.ultrafixMeta) {
        const execution = await resolveUltrafixFixExecution({
            redis: redisClient, owner: repoOwner, repo: repoName, pr: pullRequestNumber,
            workEpoch: job.data.ultrafixMeta.workEpoch ?? 0, model: llm, effort: job.data.reasoningLevel,
        });
        llm = execution.model ?? llm;
        job.data.reasoningLevel = execution.effort;
    }
    return llm;
}

async function executeProcessing(params: AutomaticCiExecuteParams, executionSignal: AbortSignal): Promise<JobResult> {
    const { job, context, taskId, stateManager, state, lockKey, lockToken } = params;
    let { llm } = params;
    const { pullRequestNumber, repoOwner, repoName, correlationId, correlatedLogger } = context;

    state.octokit = await withRetry(() => getAuthenticatedOctokit(), { ...retryConfigs.githubApi, correlationId }, 'get_authenticated_octokit');
    const validation = await validatePRAndComments(state.octokit, { ...context, llm });
    if (validation.skip) return handleSkippedPRValidation(params, validation.reason);

    const { prData, unprocessedComments: validUnprocessed, llm: resolvedLlm } = validation;
    state.unprocessedComments = validUnprocessed!;
    llm = job.data.ultrafixMeta?.fixModel ?? resolvedLlm;
    const octokit = state.octokit, baseBranch = state.repositoryWorkflowBaseBranch = prData!.data.base.ref;
    const policy = await resolveAttemptRepositoryWorkflow(job.data, baseBranch, () => prepareRepositoryWorkflow({ octokit, repoOwner, repoName, baseBranch, correlationId }));
    const taskUrl = `${getWebUiUrl()}/tasks/${encodeURIComponent(taskId)}`;
    // A fix request with nothing selected ends before admission, so it never holds repository capacity.
    const allComments = omitWithdrawnCiReports(await fetchAllComments(octokit, repoOwner, repoName, pullRequestNumber), validation.withdrawnCiIds);
    const { isFixMode, fixSelection, resolution, selectedReviewComments, reviewCommentsSection } = await prepareFixReviewFeedback({
        job, allComments, repoOwner, repoName, pullRequestNumber, correlatedLogger, redisClient, proprLogin: getBotUsername(),
    });

    const instructions = fixInstructions(job.data);
    const instructionFix = !!(job.data.ultrafixInstructionFix && instructions);
    if (isFixMode && !instructionFix && !hasAuthorizedFixFeedback(selectedReviewComments)) {
        correlatedLogger.info({ pullRequestNumber, unresolved: resolution.unresolved, malformedIds: resolution.malformedIds },
            'Skipping fix processing because no review findings or suggestions were selected');
        await handleNoAuthorizedFindings({
            job, taskId, taskUrl, stateManager, octokit, unprocessedComments: state.unprocessedComments,
            redisClient, repoOwner, repoName, pullRequestNumber, correlatedLogger, correlationId,
            // Naming the identifiers is what makes the posted explanation actionable.
            unresolved: resolution.unresolved, malformedIds: resolution.malformedIds,
        });
        return { status: 'skipped', reason: 'no_authorized_review_findings', pullRequestNumber };
    }
    return withRepositoryWorkflowAdmission({
        workflow: state.repositoryWorkflow = policy.workflow, repoOwner, repoName, redisClient, taskId, stateManager, correlatedLogger, job,
    }, async (): Promise<JobResult> => {
        // Admission ends the wait and runs the current base policy, whose cap must admit it too, or it defers with that policy.
        // The run's spend cap includes the admitted policy's limits.max_cost_usd.
        const repositoryWorkflow = await applyWorkflowCostCap(job.data.repositoryWorkflowDeferrals ? await reconcileRepositoryWorkflowAdmission(state.repositoryWorkflow = await policy.admitted(job)) : policy.workflow);
        const publication = state.publication ??= new PullRequestPublication(octokit, context, prData!.data);
        bindAutomaticCiPublication(params, publication, executionSignal);
        const promptComments = state.unprocessedComments.map(automaticCiPromptCopy);
        const { combinedCommentBody, combinedBodyHtml, commentAuthors } = buildCombinedComment(promptComments);
        state.authorsText = commentAuthors.map(formatGitHubActor).join(', ');

        const safeDiscussion = separateAutomaticCiDiscussion(allComments, state.unprocessedComments, context.automaticCiCohortIds);
        const commentsByTime = safeDiscussion
            .filter(comment => !comment.body || !isReviewComment(comment.body))
            .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        const linkedIssueResult = await fetchLinkedIssueContext(octokit as unknown as Parameters<typeof fetchLinkedIssueContext>[0], prData!, { repoOwner, repoName, pullRequestNumber }, { correlationId, correlatedLogger });
        llm = await resolveExecutionReasoning(params, llm, prData!.data.labels, linkedIssueResult.linkedIssueLabels);
        state.effectiveFollowupModel = llm;
        assertAutomaticCiRoute(state.automaticCiRoute, llm, job.data.reasoningLevel);
        let commentHistory = '';
        if (!job.data.ultrafixMeta) {
            commentHistory = buildCommentHistory(commentsByTime, prData!, correlationId);
            commentHistory += await loadOriginalContributionDiscussion(octokit, context);
        }

        // The direct agent is known once the (possibly escalated) model is: a saturated
        // agent defers here, before the starting comment, worktree and handoff exist.
        const { resolvePRCommentAdmissionAgent } = await import('./prCommentAgentUtils.js');
        const executionAgent = await resolvePRCommentAdmissionAgent(llm, correlatedLogger, state.unprocessedComments, job.data.ultrafixMeta);
        const agentCapacity = await checkJobAgentCapacity(job, [executionAgent], { taskId });
        await admitAgentCapacity(job);

        await markSelectedUltrafixFindings(
            job, redisClient, { owner: repoOwner, repo: repoName, pr: pullRequestNumber }, selectedReviewComments,
        );

        await verifyAutomaticCiPublication(context, publication);
        state.startingWorkComment = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner: repoOwner, repo: repoName, issue_number: pullRequestNumber,
            body: [buildStartingWorkCommentBody(state.authorsText, state.unprocessedComments, taskUrl), publication.status].filter(Boolean).join('\n\n'),
        });

        await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, {
            reason: 'Checking PR publication destination',
            historyMetadata: { commandMode: job.data.commandMode || 'default', ...repositoryWorkflowHistoryMetadata(repositoryWorkflow) }
        });
        await ensureGitRepository(correlatedLogger);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
        const prepared = state.worktreeInfo ? { localRepoPath: state.localRepoPath, worktreeInfo: state.worktreeInfo } : await publication.prepare(`pr-${pullRequestNumber}-followup-${timestamp}`);
        state.localRepoPath = prepared.localRepoPath;
        state.worktreeInfo = prepared.worktreeInfo;
        const githubToken = await octokit.auth({ type: 'installation' }) as GitHubToken;
        correlatedLogger.info({ worktreePath: state.worktreeInfo.worktreePath, gitTarget: publication.target, destination: publication.status }, 'Prepared PR publication destination');

        // Durable handoff before the agent launches: a worker restart from here on
        // leaves a record that recovery can adopt to finish the owed publication.
        // It is bound to the PR's head/base at launch so recovery fails closed on a
        // retargeted or externally advanced pull request.
        // The runtime this launch uses is recorded with the handoff (and the
        // launch refuses any other), so liveness probes never depend on the
        // label resolving to the same runtime later.
        const agentRuntime = (await (await import('./prCommentAgentUtils.js')).resolvePRCommentRuntime(llm, correlatedLogger)).kind;
        await recordExecutionHandoff({
            state, job, ref: { repoOwner, repoName, pullRequestNumber }, taskId, correlationId, publication, llm, agentRuntime, lockKey, lockToken,
            binding: { headRef: prData!.data.head?.ref, baseRef: baseBranch }, correlatedLogger,
        });

        // Implementation is authorized and the publication destination is resolved, so
        // the validation of the head this task is about to replace is now obsolete.
        // Opt-in per repository; a failure there never stops the implementation.
        await suspendUnpinnedObsoleteValidation(context, publication, taskId, octokit);

        // A plugin command's instruction comes from its manifest, with the comment's argument delimited inside it.
        const requestBody = isFixMode ? (fixSelection.instructions || 'Apply only the selected review records below.') : pluginCommandRequestText(job.data.pluginCommand, combinedCommentBody);
        const localizedCombinedCommentBody = await localizeContentImages(requestBody, state.worktreeInfo.worktreePath, correlatedLogger, { bodyHtml: combinedBodyHtml, issueOrPrId: pullRequestNumber });
        let originalTaskSpec = linkedIssueResult.context || prData!.data.body || '';
        if (job.data.ultrafixMeta) {
            originalTaskSpec = await retainOriginalScope(redisClient, {
                owner: repoOwner, repo: repoName, pr: pullRequestNumber, workEpoch: job.data.ultrafixMeta.workEpoch ?? 0, scope: originalTaskSpec,
            });
        }
        const localizedOriginalTaskSpec = originalTaskSpec
            ? await localizeContentImages(originalTaskSpec, state.worktreeInfo.worktreePath, correlatedLogger, {
                bodyHtml: originalTaskSpec === linkedIssueResult.context ? linkedIssueResult.bodyHtml : undefined,
                issueOrPrId: pullRequestNumber,
            })
            : originalTaskSpec;

        const workflow = resolvePrTaskWorkflow(job.data.commandMode, Boolean(job.data.ultrafixMeta));
        const instructionText = workflow === 'followup' ? localizedCombinedCommentBody : job.data.commandInstructions;
        const titleContext = buildPrTaskTitleContext({
            workflow, pullRequestNumber, prTitle: prData!.data.title, instructionText,
            recentComments: safeDiscussion, prDescription: prData!.data.body,
            reviewFeedback: reviewCommentsSection,
            excludeCommentIds: state.unprocessedComments.map(comment => comment.id),
        });
        const fallbackSubtitle = buildDeterministicPrTaskSubtitle(workflow);
        await verifyAutomaticCiPublication(context, publication);
        const summaryTitle = await generateSummaryTitle({
            combinedCommentBody: localizedCombinedCommentBody,
            titleContext: titleContext.context,
            fallbackSubtitle, worktreeInfo: state.worktreeInfo, githubToken,
            pullRequestNumber, prTitle: prData!.data.title,
            workflowLabel: getPrTaskWorkflowLabel(workflow),
            repoOwner, repoName, correlationId, taskId, correlatedLogger,
        });
        job.data.title = buildPrTaskTitle({ workflow, pullRequestNumber, prTitle: prData!.data.title });
        job.data.subtitle = summaryTitle;
        await updateTaskTitleForPR({ taskId, jobData: job.data, stateManager, correlatedLogger, redisClient, linkedIssueNumber: linkedIssueResult.linkedIssueNumber });
        await stateManager.updateHistoryMetadata(taskId, TaskStates.PROCESSING, {
            titleContext: buildPrTaskTitleContextHistoryMetadata(titleContext),
        });

        // Bound `/scope` decisions constrain every fix; ProPR's own identity authored their acknowledgements.
        const scopeDecisionsSection = scopeDecisionsSectionForFix(allComments, state.startingWorkComment, getBotUsername());
        // The linked issues' exclusions and their plan's constraints, read on every run (never retained).
        const scopeExclusionsSection = await scopeExclusionsSectionForFix({
            repoOwner, repoName, pullRequestNumber, head: prData!.data.head, linkedIssues: linkedIssueResult.issueBodies, github: octokit as unknown as IssueBodyGitHub, logger: correlatedLogger,
        });
        const visualPreviewSettings = refineWorkflowPreviews(await loadRepositoryVisualPreviewSettings(`${repoOwner}/${repoName}`), repositoryWorkflow);
        const prompt = [publication.status, buildPrompt({ pullRequestNumber, combinedCommentBody: localizedCombinedCommentBody, commentHistory, originalTaskSpec: localizedOriginalTaskSpec, worktreeInfo: state.worktreeInfo, repoOwner, repoName, commentCount: state.unprocessedComments.length, commandMode: job.data.commandMode || 'default', instructionFix, instructionReport: instructionReportPrompt(instructions), reviewCommentsSection, scopeDecisionsSection, scopeExclusionsSection, visualPreviewSettings }), repositoryWorkflowPrompt(repositoryWorkflow)].filter(Boolean).join('\n\n');

        const { worktreePath, branchName } = state.worktreeInfo;
        // An allowed `needsWrite` plugin command's single-use write grant is consumed by this run only.
        const commandExtensionBase = await pluginCommandRunExtensionBase(job.data.pluginCommand, undefined, taskId);
        await verifyAutomaticCiPublication(context, publication);
        const { claudeResult, agentType } = await runWithJobAgentCapacity(agentCapacity, () => resolveAndExecuteAgent({
            llm, worktreePath, branchName, prompt, pinnedAgent: job.data.ultrafixMeta?.pins?.fixer,
            pullRequestNumber, repoOwner, repoName, stateManager, correlatedLogger, githubToken: githubToken.token, taskId, redisClient,
            reasoningLevel: job.data.reasoningLevel, repositoryWorkflow, applyRepositoryWorkflow: true, expectedRuntime: agentRuntime,
            dotPreviewImageAllowed: visualPreviewSettings.enabled && visualPreviewSettings.types.includes('image'),
            // Bind the launched container's immutable identity to the handoff, so
            // recovery never trusts a different container's evidence for this task.
            onContainerInfo: containerId => markExecutionHandoffContainer(state, containerId),
            // Read library items only (follow-ups carry no write authorization, except
            // the explicit single-use grant of an allowed `needsWrite` plugin command);
            // the pull request's labels, loaded for this run, can remove them.
            // A plugin command adds its manifest's own skills and servers explicitly.
            extensions: taskRunExtensionRequest({ kind: 'pull_request', repository: `${repoOwner}/${repoName}`, labels: prData!.data.labels, base: commandExtensionBase }),
        }));
        state.claudeResult = claudeResult;
        await markExecutionHandoffAgentExited(state, claudeResult.success === true, claudeResult.success === true ? noChangeAnalysisSummary(claudeResult) : null);

        // The run's spend is recorded whatever happens next; the failure handler's
        // record of the same result is a no-op (one execution id, one row).
        await recordLLMMetrics(toClaudeResult(state.claudeResult), { number: pullRequestNumber, repoOwner, repoName }, { jobType: 'pr_comment', correlationId, taskId, reasoningLevel: state.claudeResult.reasoningLevel });
        checkTerminalStateAfterExecution(await stateManager.getTaskState(taskId), taskId, correlatedLogger);
        await createLogFiles(state.claudeResult as unknown, { number: pullRequestNumber, repoOwner, repoName });
        await stateManager.updateTaskState(taskId, TaskStates.CLAUDE_EXECUTION, {
            reason: `${agentType} agent execution completed`,
            claudeResult: { success: state.claudeResult.success, sessionId: state.claudeResult.sessionId, conversationId: state.claudeResult.conversationId, executionTime: state.claudeResult.executionTime },
            historyMetadata: {
                sessionId: state.claudeResult.sessionId,
                conversationId: state.claudeResult.conversationId,
                model: state.claudeResult.model,
                tokenUsage: state.claudeResult.tokenUsage,
                computeUsage: state.claudeResult.computeUsage
            }
        });

        await verifyAutomaticCiPublication(context, publication);
        const postResult = await handlePostExecution(
            { state, job, taskId, stateManager, context: { ...context, publication }, unprocessedReviewComments: selectedReviewComments, llm, redisClient, prProcessingLockKey: lockKey, prProcessingLockToken: lockToken, visualPreviewSettings, linkedIssue: linkedIssueResult.linkedIssue,
                reportsBlockers: workflowReportsBlockers(repositoryWorkflow), review: repositoryWorkflow?.config.review },
            taskUrl,
        );

        const stopped = await stopOriginalPRReviewCycle({
            ref: context, continuation: publication.continuation, commandMode: job.data.commandMode,
            ultrafix: Boolean(job.data.ultrafixMeta), redis: redisClient, octokit,
        });
        if (!stopped) await handleUltrafixContinuation('fix', { job, stateManager, taskId, redisClient, repoOwner, repoName, pullRequestNumber, correlatedLogger, correlationId, blocked: postResult.blocked, publishedFixCommit: postResult.commitHash, declinedFindings: postResult.declinedFindings, unresolvedFindings: postResult.unresolvedFindings });
        await publication.finishCompletion();
        // The owed commit, push and completion comment are published; the handoff
        // is retained at cleanup_pending until worktree cleanup frees the branch.
        await markExecutionHandoffCleanupPending(state, correlatedLogger);

        return { ...followUpJobStatus(postResult), commit: postResult.commitHash, pullRequestNumber, claudeResult: { success: state.claudeResult.success } };
    });
}

/**
 * The job result status of a follow-up that reached its completion comment. A
 * blocked run already ended its task with terminal reason `blocked`; its job
 * completes normally and is flagged.
 */
function followUpJobStatus(result: { partial: boolean; blocked?: boolean }): { status: 'partial' | 'complete'; blocked?: true } {
    if (result.blocked) return { status: 'complete', blocked: true };
    return { status: result.partial ? 'partial' : 'complete' };
}

// Follow-ups, /fix, ultrafix cycles and reviews run, and record how they end, under their spend cap.
export const processPullRequestCommentJob = (job: Job<CommentJobData>): Promise<JobResult> =>
    job.data.automaticCiCooldown && !automaticCiBatchHandle(job, '', '')
        ? Promise.resolve({ status: 'skipped', reason: 'automatic_ci_batch_not_verified' })
        : deferRepositoryWorkflowJob(job, () => withRunCostCap(pullRequestRunCostCapTarget(job), () => processAdmittedPRCommentJob(job)));

/** Rehydrate the authoritative role pair even for a delayed or retried step. */
async function strictLoopInactive(job: Job<CommentJobData>, redis: typeof redisClient): Promise<boolean> {
    const meta = job.data.ultrafixMeta;
    if (!meta?.independent) return false;
    const { repoOwner: owner, repoName: repo, pullRequestNumber: pr } = job.data;
    const owned = await (await import('./ultrafixOrchestrationService.js')).loadOwnedState(redis, { owner, repo, pr }, meta.workEpoch ?? 0);
    if (!owned?.active) return true;
    meta.pins = owned.pins; // The durable loop, not a delayed job payload, owns the role identities.
    await (await import('./ultrafixPins.js')).validateStrictStep(meta);
    return false;
}

async function runLockedCommentCommand(params: ExecuteProcessingParams & { context: Awaited<ReturnType<typeof initializePRJobContext>> }, executionSignal: AbortSignal): Promise<JobResult> {
    if (params.job.data.commandMode === 'review') return runReviewCommandMode(params, executionSignal);
    if (params.job.data.commandMode === 'validate') {
        const { executeValidationProcessing } = await import('./prCommentValidateJob.js');
        return runWithExecutionAbortSignal(executionSignal, () => executeValidationProcessing({ ...params, redisClient, validatePRAndComments }), hashTaskAttemptToken(params.lockToken));
    }
    return runWithExecutionAbortSignal(executionSignal, () => executeProcessing(params, executionSignal), hashTaskAttemptToken(params.lockToken));
}

async function runReviewCommandMode(
    params: ExecuteProcessingParams & { context: Awaited<ReturnType<typeof initializePRJobContext>> },
    executionSignal: AbortSignal,
): Promise<JobResult> {
    const { job, context, taskId, stateManager, llm, state, lockKey, lockToken } = params;
    // Recovery can advance the continuation HEAD; gate its checks only after publication completes.
    const ultrafixDeferral = await shouldDeferUltrafixReview(job, redisClient, context.correlatedLogger);
    if (ultrafixDeferral) {
        await restorePendingComments(context.pickedUpComments, { ...context, redisClient });
        await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, ultrafixReviewDeferralUpdate(ultrafixDeferral));
        return { status: 'deferred', reason: 'ultrafix_waiting_for_exact_head_checks' };
    }
    return runWithExecutionAbortSignal(executionSignal, () => executeReviewProcessing({
        job, context, llm, taskId, stateManager, state, redisClient, validatePRAndComments,
        isCurrentPRLease: () => isCurrentPRProcessingLock(redisClient, { lockKey, lockToken, signal: executionSignal }),
    }), hashTaskAttemptToken(lockToken));
}

async function processAdmittedPRCommentJob(job: Job<CommentJobData>): Promise<JobResult> {
    const context = await initializePRJobContext(job);
    return processInitializedPRCommentJob(job, context);
}

async function processInitializedPRCommentJob(job: Job<CommentJobData>, context: Awaited<ReturnType<typeof initializePRJobContext>>): Promise<JobResult> {
    const { pullRequestNumber, repoOwner, repoName, correlationId, correlatedLogger, isBatchJob, commentsToProcess, jobBranchName, llm } = context;
    correlatedLogger.info({ pullRequestNumber, branchName: jobBranchName, llm, isBatchJob, commentsCount: commentsToProcess.length }, `Processing PR comment${isBatchJob ? 's batch' : ''} job...`);
    if (await restorePendingCommentsIfUltrafixJobSuperseded(job, { repoOwner, repoName, pullRequestNumber, redisClient }, context.pickedUpComments, context.originalUltrafixMeta)) return { status: 'cancelled', reason: 'ultrafix_superseded' };

    // PR labels and review settings are resolved later. Do not record a default as execution evidence.
    const modelName = llm ? await resolvePRCommentModelName(llm, correlatedLogger) : null;

    const taskId = job.id || `pr-comment-${pullRequestNumber}-${Date.now()}`;
    const stateManager = getStateManager();
    if (await waitingForUltrafixPredecessor(job.data, job.id, async id => (await import('@propr/core')).issueQueue.getJobState(id))) {
        return handlePRCommentLockContention({ job, taskId, stateManager, redisClient, pickedUpComments: context.pickedUpComments, correlatedLogger });
    }
    // Requests on either PR share the source lease so they cannot implement in parallel.
    const octokit = await getAuthenticatedOctokit();
    const resolveLockKey = async () => {
        const continuation = await findPRContinuation(context, octokit);
        return `lock:pr:${repoOwner}:${repoName}:${continuation?.source_pr ?? pullRequestNumber}`;
    };
    const initialLockKey = await resolveLockKey();
    const lockToken = await persistPRProcessingLockToken(job.data, correlationId, () => job.updateData(job.data));

    const lockKey = await acquireCurrentPRProcessingLock(redisClient, {
        lockKey: initialLockKey, lockToken, correlationId,
        onContended: contendedKey => correlatedLogger.info({ lockKey: contendedKey }, 'PR is currently being processed by another execution. Rescheduling...'),
    }, resolveLockKey);
    if (!lockKey) return handlePRCommentLockContention({ job, taskId, stateManager, redisClient, pickedUpComments: context.pickedUpComments, correlatedLogger });

    const executionController = new AbortController();
    let stopLockHeartbeat: (() => Promise<void>) | undefined;
    // Cleanup and the closed-PR gate can release early. The outer finally
    // covers all other exits and retries release if it threw.
    let releaseFinished = false;
    const releaseLock = async () => {
        if (releaseFinished) return false;
        let released: boolean;
        try {
            await stopLockHeartbeat?.();
        } finally {
            released = await releasePRProcessingLock(redisClient, lockKey, lockToken);
            releaseFinished = true;
        }
        return released;
    };
    try {
        stopLockHeartbeat = startPRProcessingLockHeartbeat({
            redisClient, lockKey, lockToken,
            onLockLost: () => { correlatedLogger.error({ lockKey }, 'Lost PR processing lock while execution is still running'); executionController.abort(new Error('PR processing lock was lost during execution')); },
            onError: error => correlatedLogger.warn({ lockKey, error: (error as Error).message }, 'Failed to renew PR processing lock'),
        });
        return await processLockedPRCommentJob(job, context, {
            taskId, stateManager, octokit, modelName, lockKey, lockToken, releaseLock, executionSignal: executionController.signal,
        });
    } finally {
        await releaseLock();
    }
}

async function processLockedPRCommentJob(
    job: Job<CommentJobData>,
    context: Awaited<ReturnType<typeof initializePRJobContext>>,
    lease: {
        taskId: string;
        stateManager: ReturnType<typeof getStateManager>;
        octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
        modelName: string | null;
        lockKey: string;
        lockToken: string;
        releaseLock: () => Promise<boolean>;
        executionSignal: AbortSignal;
    },
): Promise<JobResult> {
    const { taskId, stateManager, octokit, modelName, lockKey, lockToken, releaseLock, executionSignal } = lease;
    const { pullRequestNumber, repoOwner, repoName, correlationId, correlatedLogger, commentsToProcess } = context;
    let { llm } = context;
    let launchRuntimeUnknown = false;
    const batch = automaticCiBatchHandle(job, lockKey, lockToken);
    const recovery = await evaluatePRCommentPreExecutionRecovery({
        job, taskId, stateManager, redisClient, pickedUpComments: context.pickedUpComments, correlatedLogger,
        keepQueueIdentity: Boolean(batch),
        getRuntime: async () => {
            const { resolvePRCommentRuntime } = await import('./prCommentAgentUtils.js');
            try {
                return await resolvePRCommentRuntime(llm, correlatedLogger);
            } catch (error) {
                if (!llm || !await isUnresolvedPRCommentModel(error)) throw error;
                // Do not resurrect stale queued label data if GitHub removed it. A surviving /use or /switch
                // still chooses its own model, and a live label is read again in validatePRAndComments.
                if (context.llmWithoutOverride === llm) context.llmWithoutOverride = null;
                context.llm = llm = null;
                launchRuntimeUnknown = true;
                return null;
            }
        },
    });
    const ciSpool = batch ? new (await import('@propr/core')).AutomaticCiCooldownSpool(redisClient) : undefined;
    if (recovery.result) {
        if (batch && ciSpool && recovery.preexistingState?.state === TaskStates.CANCELLED) await ciSpool.settleHandoff(batch.scope, batch.lease);
        return recovery.result;
    }
    const { preexistingState } = recovery;
    executionSignal.throwIfAborted();

    const unverifiedPriorAttempt = launchRuntimeUnknown && await hasUnverifiedPRCommentAttempt({
        job, taskId, preexistingState, ...context,
    });
    // A recoverable predecessor's interrupted publication is finished under this
    // same PR lease before any new worktree is prepared; a still-live or
    // unverifiable predecessor reschedules this writer instead of racing it.
    const releasedCancelledClaims = batch ? new Set<number>() : undefined;
    // The gate filters the working copy, not the queued input. Keep all queued
    // CI IDs for excluding raw reports from the later discussion block.
    const queuedCiIds = batch ? (job.data.comments ?? []).map(comment => comment.id) : [];
    const predecessorGate = await gatePredecessorHandoff({
        job, ref: { repoOwner, repoName, pullRequestNumber }, taskId, stateManager, redisClient,
        pickedUpComments: context.pickedUpComments, commentsToProcess, releasedCancelledClaims, lockKey, lockToken, correlatedLogger, releaseLock, executionSignal,
        pullRequestClosure: () => readPullRequestClosure(octokit as unknown as HandoffOctokit, repoOwner, repoName, pullRequestNumber),
    });
    if (predecessorGate) {
        if (predecessorGate.reason === 'cancelled_pr_closed') {
            await createPRCommentTaskStateIfMissing({ job, taskId, stateManager, preexistingState, modelName, correlatedLogger });
            await stateManager.markTaskCancelled(taskId, 'system', { reason: formatTaskTerminalReason('cancelled_pr_closed'), terminalReason: 'cancelled_pr_closed' });
        }
        return predecessorGate;
    }
    executionSignal.throwIfAborted();

    const settleStartup = async (): Promise<JobResult | undefined> => {
        if (!job.data.ultrafixMeta || !job.data.ultrafixPredecessorIds) return;
        if (!await reselectUltrafixStartup(job.data, redisClient, correlatedLogger, () => fetchAllComments(octokit, repoOwner, repoName, pullRequestNumber))) {
            await restorePendingComments(context.pickedUpComments, { ...context, redisClient });
            await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, { reason: 'Ultrafix startup superseded' });
            return { status: 'cancelled', reason: 'ultrafix_superseded' };
        }
        context.jobRequest = { ...context.jobRequest, commandMode: job.data.commandMode };
        await job.updateData(job.data);
        // This is the first non-provisional routing evidence, including for a review
        // that is immediately deferred for CI before its normal processing event.
        await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, { reason: 'Ultrafix selected the initial step after earlier PR work', historyMetadata: { commandMode: job.data.commandMode } });
    };

    // Pending pickup can replace the command, and the awaited predecessor gate
    // can remove released claims. Validate only the surviving resource proof
    // before any capacity check or physical execution; cached scopes confer no authority.
    job.data.agentAdmissionParent = parentScopeFromCommentJob(job.data, commentsToProcess);
    return runWithAgentAdmissionParent(job.data.agentAdmissionParent, async () => {
        let capacityRefused = false;
        let batchActive = false;
        let delayedInPlace = false;
        let executionFailed = false;
        // Never put durable overlay IDs into generic retry/capacity ownership.
        let ordinaryComments = commentsToProcess;
        const state: ProcessingState = { octokit: null, localRepoPath: undefined, worktreeInfo: undefined, claudeResult: null, authorsText: '', unprocessedComments: [], startingWorkComment: null };

        const settleBatch = async () => {
            if (batch && ciSpool) await ciSpool.settleHandoff(batch.scope, batch.lease);
        };
        const prepareExecution = async (): Promise<JobResult | undefined> => {
            if (batch?.descriptor.role !== 'fallback') {
                await createPRCommentTaskStateIfMissing({ job, taskId, stateManager, preexistingState, modelName, correlatedLogger });
            }
            const reason = await preventWithdrawnJob(job);
            if (reason) {
                await settleBatch();
                return { status: 'cancelled', reason };
            }
            // Cancellation and withdrawn intent are settled above; only then may the queue's
            // own retry of a recorded failed attempt make the same task active again.
            await resumeAutomaticPRCommentRetry({ job, taskId, stateManager, correlatedLogger });
            // Re-read under the shared lease: implementation may have adopted while queued.
            state.octokit = octokit;
            let recoveredUnrelatedPublication = false;
            const onUnrelatedCompletionWithDeferredInputs = batch?.descriptor.role === 'fallback'
                ? () => { recoveredUnrelatedPublication = true; } : undefined;
            const recovered = await runWithExecutionAbortSignal(executionSignal,
                () => recoverPendingPublication({ job, context, llm, taskId, stateManager, state, lockKey, lockToken,
                    onUnrelatedCompletionWithDeferredInputs }, redisClient), hashTaskAttemptToken(lockToken));
            if (recoveredUnrelatedPublication) {
                // Clean up the older task's worktree before re-entering, without
                // completing, replacing, or transferring the current fallback.
                capacityRefused = true;
                return delayAutomaticCiJob(job, Date.now() + 1_000).catch((error: unknown) => {
                    delayedInPlace = error instanceof DelayedError;
                    throw error;
                });
            }
            if (recovered) {
                if (state.unprocessedComments.some(comment => comment.automaticCiExact || comment.automaticCiOverlay)
                    && ['complete', 'partial'].includes(recovered.status)) await settleBatch();
                return batch ? { ...recovered, automaticCiRecoveredPublication: true } : recovered;
            }
            ordinaryComments = context.commentsToProcess;
            assertVerifiedPRCommentAttempt(unverifiedPriorAttempt, commentsToProcess);
            const stopped = await stopOriginalPRReviewCycle({
                ref: context, continuation: await findPRContinuation(context), commandMode: job.data.commandMode,
                ultrafix: Boolean(job.data.ultrafixMeta), redis: redisClient, octokit: state.octokit,
            });
            if (stopped) {
                await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, { reason: stopped, historyMetadata: stoppedReviewRecap(stopped) });
                return { status: 'skipped', reason: 'review_moved_to_continuation', pullRequestNumber };
            }
            const inactive = await strictLoopInactive(job, redisClient);
            if (inactive) {
                await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, { reason: 'Strict Ultrafix loop is no longer active' });
                return { status: 'skipped', reason: 'strict_ultrafix_no_longer_active', pullRequestNumber };
            }
            const superseded = await settleStartup();
            if (superseded) return superseded;
        };
        const activateBatch = async (): Promise<JobResult | undefined> => {
            if (!batch?.descriptor.expectedHeadSha || !ciSpool) return;
            const { issueQueue } = await import('@propr/core');
            const { createAutomaticCiVerifier, collectAutomaticCiInputs } = await import('./prAutomaticCiEvidence.js');
            const verifier = createAutomaticCiVerifier(octokit, batch.descriptor.expectedHeadSha);
            const activation = await activateAutomaticCiBatch({
                handle: batch, spool: ciSpool,
                readPrimary: handle => inspectAutomaticCiPrimary(handle,
                    async id => await issueQueue.getJob(id) as Job<CommentJobData> | undefined,
                    id => stateManager.getTaskState(id)),
                verify: verifier.verifyOverlay, releasedCancelledClaims,
                checkActive: async () => {
                    const currentState = await stateManager.getTaskState(taskId);
                    return currentState?.state !== TaskStates.CANCELLED && currentState?.state !== TaskStates.COMPLETED
                        && currentState?.state !== TaskStates.FAILED && await isCurrentPRProcessingLock(redisClient, { lockKey, lockToken, signal: executionSignal });
                },
            });
            if (activation.status === 'wait') {
                capacityRefused = true;
                await delayAutomaticCiJob(job, activation.when);
            }
            if (activation.status === 'missing') {
                // A primary is queued before best-effort registration. If that
                // registration failed, the original exact evidence still owes a
                // retry. Never run unpinned or invent evidence for later reports.
                if (await verifyFreshMissingCollector(job.timestamp)) {
                    const original = await collectAutomaticCiInputs({
                        scope: batch.scope, ordinaryComments, activation: { overlay: [] }, verifier,
                    });
                    if (original?.comments.length && original.headSha) {
                        correlatedLogger.warn({ taskId }, 'CI collector unavailable; verifying only the original delayed CI reports');
                        context.automaticCiHead = original.headSha;
                        context.automaticCiCohortIds = automaticCiDiscussionCohort(queuedCiIds, releasedCancelledClaims);
                        context.automaticCiIds = new Set(original.comments.map(comment => comment.id));
                        context.commentsToProcess = original.comments;
                        state.automaticCiRoute = batch.descriptor.route;
                        return;
                    }
                    if (ordinaryComments.length && original?.comments.length === 0) {
                        // Every queued original was checked and is obsolete. There is no work to recover.
                        capacityRefused = true;
                        return { status: 'skipped', reason: 'automatic_ci_reports_obsolete', pullRequestNumber };
                    }
                    if (!original) {
                        capacityRefused = true;
                        await delayAutomaticCiJob(job, Date.now() + 60_000);
                    }
                }
                capacityRefused = true;
                const reason = 'Automatic CI retry could not verify current reports; no reports were run.';
                await stateManager.updateTaskState(taskId, TaskStates.FAILED, { reason });
                return { status: 'failed', reason: 'automatic_ci_receipts_unavailable', pullRequestNumber };
            }
            if (activation.status === 'expired') return finishExpiredBatch(batch, ciSpool);
            if (activation.status === 'skip') {
                capacityRefused = true;
                return { status: 'skipped', reason: 'automatic_ci_batch_not_owned_or_empty' };
            }
            if (activation.status === 'ready') {
                batchActive = true;
                context.automaticCiCohortIds = automaticCiDiscussionCohort(queuedCiIds, releasedCancelledClaims, activation.cohortIds);
                state.automaticCiRoute = batch.descriptor.route;
                const combined = await collectAutomaticCiInputs({ scope: batch.scope, ordinaryComments, activation, verifier });
                if (!combined) {
                    capacityRefused = true;
                    await delayAutomaticCiJob(job, Date.now() + 60_000);
                    return;
                }
                context.automaticCiHead = combined.headSha;
                context.commentsToProcess = combined.comments;
                context.automaticCiIds = new Set(combined.comments.map(comment => comment.id));
                if (batch.descriptor.role === 'fallback') {
                    await createPRCommentTaskStateIfMissing({ job, taskId, stateManager, preexistingState, modelName, correlatedLogger });
                }
            }
        };
        const failJob = (failure: Error, terminalFailure?: JobErrorOptions['terminalFailure']) => handleJobError(failure, job, { ...(terminalFailure ? { terminalFailure } : {}), pullRequestNumber, repoOwner, repoName, authorsText: state.authorsText, unprocessedComments: state.unprocessedComments, octokit: state.octokit, startingWorkComment: state.startingWorkComment, claudeResult: state.claudeResult, correlationId, correlatedLogger, stateManager, taskId, retryComments: ordinaryComments, ...{ effectiveModel: state.effectiveFollowupModel }, publicationStatus: state.publication?.status, followupHandoff: state.followupHandoff, checkpointUsageLimitRetry: stage => checkpointExecutionHandoffUsageLimitRetry(state, stage, correlatedLogger) });
        const capacityOrUnavailablePin = async (error: unknown): Promise<JobResult | undefined> => {
            if ((error as Error).name === 'UnavailableUltrafixPin') {
                const reason = (error as Error).message;
                await (await import('./ultrafixPinFailure.js')).finishUnavailablePin(job, redisClient, correlatedLogger, reason);
                await failJob(error as Error);
                return { status: 'failed', reason, pullRequestNumber };
            }
            if (error instanceof RepositoryWorkflowCapacityError) {
                capacityRefused = true;
                // The delayed job keeps the claimed comments, command context and policy; store them before releasing
                // the PR lock. On failure the queue retry owns the comments, but this attempt must not stay pending.
                await persistRepositoryWorkflowDeferral({ job, workflow: state.repositoryWorkflow, baseBranch: state.repositoryWorkflowBaseBranch,
                    extraData: { comments: ordinaryComments }, stateManager, taskId, correlatedLogger,
                    onPersistFailure: async persistError => { await restorePendingComments(context.pickedUpComments, { ...context, redisClient }); await failJob(persistError); } });
                throw error;
            }
            if (isAgentCapacityRefusal(error)) {
                capacityRefused = true;
                // Same as a repository refusal: the delayed job keeps the claimed comments and holds no PR lock while it waits.
                await persistAgentCapacityDeferral({ job, error, extraData: { comments: ordinaryComments }, stateManager, taskId, correlatedLogger,
                    onPersistFailure: async persistError => { await restorePendingComments(context.pickedUpComments, { ...context, redisClient }); await failJob(persistError); } });
                throw error;
            }
        };
        const assertExpiryOwnership = async () => {
            if (state.followupHandoffOwnershipLost || executionSignal.aborted) loseFollowupHandoffOwnership(state, 'automatic_ci_expiry_owner_lost');
            if (state.followupHandoff) await assertFollowupHandoffOwnsPublication(state, redisClient, lockKey, lockToken);
            else {
                // On redelivery, the predecessor gate may already have
                // settled the old handoff. Never assume an unbound standing
                // row (even for this task ID) belongs to this writer.
                const prior = await loadFollowupHandoff({}, { repository: handoffRepositoryKey(repoOwner, repoName), pull_request: pullRequestNumber });
                if (prior?.status === HANDOFF_ACTIVE || prior?.status === HANDOFF_AWAITING_OPERATOR) {
                    loseFollowupHandoffOwnership(state, 'automatic_ci_expiry_unbound_handoff');
                }
                if (!await isCurrentPRProcessingLock(redisClient, { lockKey, lockToken, signal: executionSignal })) {
                    loseFollowupHandoffOwnership(state, 'automatic_ci_expiry_pr_lease_lost');
                }
            }
            if (executionSignal.aborted) loseFollowupHandoffOwnership(state, 'automatic_ci_expiry_owner_lost');
        };
        const relinquishExpiredBatch = (error: unknown): JobResult => {
            state.followupHandoff = null;
            state.followupHandoffOwnershipLost = true;
            const relinquished = error instanceof FollowupHandoffOwnershipLostError ? error
                : new FollowupHandoffOwnershipLostError('automatic_ci_expiry_disposition_unverified', error);
            return stopAfterHandoffOwnershipLoss(relinquished, correlatedLogger);
        };
        const retryExpiredDiagnostic = async (handle: NonNullable<typeof batch>, spool: NonNullable<typeof ciSpool>, error: unknown): Promise<JobResult> => {
            if (error instanceof FollowupHandoffOwnershipLostError) return relinquishExpiredBatch(error);
            try {
                // No retry is needed if the state CAS actually committed but
                // its acknowledgement was lost. Reconciliation can replay the
                // authoritative Redis terminal state without another notice.
                const current = await stateManager.getTaskState(taskId).catch(() => undefined);
                if (current && [TaskStates.FAILED, TaskStates.CANCELLED, TaskStates.COMPLETED].some(terminal => terminal === current.state)) {
                    return relinquishExpiredBatch(error);
                }
                const token = job.token;
                const queueQualifiedName = job.queueQualifiedName;
                if (!token) return relinquishExpiredBatch(new FollowupHandoffOwnershipLostError('automatic_ci_expiry_retry_unverified', error));
                const moveClosedDelivery = async (retry: boolean): Promise<number | undefined> => {
                    // A first move that threw may already have removed the
                    // BullMQ lock and delayed the delivery. Only the exact
                    // still-active token authorizes one new attempt; the
                    // PR lease alone does not establish that fact.
                    if (retry && !await provesActiveAutomaticCiDelivery(job, { jobId: handle.lease.jobId, token, queueQualifiedName }, executionSignal)) {
                        throw new FollowupHandoffOwnershipLostError('automatic_ci_expiry_move_unverified', error);
                    }
                    await assertExpiryOwnership();
                    const closed = await spool.readHandoff(handle.scope, handle.lease);
                    const when = Date.now() + 60_000;
                    // This is a diagnostic-only retry of an irreversible refusal,
                    // not an extension of the collector or an agent retry. Use
                    // the ledger's durable absolute expiry as well as the
                    // original job horizon, and never manufacture a successor.
                    if (closed.status !== 'closed' || !Number.isSafeInteger(closed.expiresAt)) {
                        throw new FollowupHandoffOwnershipLostError('automatic_ci_expiry_retry_unverified', error);
                    }
                    if (when >= closed.expiresAt || !await verifyFreshMissingCollector(job.timestamp, when)) {
                        correlatedLogger.warn({ taskId }, 'Automatic CI terminal diagnostic remains unconfirmed at the collector deadline; review the retained task or handoff');
                        throw new FollowupHandoffOwnershipLostError('automatic_ci_expiry_diagnostic_deadline', error);
                    }
                    // A Stop or another terminal result may have landed during
                    // marker/deadline verification. It needs no diagnostic wake.
                    // An additional move also requires a positively current task.
                    const latest = retry ? await stateManager.getTaskState(taskId) : await stateManager.getTaskState(taskId).catch(() => undefined);
                    if ((retry && !latest) || (latest && [TaskStates.FAILED, TaskStates.CANCELLED, TaskStates.COMPLETED].some(terminal => terminal === latest.state))) return;
                    await assertExpiryOwnership();
                    if (retry && (job.id !== handle.lease.jobId || job.token !== token || job.queueQualifiedName !== queueQualifiedName || Date.now() >= when)) {
                        throw new FollowupHandoffOwnershipLostError('automatic_ci_expiry_move_unverified', error);
                    }
                    try { await job.moveToDelayed(when, token); }
                    catch (moveError) {
                        if (!retry) return moveClosedDelivery(true);
                        correlatedLogger.warn({ taskId }, 'Automatic CI terminal diagnostic delay remains unconfirmed; review the retained task or handoff');
                        throw new FollowupHandoffOwnershipLostError('automatic_ci_expiry_move_unconfirmed', moveError);
                    }
                    return when;
                };
                const when = await moveClosedDelivery(false);
                if (when === undefined) return relinquishExpiredBatch(error);
                delayedInPlace = true;
                // Retain any unpublished material for handoff recovery; this
                // diagnostic retry has no authority to release that branch.
                state.followupHandoff = null;
                state.worktreeInfo = undefined;
                state.localRepoPath = undefined;
                correlatedLogger.warn({ taskId, when }, 'Automatic CI terminal diagnostic unconfirmed; retrying only the closed delivery');
                throw new DelayedError();
            } catch (retryError) {
                if (retryError instanceof DelayedError) throw retryError;
                return relinquishExpiredBatch(retryError);
            }
        };
        const finishExpiredBatch = async (handle: NonNullable<typeof batch>, spool: NonNullable<typeof ciSpool>): Promise<JobResult> => {
            // The sealed ledger explicitly refused this further delay. Prove
            // our durable handoff and fence the task CAS, rather than let a
            // stale writer report a terminal failure for its successor.
            capacityRefused = true;
            try {
                await assertExpiryOwnership();
                const expiry = new Error('Automatic CI batch cannot retain the requested cooldown within its original collector window; no additional run was scheduled.');
                await failJob(expiry, { assertOwnership: assertExpiryOwnership, lease: { key: lockKey, token: lockToken } });
                const finalState = await stateManager.getTaskState(taskId);
                await assertExpiryOwnership();
                if (!finalState || ![TaskStates.FAILED, TaskStates.CANCELLED, TaskStates.COMPLETED].some(terminal => terminal === finalState.state)) {
                    throw new Error('Automatic CI batch expiry could not verify its terminal task state');
                }
                const settled = await spool.settleHandoff(handle.scope, handle.lease);
                if (settled.status === 'lease-lost') loseFollowupHandoffOwnership(state, 'automatic_ci_expiry_spool_lease_lost');
                if (settled.status !== 'terminal') throw new Error('Could not settle expired automatic CI batch ownership');
                // The spool is terminal. Only its still-current writer may
                // settle the known publication handoff; no unbound task-ID
                // lookup may retire a same-task successor's incarnation.
                await assertExpiryOwnership();
                if (state.followupHandoff) {
                    await settleExecutionHandoffAfterError({ ref: context, taskId, error: expiry,
                        cancelledState: finalState, cancelledStateName: TaskStates.CANCELLED, correlatedLogger,
                        ownership: { expected: state.followupHandoff, assertCurrent: assertExpiryOwnership } });
                }
                if (finalState.state === TaskStates.CANCELLED) return { status: 'cancelled', reason: finalState.terminalReason };
                if (finalState.state === TaskStates.COMPLETED) return { status: 'skipped', reason: 'automatic_ci_batch_not_owned_or_empty' };
                return { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber };
            } catch (error) {
                return retryExpiredDiagnostic(handle, spool, error);
            }
        };
        const delayActiveBatch = async (error: unknown): Promise<JobResult | undefined> => {
            if (!batch || !ciSpool || (!batchActive && !context.automaticCiHead) || !isAutomaticCiDeferralError(error)) return;
            const current = await stateManager.getTaskState(taskId);
            if (current?.state === TaskStates.CANCELLED) {
                await settleBatch();
                return { status: 'cancelled', reason: current.terminalReason };
            }
            // Persist the same-ID retry intent before releasing the real PR lease.
            // No generic queue successor receives the overlay or an inherited descriptor.
            if (!job.token) throw new Error('Automatic CI quota deferral requires the active queue token');
            const now = Date.now();
            const reset = (error as { resetTimestamp?: number }).resetTimestamp;
            const wakeAt = error instanceof AutomaticCiRouteChanged ? now + 60_000 : Math.max(now + 60_000,
                (reset && Number.isFinite(reset) ? reset * 1_000 : now + 60 * 60_000) + 5 * 60_000);
            if (error instanceof AutomaticCiRouteChanged) correlatedLogger.info({ taskId }, error.message);
            if (batchActive) {
                if (await retainAutomaticCiQuotaDelay(ciSpool, batch, wakeAt) === 'closed') {
                    return finishExpiredBatch(batch, ciSpool);
                }
            } else if (!await verifyFreshMissingCollector(job.timestamp, wakeAt)) {
                capacityRefused = true;
                const reason = 'Automatic CI retry reached its verification deadline; no additional run was scheduled.';
                await stateManager.updateTaskState(taskId, TaskStates.FAILED, { reason });
                return { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber };
            }
            await checkpointExecutionHandoffUsageLimitRetry(state, 'scheduling', correlatedLogger);
            const latest = await stateManager.getTaskState(taskId);
            if (latest?.state === TaskStates.CANCELLED) {
                await settleBatch();
                return { status: 'cancelled', reason: latest.terminalReason };
            }
            executionSignal.throwIfAborted();
            await job.moveToDelayed(wakeAt, job.token);
            delayedInPlace = true;
            capacityRefused = true;
            try {
                await checkpointExecutionHandoffUsageLimitRetry(state, 'scheduled', correlatedLogger);
                await settleExecutionHandoffAfterError({ ref: context, taskId, error,
                    cancelledState: latest, cancelledStateName: TaskStates.CANCELLED, correlatedLogger });
            } catch {
                // Queue accepted the delay. If the checkpoint could not
                // confirm, recovery owns the existing ambiguous handoff.
                correlatedLogger.warn({ taskId }, 'Automatic CI quota retry was delayed but its handoff checkpoint is unconfirmed');
            }
            throw new DelayedError();
        };
        const handleAttemptFailure = async (error: unknown): Promise<JobResult> => {
            if (error instanceof DelayedError) throw error;
            rethrowPRCommentModelAdmissionError(error);
            // A recovery adopted this handoff: the successor now owns the starting
            // comment, the task's terminal state and the handoff settlement, so
            // neither failure publication nor settlement may run for this writer.
            if (state.followupHandoffOwnershipLost) return stopAfterHandoffOwnershipLoss(error as Error, correlatedLogger);
            const refused = await capacityOrUnavailablePin(error);
            if (refused) return refused;
            const cancelled = await delayActiveBatch(error);
            if (cancelled) return cancelled;
            try {
                await failJob(error as Error);
            } catch (failError) {
                // A takeover observed inside the error handler (the usage-limit
                // retry's confirmation) stops publication and settlement alike.
                if (failError instanceof FollowupHandoffOwnershipLostError) return stopAfterHandoffOwnershipLoss(failError, correlatedLogger);
                throw failError;
            }
            if (state.followupHandoffOwnershipLost) return stopAfterHandoffOwnershipLoss(error as Error, correlatedLogger);
            // Don't re-throw for user cancellations (not an error, just cancelled)
            const cancelledState = await stateManager.getTaskState(taskId);
            // The handled failure delivered the owed comment and terminal state, so the
            // handoff retires; a cancellation instead holds it for an operator decision.
            // A usage-limit retry whose ownership checkpoint failed throws above and
            // never reaches this settlement: the handoff keeps the claim for recovery.
            await settleExecutionHandoffAfterError({
                ref: { repoOwner, repoName, pullRequestNumber }, taskId, error: error as Error,
                cancelledState, cancelledStateName: TaskStates.CANCELLED, correlatedLogger,
            });
            if (cancelledState?.state === TaskStates.CANCELLED) {
                if (batchActive) await settleBatch();
                return { status: 'cancelled', reason: cancelledState.terminalReason };
            }
            if (error instanceof AutomaticCiHeadChanged) {
                await settleBatch();
                return { status: 'skipped', reason: 'automatic_ci_head_changed', pullRequestNumber };
            }
            if ((error as Error).message?.includes('aborted by user')) return { status: 'cancelled', reason: 'cancelled_by_user' };
            if (!(error instanceof UsageLimitError)) throw nonRetryableRepositoryWorkflowError(error);
            return { status: 'requeued', reason: 'usage_limit' };
        };
        const finishAttempt = async () => {
            await cleanupJob({ releaseLock, stateManager, lockKey, lockToken, taskId, octokit: state.octokit ?? undefined, localRepoPath: state.localRepoPath, worktreeInfo: writerOwnedWorktree(state), disposableWorktree: state.disposableWorktree, repoOwner, repoName, pullRequestNumber, jobBranchName: context.jobBranchName, jobLlm: context.llm, jobUserId: job.data.userId, jobReasoningLevel: job.data.reasoningLevel, correlatedLogger, redisClient, skipPendingCommentFollowup: capacityRefused, success: !executionFailed });
            // Only now is branch release provable; the handoff retires against that
            // evidence, or stays at cleanup_pending for recovery to release it.
            await retireExecutionHandoffAfterCleanup(state, correlatedLogger);
        };
        try {
            const stopped = await prepareExecution();
            if (stopped) return stopped;
            const inactiveBatch = await activateBatch();
            if (inactiveBatch) return inactiveBatch;
            const result = await runLockedCommentCommand({ job, context, llm, taskId, stateManager, state, lockKey, lockToken }, executionSignal);
            if (batchActive) await settleBatch();
            return result;
        } catch (error) {
            executionFailed = !(error instanceof DelayedError);
            return await handleAttemptFailure(error);
        } finally {
            // BullMQ must see DelayedError after an accepted move, even if an
            // unrelated cleanup failure leaves the existing handoff recoverable.
            if (delayedInPlace) {
                await finishAttempt().catch(() => correlatedLogger.warn({ taskId }, 'Delayed automatic CI attempt needs cleanup recovery'));
            } else await finishAttempt();
        }
    });
}
