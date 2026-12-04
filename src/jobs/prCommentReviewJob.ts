import { formatGitHubActor, formatTaskTerminalReason } from '@propr/shared';
import type { Logger } from 'pino';
import type { Job } from 'bullmq';
import { AgentRegistry, getActiveRunCostGuard, getAuthenticatedOctokit, getBotUsername, getModelName, RepositoryWorkflowPolicyError, epicReviewScoreProgress, resolveEpicReviewContext, retryConfigs, TaskStates, withRetry } from '@propr/core';
import { prepareRepositoryWorkflow } from './repositoryWorkflow.js';
import { runWithNetworkPolicy } from './networkEgress.js';
import { applyWorkflowCostCap } from './runCostCap.js';
import type { ResolvedRepositoryWorkflow, WorkerStateManager, WorktreeInfo } from '@propr/core';
import type { CommentJobData, ReviewScoreEpicProgress, UnprocessedComment } from '@propr/core';
import { resolvePrReasoningLevelOverride, updateTaskTitleForPR } from './prCommentJobHelpers.js';
import { buildCombinedComment, fetchOriginalContributionDiscussion } from './prCommentJobUtils.js';
import { fetchReviewContext, type PRData } from './reviewContextHelpers.js';
import { ReviewTokenStatsCache } from './reviewTokenEstimator.js';
import { pullRequestHeadRepository, resolvePullRequestGitTarget } from './prGitTarget.js';
import { prepareRelatedReviewContext } from './reviewContextScout.js';
import { loadReviewRuntimeSettings } from './reviewRuntimeSettings.js';
import { getNextAuthenticatedReviewRecordNumbers } from './reviewCommentFormatter.js';
import { routeReviewAssignments, runReviewRoutingOutcomes, type ReviewResult, type RunReviewsContext } from './prReviewRunner.js';
import { recordReviewMetrics } from './reviewResultMetrics.js';
import { buildReviewCompletionCommentBody, countReviewOutcomes } from './reviewCompletionComment.js';
import { taskPageUrl } from './taskPageUrl.js';
import { persistReviewScores } from './reviewScorePersistence.js';
import { generateSummaryTitle } from './prCommentAgentUtils.js';
import { admitAgentCapacity } from './agentCapacityDeferral.js';
import { continueUltrafixLoop } from './ultrafixLoopContinuation.js';
import { buildUltrafixHistoryMeta, buildContinuationMeta, patchUltrafixContinuationMeta } from './ultrafixContinuationMeta.js';
import { loadState as loadUltrafixState, type UltrafixAction } from './ultrafixOrchestrationService.js';
import { retainOriginalReviewScope } from './ultrafixReviewScope.js';
import {
    buildDeterministicPrTaskSubtitle, buildPrTaskTitle, buildPrTaskTitleContext,
    buildPrTaskTitleContextHistoryMetadata, getPrTaskWorkflowLabel, resolvePrTaskWorkflow,
} from './prTaskTitleHelpers.js';
import type { Redis } from 'ioredis';
import { buildWorkEvidenceMarker, filterRealComments } from '../shared/workEvidenceMarker.js';
import { buildReviewNotificationRecap, buildReviewNotificationSummary } from './notificationRecap.js';
import { resolveReviewAssignments } from './reviewModelResolution.js';
import { collectFollowupRequestEvidence, formatAuthorizedFollowupRequests } from './reviewFollowupRequests.js';
import { buildEpicReviewObjective, formatEpicReviewPlan, formatEpicReviewScope, partialEpicReviewLine } from './epicReviewPrompt.js';
import { formatEpicCarriedFindings, loadEpicCarriedFindings, selectEpicCarriedIssues, type CarriedFindingsOctokit } from './epicCarriedFindings.js';

export { resolveReviewAssignments } from './reviewModelResolution.js';

export type { ReviewAssignment, ReviewResult } from './prReviewRunner.js';

export interface PRJobContext {
    pullRequestNumber: number;
    jobBranchName: string | undefined;
    repoOwner: string;
    repoName: string;
    llm: string | null | undefined;
    correlationId: string;
    correlatedLogger: Logger;
    primaryProcessingLabels: string[];
    isBatchJob: boolean;
    commentsToProcess: UnprocessedComment[];
    /** The job's command, for the processing-label gate; absent counts as a plain follow-up. */
    jobRequest?: Pick<CommentJobData, 'commandMode' | 'ultrafixMeta'>;
}

interface ProcessingState {
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>> | null;
    localRepoPath: string | undefined;
    worktreeInfo: WorktreeInfo | undefined;
    claudeResult: unknown;
    authorsText: string;
    unprocessedComments: UnprocessedComment[];
    startingWorkComment: { data: { id: number; html_url: string; user?: { login: string } | null } } | null;
    /** The admitted policy, whose `network` block the review's containers follow. */
    repositoryWorkflow?: ResolvedRepositoryWorkflow;
}

export interface ExecuteReviewParams {
    job: Job<CommentJobData>;
    context: PRJobContext;
    llm: string | null | undefined;
    taskId: string;
    stateManager: WorkerStateManager;
    state: ProcessingState;
    redisClient: Redis;
    validatePRAndComments: (octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>, context: PRJobContext & { llm: string | null | undefined }) => Promise<{
        skip: boolean;
        reason?: string;
        prData?: PRData;
        unprocessedComments?: UnprocessedComment[];
        llm?: string | null;
    }>;
}

export interface JobResult {
    status: string;
    reason?: string;
    pullRequestNumber?: number;
    reviewsPosted?: number;
    reviewsFailed?: number;
    [key: string]: unknown;
}

async function updateReviewCompletionComment(
    state: ProcessingState, reviewResults: ReviewResult[],
    options: { repoOwner: string; repoName: string; taskUrl: string; correlatedLogger: Logger }
): Promise<void> {
    const { repoOwner, repoName, taskUrl, correlatedLogger } = options;
    if (!state.startingWorkComment) return;

    // Evidence keeps its provider-outcome meaning; only the visible count excludes error reviews.
    const providerFailures = reviewResults.filter(result => !result.analysisResult.success).length;

    try {
        const completedEvidence = buildWorkEvidenceMarker(
            reviewResults.length > 0 && providerFailures === reviewResults.length ? 'failed' : 'completed',
            filterRealComments(state.unprocessedComments).map(comment => comment.id),
        );

        await state.octokit!.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
            owner: repoOwner, repo: repoName, comment_id: state.startingWorkComment.data.id,
            body: buildReviewCompletionCommentBody(reviewResults, { authorsText: state.authorsText, taskUrl, evidence: completedEvidence }),
        });
    } catch (updateError) {
        correlatedLogger.warn({ error: (updateError as Error).message }, 'Failed to update starting review comment');
    }
}

async function handleUltrafixContinuation(
    action: UltrafixAction,
    params: { job: Job<CommentJobData>; stateManager: WorkerStateManager; taskId: string; redisClient: Redis; repoOwner: string; repoName: string; pullRequestNumber: number; correlatedLogger: Logger; correlationId: string; currentReviewCommentIds: number[]; currentReviewResultCount: number; epicIncomplete?: { mergedCount: number; totalCount: number } }
): Promise<void> {
    if (!params.job.data.ultrafixMeta) return;
    if ((await params.stateManager.getTaskState(params.taskId))?.state === 'cancelled') return;
    const { job, stateManager, taskId, redisClient, repoOwner, repoName, pullRequestNumber, correlatedLogger, correlationId } = params;
    try {
        const continuationResult = await continueUltrafixLoop({
            owner: repoOwner, repo: repoName, pullRequestNumber, completedAction: action, userId: job.data.userId,
            ultrafixMeta: job.data.ultrafixMeta!, redisClient, correlatedLogger, correlationId,
            currentJobId: job.id,
            currentReviewCommentIds: params.currentReviewCommentIds, currentReviewResultCount: params.currentReviewResultCount,
            ...(params.epicIncomplete && { epicIncomplete: params.epicIncomplete }),
        });
        correlatedLogger.info({ pullRequestNumber, ...continuationResult }, `Ultrafix loop continuation after ${action}`);
        await patchUltrafixContinuationMeta(stateManager, taskId, buildContinuationMeta(continuationResult, job.data.ultrafixMeta), correlatedLogger);
    } catch (contErr) {
        correlatedLogger.error({ error: (contErr as Error).message, pullRequestNumber }, `Ultrafix loop continuation failed after ${action}`);
        const state = await loadUltrafixState(redisClient, repoOwner, repoName, pullRequestNumber).catch(() => null);
        await patchUltrafixContinuationMeta(stateManager, taskId, buildContinuationMeta({
            continued: false, reason: (contErr as Error).message, outcome: 'failed', cycleCount: state?.cycleCount,
            goal: state?.goal, maxCycles: state?.maxCycles,
        }, job.data.ultrafixMeta), correlatedLogger);
    }
}

async function resolveUltrafixHistoryMeta(
    job: Job<CommentJobData>, redisClient: Redis, issueRef: { repoOwner: string; repoName: string; pullRequestNumber: number }
): Promise<Record<string, unknown> | undefined> {
    if (!job.data.ultrafixMeta) return undefined;
    return buildUltrafixHistoryMeta(job.data.ultrafixMeta,
        await loadUltrafixState(redisClient, issueRef.repoOwner, issueRef.repoName, issueRef.pullRequestNumber), job.data.commandMode);
}

/**
 * An epic PR with a resolvable plan is reviewed as an integration of its plan
 * issues: the plan, not the epic PR body, is the objective. Every review cycle
 * (/review and Ultrafix) comes through here. Any other pull request keeps the
 * given objective and has no epic plan. Merged issues whose review left its
 * goal unreached or blockers open carry their latest review's findings.
 */
async function resolveReviewScope(
    prData: PRData,
    ref: { repoOwner: string; repoName: string; pullRequestNumber: number; octokit: CarriedFindingsOctokit; reviewer: { login: string } | null | undefined },
    objective: string, correlatedLogger: Logger,
): Promise<ReviewScope> {
    const context = await resolveEpicReviewContext(`${ref.repoOwner}/${ref.repoName}`, {
        number: ref.pullRequestNumber, headBranch: prData.data.head.ref, headSha: prData.data.head.sha ?? null,
    });
    if (!context) return { objective };
    const epicProgress = epicReviewScoreProgress(context);
    correlatedLogger.info({ pullRequestNumber: ref.pullRequestNumber, draftId: context.plan.draftId, issueCount: context.issues.length,
        mergedCount: epicProgress.mergedCount, partial: epicProgress.partial },
    epicProgress.partial ? 'Reviewing incomplete epic pull request as a partial integration review of its merged plan issues'
        : 'Reviewing epic pull request as an integration of its plan issues');
    const selection = selectEpicCarriedIssues(context);
    const carriedFindings = await loadEpicCarriedFindings(ref.octokit, selection.carried, {
        repoOwner: ref.repoOwner, repoName: ref.repoName, reviewerLogin: ref.reviewer?.login ?? getBotUsername(),
        onError: (prNumber, error) => correlatedLogger.warn({ pullRequestNumber: ref.pullRequestNumber, issuePullRequest: prNumber, error: error.message },
            'Could not read the latest review of a merged plan issue; carrying its score only'),
    });
    const epicCarriedFindings = formatEpicCarriedFindings(carriedFindings, selection.unreviewed);
    return {
        objective: buildEpicReviewObjective(context),
        epicPlan: formatEpicReviewPlan(context),
        epicScope: formatEpicReviewScope(context),
        ...(epicProgress.partial && { epicPartialLine: partialEpicReviewLine(context) }),
        epicProgress,
        ...(epicCarriedFindings && { epicCarriedFindings }),
    };
}

/**
 * An Ultrafix review keeps its scope across cycles: a resolved plan replaces a fallback
 * objective captured while the plan could not be read, and a retained epic objective keeps
 * its plan, scope, progress and carried findings when a later cycle cannot read it. A `/review`
 * uses the scope as read.
 */
async function retainReviewScope(
    job: Job<CommentJobData>, redisClient: Redis, ref: { repoOwner: string; repoName: string; pullRequestNumber: number }, reviewScope: ReviewScope,
): Promise<ReviewScope> {
    if (!job.data.ultrafixMeta) return reviewScope;
    const { epicPlan, epicScope, epicPartialLine, epicProgress, epicCarriedFindings } = reviewScope;
    const retained = await retainOriginalReviewScope(redisClient, {
        owner: ref.repoOwner, repo: ref.repoName, pr: ref.pullRequestNumber, scope: reviewScope.objective,
        workEpoch: job.data.ultrafixMeta.workEpoch ?? 0, epicPlan, epicCarriedFindings,
        ...(epicPlan !== undefined && { epicReview: {
            ...(epicScope !== undefined && { epicScope }),
            ...(epicPartialLine !== undefined && { epicPartialLine }),
            ...(epicProgress !== undefined && { epicProgress }),
        } }),
    });
    return { objective: retained.scope, epicPlan: retained.epicPlan, ...retained.epicReview, epicCarriedFindings: retained.epicCarriedFindings };
}

/** The merged and total counts of a partial epic review; undefined for any other review. */
function partialEpicCounts(progress: ReviewScoreEpicProgress | undefined): { mergedCount: number; totalCount: number } | undefined {
    return progress?.partial ? { mergedCount: progress.mergedCount, totalCount: progress.totalCount } : undefined;
}

interface ReviewScope {
    objective: string;
    epicPlan?: string;
    /** Merged and not-yet-implemented issues and the issues merged since the previous review. */
    epicScope?: string;
    /** Set only for an incomplete epic: the Overall Evaluation's required first line. */
    epicPartialLine?: string;
    /** Epic progress recorded with the review's scores; set only when the plan resolved. */
    epicProgress?: ReviewScoreEpicProgress;
    /** Unresolved findings carried from merged plan issues' reviews; epic reviews only. */
    epicCarriedFindings?: string;
}

async function handleSkippedPRValidation(
    params: ExecuteReviewParams,
    reason: string | undefined,
): Promise<JobResult> {
    const { context: { pullRequestNumber, correlatedLogger }, taskId, stateManager } = params;
    if (reason === 'pull_request_closed') {
        await stateManager.markTaskCancelled(taskId, 'system', { reason: formatTaskTerminalReason('cancelled_pr_closed'), terminalReason: 'cancelled_pr_closed' });
        return { status: 'cancelled', reason: 'cancelled_pr_closed', pullRequestNumber };
    }
    correlatedLogger.info({ pullRequestNumber, reason }, 'Skipping review processing');
    return { status: 'skipped', reason, pullRequestNumber };
}

/**
 * Reviews do not run the repository workflow, but its spend cap and its
 * `network` block apply. A missing or invalid workflow leaves the task and
 * instance caps and the instance network policy in force; a workflow that
 * cannot be read fails the review before any agent starts, since it may
 * restrict the review's network or cap its spend.
 */
export async function prepareReviewRepositoryWorkflow(
    octokit: Parameters<typeof prepareRepositoryWorkflow>[0]['octokit'],
    prData: { data: object },
    context: Pick<PRJobContext, 'repoOwner' | 'repoName' | 'correlationId' | 'correlatedLogger'>,
    loadWorkflow: typeof prepareRepositoryWorkflow = prepareRepositoryWorkflow,
): Promise<ResolvedRepositoryWorkflow | undefined> {
    const baseBranch = (prData.data as { base?: { ref?: string } }).base?.ref ?? null;
    let workflow: Awaited<ReturnType<typeof prepareRepositoryWorkflow>>;
    try {
        workflow = await loadWorkflow({ octokit, repoOwner: context.repoOwner, repoName: context.repoName, baseBranch, correlationId: context.correlationId });
    } catch (error) {
        if (!(error instanceof RepositoryWorkflowPolicyError)) throw error;
        context.correlatedLogger.warn({ error: error.message }, 'Ignoring the invalid repository workflow (spend cap and network block) for this review');
        return undefined;
    }
    // A task override outranks the workflow cap.
    const guard = getActiveRunCostGuard();
    if (guard && guard.cap?.source !== 'override') await applyWorkflowCostCap(workflow);
    return workflow;
}

export async function executeReviewProcessing(params: ExecuteReviewParams): Promise<JobResult> {
    const { job, context, taskId, stateManager, state, redisClient, validatePRAndComments } = params;
    let { llm } = params;
    const { pullRequestNumber, repoOwner, repoName, correlationId, correlatedLogger } = context;

    state.octokit = await withRetry(() => getAuthenticatedOctokit(), { ...retryConfigs.githubApi, correlationId }, 'get_authenticated_octokit');
    const validation = await validatePRAndComments(state.octokit, { ...context, llm });
    if (validation.skip) return handleSkippedPRValidation(params, validation.reason);

    const { prData, unprocessedComments: validUnprocessed, llm: resolvedLlm } = validation;
    state.unprocessedComments = validUnprocessed!;
    llm = resolvedLlm;
    state.repositoryWorkflow = await prepareReviewRepositoryWorkflow(state.octokit, prData!, context);
    const { combinedCommentBody, commentAuthors } = buildCombinedComment(state.unprocessedComments);
    state.authorsText = commentAuthors.map(formatGitHubActor).join(', ');
    const taskUrl = taskPageUrl(taskId);

    await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, {
        reason: 'Starting review processing',
        historyMetadata: { commandMode: 'review' }
    });

    const assignments = await resolveReviewAssignments(job.data.requestedModels, llm, correlatedLogger);
    correlatedLogger.info({ pullRequestNumber, assignmentCount: assignments.length, models: assignments.map(a => a.model) }, 'Resolved review assignments');

    const {
        reviewPromptOverride,
        reviewContextEnabled,
        reviewContextModel,
        fastAnalysisModel,
        configuredReviewMaxContextTokens,
        reviewContextBudgetPercent,
    } = await loadReviewRuntimeSettings(correlatedLogger);
    // Route each available physical reviewer first; every routed reviewer is
    // later fitted to its own capacity from the shared, untrimmed inputs.
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    // A reviewer whose direct agent is at its ceiling defers the whole job here, before the starting comment.
    const routingOutcomes = await routeReviewAssignments(registry, assignments, pullRequestNumber, correlatedLogger);
    await admitAgentCapacity(job);
    const routedAssignments = routingOutcomes.flatMap(outcome =>
        outcome.status === 'routed' ? [outcome.assignment] : []
    );

    if (routedAssignments.length === 1) {
        const { model, agentAlias } = routedAssignments[0];
        await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, {
            reason: 'PR review routing resolved',
            historyMetadata: { model, executionRouting: { model, agentAlias } },
        });
    }

    const { allComments, commentHistory, linkedIssueResult, prDiff, preparedDiff, changedFilePaths, fileContents, checkSummary, hasCurrentCheckFailure } = await fetchReviewContext(
        state.octokit, prData!, { repoOwner, repoName, pullRequestNumber, correlationId, correlatedLogger }
    );
    const originalDiscussion = job.data.ultrafixMeta ? '' : await fetchOriginalContributionDiscussion(state.octokit, context, correlationId);
    job.data.reasoningLevel = resolvePrReasoningLevelOverride(prData!.data.labels, linkedIssueResult.linkedIssueLabels, {
        repoOwner, repoName, pullRequestNumber, correlatedLogger,
    });

    const realComments = filterRealComments(state.unprocessedComments);
    const commentIdsSuffix = realComments.length > 0
        ? `\n\n---\n_Processing comment ID${realComments.length > 1 ? 's' : ''}: ${realComments.map(c => String(c.id)).join(', ')}_`
        : '';
    const modelList = assignments.map(a => `\`${getModelName(a.model)}\``).join(', ');
    const startedEvidence = buildWorkEvidenceMarker('started', realComments.map(comment => comment.id));
    // An Ultrafix review that waited for CI takes over the waiting comment, which later becomes "Review Complete".
    state.startingWorkComment = await (await import('./ultrafixCiWaitNotice.js')).postReviewStartingComment({ octokit: state.octokit, redis: redisClient, owner: repoOwner, repo: repoName, pr: pullRequestNumber, adoptWaitNotice: Boolean(job.data.ultrafixMeta), correlatedLogger, body: `🔍 **Starting AI Code Review** requested by ${state.authorsText}\n\nAnalyzing the pull request with ${modelList}...\n\n[View Task Progress](${taskUrl})${commentIdsSuffix}${startedEvidence ? `\n${startedEvidence}` : ''}` });

    const workflow = resolvePrTaskWorkflow(job.data.commandMode, Boolean(job.data.ultrafixMeta));
    const titleContext = buildPrTaskTitleContext({ workflow, pullRequestNumber, prTitle: prData!.data.title, instructionText: job.data.commandInstructions, recentComments: allComments, prDescription: prData!.data.body, excludeCommentIds: state.unprocessedComments.map(comment => comment.id) });
    const fallbackSubtitle = buildDeterministicPrTaskSubtitle(workflow);
    const githubToken = await state.octokit.auth({ type: "installation" }) as { token: string };
    let summaryTitle = fallbackSubtitle;
    if (titleContext.hasMeaningfulContext) {
        try {
            summaryTitle = await generateSummaryTitle({
                combinedCommentBody, titleContext: titleContext.context, fallbackSubtitle,
                githubToken,
                pullRequestNumber, prTitle: prData!.data.title, workflowLabel: getPrTaskWorkflowLabel(workflow),
                repoOwner, repoName, correlationId, taskId, correlatedLogger,
            });
        } catch (titleError) {
            correlatedLogger.warn({ taskId, error: (titleError as Error).message }, 'Failed to generate review task subtitle');
        }
    }
    job.data.title = buildPrTaskTitle({ workflow, pullRequestNumber, prTitle: prData!.data.title });
    job.data.subtitle = titleContext.hasMeaningfulContext ? summaryTitle : fallbackSubtitle;
    await updateTaskTitleForPR({ taskId, jobData: job.data, stateManager, correlatedLogger, redisClient, linkedIssueNumber: linkedIssueResult.linkedIssueNumber });
    await stateManager.updateHistoryMetadata(taskId, TaskStates.PROCESSING, {
        titleContext: buildPrTaskTitleContextHistoryMetadata(titleContext),
    });

    const reviewScope = await resolveReviewScope(prData!, {
        // Only reviews posted by ProPR's own identity are carried.
        repoOwner, repoName, pullRequestNumber, octokit: state.octokit, reviewer: state.startingWorkComment.data.user,
    }, linkedIssueResult.context || prData!.data.body || '', correlatedLogger);
    // The objective and the epic plan are taken together, so the objective, the integration
    // guidance and the acceptance criteria always describe the same scope.
    const { objective: originalTaskSpec, epicPlan, epicScope, epicPartialLine, epicProgress, epicCarriedFindings } = await retainReviewScope(
        job, redisClient, { repoOwner, repoName, pullRequestNumber }, reviewScope);

    // The scout and every reviewer run under the run's network policy, like implementation agents.
    const { octokit, startingWorkComment } = state;
    // Completion evidence counts only from the identity that posted it, as for review record numbers.
    const { requests: followupRequests, unverified: unverifiedFollowups } = collectFollowupRequestEvidence(allComments, startingWorkComment.data.user?.login ?? getBotUsername());
    if (followupRequests.length > 0) {
        correlatedLogger.info({ pullRequestNumber, commentIds: followupRequests.map(request => request.commentId) }, 'Including authorized follow-up requests in the review objective');
    }
    if (unverifiedFollowups.length > 0) {
        correlatedLogger.warn({ pullRequestNumber, unverifiedFollowups }, 'Excluding completed follow-up requests whose completion does not bind their current body');
    }
    const reviewResults = await runWithNetworkPolicy({ workflow: state.repositoryWorkflow, taskId, correlatedLogger }, async () => {
        let relatedContext = '';
        if (reviewContextEnabled) {
            try {
                relatedContext = await prepareRelatedReviewContext({
                    registry,
                    fallbackAssignment: routedAssignments[0] ?? assignments[0],
                    configuredModel: reviewContextModel,
                    fastAnalysisModel,
                    state,
                    githubToken: githubToken.token,
                    // The reviewed head decides the repository, so a fork PR is scouted in
                    // the contributor's repository rather than a same-named base branch.
                    target: resolvePullRequestGitTarget(prData!.data.head, { repoOwner, repoName }),
                    headSha: prData!.data.head.sha,
                    prDiff,
                    changedFiles: changedFilePaths,
                    originalTaskSpec,
                    pullRequestNumber,
                    repoOwner,
                    repoName,
                    taskId,
                    correlationId,
                    correlatedLogger,
                });
            } catch (scoutError) {
                correlatedLogger.warn({
                    pullRequestNumber,
                    error: (scoutError as Error).message,
                }, 'PR review context scout failed; continuing with deterministic review context');
            }
        } else {
            correlatedLogger.info({ pullRequestNumber }, 'PR review context scout disabled by settings');
        }

        const reviewCtx: RunReviewsContext = {
            registry, octokit, pullRequestNumber, repoOwner, repoName,
            taskId, taskUrl, combinedCommentBody, reviewedHead: prData!.data.head.sha,
            reviewedRepository: pullRequestHeadRepository(prData!.data.head.repo),
            // Prior review prose must never become an expanded Ultrafix objective.
            commentHistory: (job.data.ultrafixMeta ? '' : commentHistory) + originalDiscussion,
            originalTaskSpec,
            // Unlike comment history, these amend the objective in Ultrafix reviews too.
            authorizedFollowups: formatAuthorizedFollowupRequests(followupRequests),
            epicPlan,
            // The scope and carried findings describe the same plan read as the plan section (never given without one).
            epicScope, epicPartialLine, epicCarriedFindings,
            // The plan's merged issues are an epic review's objective, so the first linked
            // issue's criteria (possibly a pending or skipped issue) are not merge criteria.
            acceptanceCriteria: epicPlan === undefined ? linkedIssueResult.acceptanceCriteria : undefined,
            commandInstructions: job.data.commandInstructions,
            preparedDiff,
            tokenStats: new ReviewTokenStatsCache(),
            changedFilePaths,
            findingStartNumber: 1,
            suggestionStartNumber: 1,
            redisClient,
            fileContents, relatedContext, checkSummary, hasCurrentCheckFailure,
            reviewPromptOverride,
            reviewBudgetSettings: {
                percent: reviewContextBudgetPercent,
                legacyMaxContextTokens: configuredReviewMaxContextTokens,
            },
            reasoningLevel: job.data.reasoningLevel,
            correlatedLogger,
        };

        return runReviewRoutingOutcomes(routingOutcomes, reviewCtx, getNextAuthenticatedReviewRecordNumbers(allComments, startingWorkComment.data.user?.login));
    });

    const finalState = await stateManager.getTaskState(taskId);
    if (finalState?.state === TaskStates.CANCELLED) return { status: 'cancelled', reason: finalState.terminalReason };

    await recordReviewMetrics(reviewResults, { pullRequestNumber, repoOwner, repoName, correlationId, taskId });
    await updateReviewCompletionComment(state, reviewResults, { repoOwner, repoName, taskUrl, correlatedLogger });

    const { posted: successCount, failed: failCount } = countReviewOutcomes(reviewResults);

    const ultrafixHistoryMeta = await resolveUltrafixHistoryMeta(job, redisClient, { repoOwner, repoName, pullRequestNumber });
    await persistReviewScores(reviewResults, { repository: `${repoOwner}/${repoName}`, pullRequestNumber, taskId,
        headSha: prData!.data.head.sha, hasCurrentCheckFailure, changedFilePaths, ultrafix: ultrafixHistoryMeta,
        epic: epicProgress }, correlatedLogger);

    await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
        reason: 'Review processing completed successfully',
        historyMetadata: {
            commandMode: 'review',
            reviewResults: reviewResults.map(r => ({
                model: r.assignment.model, label: r.assignment.label,
                success: r.analysisResult.success, commentId: r.commentId, commentUrl: r.commentUrl, error: r.error,
            })),
            notificationRecap: buildReviewNotificationRecap(reviewResults),
            notificationSummary: buildReviewNotificationSummary(reviewResults),
            ...ultrafixHistoryMeta,
        },
    });

    correlatedLogger.info({ pullRequestNumber, successCount, failCount, totalReviews: assignments.length }, 'Review processing completed');
    const currentReviewCommentIds = reviewResults.flatMap(result => result.commentId === undefined ? [] : [result.commentId]);
    await handleUltrafixContinuation('review', { job, stateManager, taskId, redisClient, repoOwner, repoName, pullRequestNumber, correlatedLogger, correlationId, currentReviewCommentIds, currentReviewResultCount: reviewResults.length,
        epicIncomplete: partialEpicCounts(epicProgress) });

    return { status: 'complete', pullRequestNumber, reviewsPosted: successCount, reviewsFailed: failCount };
}
