import { formatGitHubActor, formatTaskTerminalReason } from '@propr/shared';
import type { Logger } from 'pino';
import type { Job } from 'bullmq';
import { AgentRegistry, getActiveRunCostGuard, getAuthenticatedOctokit, getBotUsername, getModelName, RepositoryWorkflowPolicyError, retryConfigs, TaskStates, withRetry } from '@propr/core';
import { prepareRepositoryWorkflow } from './repositoryWorkflow.js';
import { runWithNetworkPolicy } from './networkEgress.js';
import { applyWorkflowCostCap } from './runCostCap.js';
import type { ResolvedRepositoryWorkflow, WorkerStateManager, WorktreeInfo } from '@propr/core';
import type { CommentJobData, UnprocessedComment } from '@propr/core';
import { resolvePrReasoningLevelOverride, updateTaskTitleForPR } from './prCommentJobHelpers.js';
import { buildCombinedComment, fetchOriginalContributionDiscussion } from './prCommentJobUtils.js';
import { fetchReviewContext, type PRData } from './reviewContextHelpers.js';
import { ReviewTokenStatsCache } from './reviewTokenEstimator.js';
import { pullRequestHeadRepository, resolvePullRequestGitTarget } from './prGitTarget.js';
import { prepareRelatedReviewContext } from './reviewContextScout.js';
import { loadReviewRuntimeSettings } from './reviewRuntimeSettings.js';
import { reviewRepositoryAccessContext } from './reviewRepositoryWorkspace.js';
import { getNextAuthenticatedReviewRecordNumbers } from './reviewCommentFormatter.js';
import { routeReviewAssignments, runReviewRoutingOutcomes, type ReviewResult, type RunReviewsContext } from './prReviewRunner.js';
import { recordReviewMetrics } from './reviewResultMetrics.js';
import { buildReviewCompletionCommentBody, countReviewOutcomes } from './reviewCompletionComment.js';
import { taskPageUrl } from './taskPageUrl.js';
import { persistReviewScores, type ReviewScoreContext } from './reviewScorePersistence.js';
import { publishReviewOutcomeStatus } from './proprReviewVerdict.js';
import { generateSummaryTitle } from './prCommentAgentUtils.js';
import { admitAgentCapacity } from './agentCapacityDeferral.js';
import { continueUltrafixLoop } from './ultrafixLoopContinuation.js';
import { buildContinuationMeta, patchUltrafixContinuationMeta } from './ultrafixContinuationMeta.js';
import { loadState as loadUltrafixState, type UltrafixAction } from './ultrafixOrchestrationService.js';
import { resolveUltrafixHistoryMeta } from './ultrafixJobHelpers.js';
import {
    buildDeterministicPrTaskSubtitle, buildPrTaskTitle, buildPrTaskTitleContext,
    buildPrTaskTitleContextHistoryMetadata, getPrTaskWorkflowLabel, resolvePrTaskWorkflow,
} from './prTaskTitleHelpers.js';
import type { Redis } from 'ioredis';
import { buildWorkEvidenceMarker, filterRealComments } from '../shared/workEvidenceMarker.js';
import { buildReviewNotificationRecap, buildReviewNotificationSummary } from './notificationRecap.js';
import { resolveReviewAssignments } from './reviewModelResolution.js';
import { collectFollowupRequestEvidence, formatAuthorizedFollowupRequests } from './reviewFollowupRequests.js';
import { collectLoggedDeclinedFindings } from './reviewDeclinedFindings.js';
import { collectLoggedAddressedFindings } from './reviewAddressedFindings.js';
import { partialEpicCounts, resolveConsistentReviewScope, resolveReviewScope, retainReviewScope } from './epicReviewScope.js';
import { resolveReviewScopeExclusions, type IssueBodyGitHub } from './reviewScopeExclusions.js';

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
    jobRequest?: Pick<CommentJobData, 'commandMode' | 'ultrafixMeta' | 'pluginCommand'>;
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

function collectLoggedFollowupRequests(
    allComments: Parameters<typeof collectFollowupRequestEvidence>[0],
    proprLogin: string | undefined,
    pullRequestNumber: number,
    correlatedLogger: ExecuteReviewParams['context']['correlatedLogger'],
): ReturnType<typeof collectFollowupRequestEvidence>['requests'] {
    const { requests, unverified } = collectFollowupRequestEvidence(allComments, proprLogin);
    if (requests.length > 0) {
        correlatedLogger.info({ pullRequestNumber, commentIds: requests.map(request => request.commentId) }, 'Including authorized follow-up requests in the review objective');
    }
    if (unverified.length > 0) {
        correlatedLogger.warn({ pullRequestNumber, unverifiedFollowups: unverified }, 'Excluding completed follow-up requests whose completion does not bind their current body');
    }
    return requests;
}

export async function executeReviewProcessing(params: ExecuteReviewParams): Promise<JobResult> {
    const { job, context, taskId, stateManager, state, redisClient, validatePRAndComments } = params;
    let { llm } = params;
    const { pullRequestNumber, repoOwner, repoName, correlationId, correlatedLogger } = context;

    state.octokit = await withRetry(() => getAuthenticatedOctokit(), { ...retryConfigs.githubApi, correlationId }, 'get_authenticated_octokit');
    const validation = await validatePRAndComments(state.octokit, { ...context, llm });
    if (validation.skip) return handleSkippedPRValidation(params, validation.reason);

    const { unprocessedComments: validUnprocessed, llm: resolvedLlm } = validation;
    // Replaced together with the review context when an epic head moves during the plan read.
    let prData = validation.prData;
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

    const panelHeadSha = prData!.data.head.sha;
    const panelOctokit = state.octokit;
    const assignments = await resolveReviewAssignments(job.data.requestedModels, llm, correlatedLogger, job.data.ultrafixMeta ? { ultrafixPanel: {
        panelSizeOverride: job.data.ultrafixMeta.reviewPanelSize, repoOwner, repoName, pullRequestNumber,
        // The `ProPR-Agent:` trailer on the head commit is the first author source; read only when a panel excludes the author.
        loadHeadCommitMessage: async () => {
            if (!panelHeadSha) return null;
            const commit = await withRetry(
                () => panelOctokit.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { owner: repoOwner, repo: repoName, commit_sha: panelHeadSha }),
                { ...retryConfigs.githubApi, correlationId }, 'get_review_panel_head_commit',
            );
            return (commit as { data?: { message?: string } }).data?.message ?? null;
        },
    } } : undefined);
    correlatedLogger.info({ pullRequestNumber, assignmentCount: assignments.length, models: assignments.map(a => a.model) }, 'Resolved review assignments');

    const {
        reviewPromptOverride,
        reviewContextEnabled,
        reviewContextModel,
        fastAnalysisModel,
        configuredReviewMaxContextTokens,
        reviewContextBudgetPercent,
        reviewRepositoryAccess,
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

    const github = state.octokit;
    const readReviewContext = (data: PRData) => fetchReviewContext(
        github, data, { repoOwner, repoName, pullRequestNumber, correlationId, correlatedLogger }
    );
    let reviewContext = await readReviewContext(prData!);
    let { allComments, commentHistory, linkedIssueResult, prDiff, preparedDiff, changedFilePaths, fileContents, checkSummary, hasCurrentCheckFailure } = reviewContext;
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

    // An epic review's diff and plan progress must describe the same head: the scope is
    // resolved again with fresh PR data and diff when the head moved during the plan read.
    const readPullRequest = async (): Promise<PRData> => (await withRetry(
        () => github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner: repoOwner, repo: repoName, pull_number: pullRequestNumber }),
        { ...retryConfigs.githubApi, correlationId }, 'get_pull_request_head',
    )) as unknown as PRData;
    // Only reviews posted by ProPR's own identity are carried.
    const reviewer = state.startingWorkComment.data.user;
    const consistent = await resolveConsistentReviewScope({
        snapshot: { prData: prData!, reviewContext },
        resolveScope: snapshot => resolveReviewScope(snapshot.prData, {
            repoOwner, repoName, pullRequestNumber, octokit: github, changedFiles: snapshot.reviewContext.changedFilePaths, reviewer,
        }, snapshot.reviewContext.linkedIssueResult.context || snapshot.prData.data.body || '', correlatedLogger),
        readHeadSha: async () => (await readPullRequest()).data.head.sha ?? null,
        refreshSnapshot: async () => {
            const data = await readPullRequest();
            return { prData: data, reviewContext: await readReviewContext(data) };
        },
        pullRequestNumber, logger: correlatedLogger,
    });
    const reviewScope = consistent.reviewScope;
    if (consistent.snapshot.prData !== prData) {
        prData = consistent.snapshot.prData;
        reviewContext = consistent.snapshot.reviewContext;
        ({ allComments, commentHistory, linkedIssueResult, prDiff, preparedDiff, changedFilePaths, fileContents, checkSummary, hasCurrentCheckFailure } = reviewContext);
    }
    // The objective and the epic plan are taken together, so the objective, the integration
    // guidance and the acceptance criteria always describe the same scope. Progress retained
    // from an earlier cycle is reused only at the head it was read at (see retainReviewScope).
    const { objective: originalTaskSpec, epicPlan, epicScope, epicPartialLine, epicProgress, epicCarriedFindings } = await retainReviewScope(
        job, redisClient, { repoOwner, repoName, pullRequestNumber, headSha: prData!.data.head.sha ?? null }, reviewScope);
    // Seam and unreviewed files are known only once the scope is read, so the snapshot's patches are
    // re-selected with them: they then outrank ordinary files of their tier under the I/O guard as well
    // as under each reviewer's token budget.
    if (epicPlan !== undefined && reviewScope.epicSeams?.priorityFiles.size) {
        ({ preparedDiff, prDiff } = reviewContext.prepareDiff(reviewScope.epicSeams.priorityFiles));
    }

    // The scout and every reviewer run under the run's network policy, like implementation agents.
    const { octokit, startingWorkComment } = state;
    // Completion evidence counts only from the identity that posted it, as for review record numbers.
    const proprLogin = startingWorkComment.data.user?.login ?? getBotUsername();
    const followupRequests = collectLoggedFollowupRequests(allComments, proprLogin, pullRequestNumber, correlatedLogger);
    // Read from ProPR's own fix summaries, so Ultrafix reviews (without comment history) honour declines too.
    const declinedFindings = collectLoggedDeclinedFindings(allComments, proprLogin, pullRequestNumber, correlatedLogger);
    // Likewise read from ProPR's own comments: the findings fix runs addressed since the previous review.
    const addressedFindings = collectLoggedAddressedFindings(allComments, proprLogin, pullRequestNumber, correlatedLogger);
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
            scopeExclusions: await resolveReviewScopeExclusions({ repoOwner, repoName, pullRequestNumber, linkedIssues: linkedIssueResult.issueBodies, epic: reviewScope.epicScopeExclusions, github: octokit as unknown as IssueBodyGitHub, logger: correlatedLogger }),
            declinedFindings,
            addressedFindings,
            epicPlan,
            // The scope and carried findings describe the same plan read as the plan section (never given without one).
            epicScope, epicPartialLine, epicCarriedFindings,
            // Seams describe this head, so they are read on every cycle and never retained.
            ...(epicPlan !== undefined && reviewScope.epicSeams?.text && { epicSeams: reviewScope.epicSeams.text }),
            // The plan's merged issues are an epic review's objective, so the first linked
            // issue's criteria (possibly a pending or skipped issue) are not merge criteria.
            acceptanceCriteria: epicPlan === undefined ? linkedIssueResult.acceptanceCriteria : undefined,
            acceptanceCriteriaOmittedIssues: epicPlan === undefined ? linkedIssueResult.acceptanceCriteriaOmittedIssues : undefined,
            commandInstructions: job.data.commandInstructions,
            preparedDiff,
            // Ultrafix reviews carry it too: their re-reviews are the main case.
            changesSinceReview: reviewContext.changesSinceReview,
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
            ...reviewRepositoryAccessContext(reviewRepositoryAccess, { state, githubToken: githubToken.token,
                resolveTarget: () => resolvePullRequestGitTarget(prData!.data.head, { repoOwner, repoName }), headSha: prData!.data.head.sha, pullRequestNumber, correlatedLogger }),
            correlatedLogger,
        };

        return runReviewRoutingOutcomes(routingOutcomes, reviewCtx, getNextAuthenticatedReviewRecordNumbers(allComments, startingWorkComment.data.user?.login));
    });

    const finalState = await stateManager.getTaskState(taskId);
    if (finalState?.state === TaskStates.CANCELLED) return { status: 'cancelled', reason: finalState.terminalReason };

    await recordReviewMetrics(reviewResults, { pullRequestNumber, repoOwner, repoName, correlationId, taskId });
    await updateReviewCompletionComment(state, reviewResults, { repoOwner, repoName, taskUrl, correlatedLogger });

    const { posted: successCount, failed: failCount } = countReviewOutcomes(reviewResults);

    const ultrafixHistoryMeta = await resolveUltrafixHistoryMeta(job, { repoOwner, repoName, pullRequestNumber }, redisClient);
    const scoreContext: ReviewScoreContext = { repository: `${repoOwner}/${repoName}`, pullRequestNumber, taskId, headSha: prData!.data.head.sha, hasCurrentCheckFailure, changedFilePaths, ultrafix: ultrafixHistoryMeta, epic: epicProgress };
    await persistReviewScores(reviewResults, scoreContext, correlatedLogger);
    await publishReviewOutcomeStatus({ owner: repoOwner, repo: repoName, pullRequestNumber, results: reviewResults, context: scoreContext, redis: redisClient }, { logger: correlatedLogger });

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
