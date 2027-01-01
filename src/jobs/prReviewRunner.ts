import { assertDotReviewCanPublish, dotReviewCanPublish, dotReviewOptions, isStoppedDotReview, type DotReviewRun } from './dotReviewOwnership.js';
import { runReviewAnalysis } from './agentCapacityDeferral.js';
import type { EpicCoverage } from './epicCoverageGit.js';
import { assessOmissions, type OmittedCoverage } from './epicCoverageOmissions.js';
import type { Logger } from 'pino';
import type { getAuthenticatedOctokit } from '@propr/core';
import type { Agent, AgentRegistry, AnalysisResult, AnalyzeOptions, SyntheticRoutingSession } from '@propr/core';
import {
    antigravitySupportedModel, rewriteWorkspaceLinks, type AcceptanceCriterion, type ReasoningLevel, type ReviewRepositoryAccessMode,
} from '@propr/shared';
import type { Redis } from 'ioredis';
import { calculateReviewCost, type ReviewBudgetSettings } from './reviewContextHelpers.js';
import { prepareReviewAttempt } from './reviewAttemptPrompt.js';
import type { ReviewPromptBudgetResult } from './reviewPromptBuilder.js';
import type { ChangesSinceLastReview } from './reviewSinceLastReviewText.js';
import type { PreparedPRDiff } from './prDiffFormatting.js';
import type { ReviewTokenStatsCache } from './reviewTokenEstimator.js';
import type { EpicReviewScopeText } from './epicReviewPrompt.js';
import {
    analyzeReviewResponse, buildReviewErrorComment, formatReviewRejection, type ReviewRecordStartNumbers,
    type ReviewRepositoryAccessOutcome,
} from './reviewCommentFormatter.js';
import type { AcquireReviewRepositoryWorkspace, ReviewRepositoryWorkspace } from './reviewRepositoryWorkspace.js';
import { buildReviewCommentWithReservedRecordRanges } from './reviewFindingNumberAllocator.js';
import { reviewModelDisplayName } from './reviewModelDisplay.js';

const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;
export interface ReviewAssignment {
    agentAlias: string;
    model: string;
    label: string;
    /** Physical route selected before this reviewer's own input budget is resolved. */
    routingSession?: SyntheticRoutingSession;
    /** A real pool selection; a direct route also has a routing session. */
    synthetic?: boolean;
    pin?: import('@propr/shared').UltrafixAgentPin;
    physicalAgentAlias?: string;
    physicalModel?: string;
}
export interface ReviewResult {
    assignment: ReviewAssignment;
    analysisResult: AnalysisResult;
    commentId?: number;
    commentUrl?: string;
    /** Display-only label from the published error comment, when the final fallback differs from the original assignment. */
    publishedModelLabel?: string;
    error?: string;
    prompt?: string;
    findingCount?: number;
    suggestionCount?: number;
    /** Local roster/evidence failure; never read from a provider response. */
    panelFailure?: 'missing' | 'duplicate' | 'invalid_publication' | 'unavailable' | 'unpublishable';
    /** The posted review covered only part of the diff (its comment is marked partial). */
    isPartial?: boolean;
    subReviewCoverage?: OmittedCoverage;
    /** The review comment as posted to the pull request. */
    commentBody?: string;
    /** Set when repository access was requested for this review: whether the reviewer got it. */
    repositoryAccess?: ReviewRepositoryAccessOutcome;
}

export interface RunReviewsContext {
    registry: AgentRegistry;
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    taskId: string;
    taskUrl: string;
    dotReviewRun?: DotReviewRun;
    reviewedHead?: string;
    reviewedRepository?: { repoOwner: string; repoName: string };
    combinedCommentBody: string;
    commentHistory: string;
    originalTaskSpec: string;
    /** Formatted follow-up requests ProPR accepted and completed on this PR. */
    authorizedFollowups?: string;
    /** Binding scope exclusions of the linked issues and plan (see `reviewScopeExclusions.ts`); absent without any. */
    scopeExclusions?: string;
    /** Epic plan and progress; set only for an epic PR whose plan resolved. */
    epicPlan?: string;
    /** Epic seam files and unreviewed commits; set only for an epic review whose GitHub reads succeeded. */
    epicSeams?: string;
    /** Epic review scope (merged and not-yet-implemented issues, issues merged since the previous review). */
    epicScope?: EpicReviewScopeText;
    subReviewCoverage?: EpicCoverage;
    /** Required first Overall Evaluation line of a partial epic review. */
    epicPartialLine?: string;
    /** Unresolved findings carried from merged plan issues' reviews; epic reviews only. */
    epicCarriedFindings?: string;
    /** Findings declined by fix runs on this PR (see `formatReviewDeclinedFindings`); absent without declines. */
    declinedFindings?: string;
    /** Findings fixed since the previous review (see `formatReviewAddressedFindings`); absent without any. */
    addressedFindings?: string;
    /** The linked issue's acceptance criteria; each reviewer verifies every id. */
    acceptanceCriteria?: readonly AcceptanceCriterion[];
    /** Linked issues some or all of whose criteria the total cap left out. */
    acceptanceCriteriaOmittedIssues?: readonly number[];
    /** Linked issues whose criteria could not be fully parsed. */
    acceptanceCriteriaUnparsedIssues?: readonly number[];
    commandInstructions?: string;
    /** Untrimmed diff; each reviewer selects the files that fit its own budget. */
    preparedDiff: PreparedPRDiff;
    /** Changes since the previous review at another head; absent or null without one. */
    changesSinceReview?: ChangesSinceLastReview | null;
    /** Tokenizer statistics shared by every reviewer of this job. */
    tokenStats: ReviewTokenStatsCache;
    changedFilePaths: string[];
    findingStartNumber: number;
    suggestionStartNumber: number;
    redisClient: Redis;
    fileContents: string;
    relatedContext: string;
    checkSummary: string;
    hasCurrentCheckFailure: boolean;
    reviewPromptOverride: string;
    reviewBudgetSettings: ReviewBudgetSettings;
    reasoningLevel?: ReasoningLevel;
    /** `pr_review_repository_access`; absent means `off` (one prompt, no repository). */
    reviewRepositoryAccess?: ReviewRepositoryAccessMode;
    /** Prepares the read-only checkout of the reviewed head; absent, access is unavailable. */
    acquireRepositoryWorkspace?: AcquireReviewRepositoryWorkspace;
    correlatedLogger: Logger;
}

function usableDirectReviewer(live: Agent | undefined, fitted: Agent, model: string | undefined): boolean {
    return !!live && live.config.enabled !== false && !('syntheticConfig' in live)
        && live.config.id === fitted.config.id && live.config.type === fitted.config.type
        && (!model || !Array.isArray(live.config.supportedModels) || antigravitySupportedModel(live.config, model));
}

async function assignedReviewer(assignment: ReviewAssignment, alias: string, registry: AgentRegistry) {
    if (assignment.pin) return (await import('./ultrafixPins.js')).requirePhysicalPin(assignment.pin, registry);
    const live = registry.getAgentByAlias(alias);
    if (!live || live.config.enabled === false) return;
    // A direct session reuses its preselected object even across registry reloads. Fit that object's runtime,
    // not the replacement's larger window, and never treat a different account under this alias as the same route.
    const selected = (await assignment.routingSession?.select())?.physicalAgent;
    if (!usableDirectReviewer(live, selected ?? live, assignment.physicalModel || assignment.model)) return;
    return selected ?? live;
}

async function analyzeAsAssigned({ assignment, registry, agent }: { assignment: ReviewAssignment; registry: AgentRegistry; agent: Agent }, prompt: string, options: AnalyzeOptions) {
    // Never use a pool session for a pinned review; check again immediately before physical invocation.
    if (assignment.pin) {
        const { requirePhysicalPin, UnavailableUltrafixPin } = await import('./ultrafixPins.js');
        if (requirePhysicalPin(assignment.pin, registry) !== agent) {
            throw new UnavailableUltrafixPin('Pinned agent configuration changed while fitting this review; retry to fit the current configuration.');
        }
        return agent.analyze(prompt, options);
    }
    const alias = assignment.physicalAgentAlias || assignment.agentAlias;
    if (!usableDirectReviewer(registry.getAgentByAlias(alias), agent, options.model)) {
        throw new Error(`Physical reviewer ${alias} is no longer available for this review.`);
    }
    return assignment.routingSession ? assignment.routingSession.analyze(prompt, options) : agent.analyze(prompt, options);
}

function propagatePinnedReviewError(assignment: ReviewAssignment, error: unknown) {
    if ((error as Error).name === 'UnavailableUltrafixPin' || (assignment.pin && (error as Error).name === 'UsageLimitError')) throw error;
}

export async function runSingleReview(
    assignment: ReviewAssignment,
    ctx: RunReviewsContext
): Promise<ReviewResult> {
    const { registry, octokit, pullRequestNumber, repoOwner, repoName, taskId, taskUrl, correlatedLogger } = ctx;
    const { agentAlias, model, label } = assignment;
    correlatedLogger.info({ pullRequestNumber, agentAlias, model, label }, 'Starting review analysis');

    const executionAgentAlias = assignment.physicalAgentAlias || agentAlias;
    const executionModel = assignment.physicalModel || model;
    const pool = assignment.synthetic && !assignment.pin ? assignment.routingSession : undefined;
    const agent = pool ? (await pool.select()).physicalAgent : await assignedReviewer(assignment, executionAgentAlias, registry);
    if (!agent) {
        const errorMsg = `Agent not found for alias: ${agentAlias}`;
        correlatedLogger.error({ agentAlias }, errorMsg);
        return { assignment, analysisResult: { response: '', modelUsed: model, executionTimeMs: 0, success: false, error: errorMsg }, error: errorMsg };
    }

    // Built inside the try so a budget too small for the mandatory review
    // instructions is reported like any other review failure instead of
    // aborting the remaining reviewers.
    const attempt: { assignment: ReviewAssignment; agentType: Agent['config']['type']; promptResult?: ReviewPromptBudgetResult } = { assignment, agentType: agent.config.type };
    let reviewPrompt = '';
    let repositoryAccess: ReviewRepositoryAccessOutcome | undefined;
    let repositoryWorkspace: ReviewRepositoryWorkspace | undefined;
    const releaseRepositoryWorkspace = async (): Promise<void> => {
        const workspace = repositoryWorkspace;
        repositoryWorkspace = undefined;
        await workspace?.release();
    };
    try {
        const prepare = async (target: Agent, targetModel: string, alias: string) => {
            await releaseRepositoryWorkspace();
            attempt.agentType = target.config.type;
            const { promptResult, outcome, workspace } = await prepareReviewAttempt(target, targetModel, alias, ctx);
            attempt.promptResult = promptResult;
            if (pool) attempt.assignment = { ...assignment, physicalAgentAlias: alias, physicalModel: targetModel };
            reviewPrompt = promptResult.prompt;
            repositoryAccess = outcome;
            repositoryWorkspace = workspace;
            const options: AnalyzeOptions = {
                model: targetModel, taskId, prNumber: pullRequestNumber, repository: `${repoOwner}/${repoName}`,
                executionType: 'pr-review', repositoryRevision: ctx.reviewedHead, responseFormat: 'text',
                ...dotReviewOptions(ctx.dotReviewRun, assignment), reasoningLevel: ctx.reasoningLevel, timeoutMs: REVIEW_TIMEOUT_MS,
                ...(workspace && { readOnlyWorkspacePath: workspace.path, allowReadOnlyCommands: true }),
            };
            return { prompt: reviewPrompt, options };
        };
        const analysisResult = await runReviewAnalysis(async () => {
            if (pool) {
                return pool.analyze(({ physicalAgent, physicalModel, physicalAgentAlias }) =>
                    prepare(physicalAgent, physicalModel, physicalAgentAlias));
            }
            const { prompt, options } = await prepare(agent, executionModel, executionAgentAlias);
            return analyzeAsAssigned({ assignment, registry, agent }, prompt, options);
        });
        const { promptResult } = attempt;
        if (!promptResult) throw new Error('Review analysis completed without a prepared prompt');
        // The reviewer is done with the checkout; `finally` covers a failed or timed-out analysis.
        await releaseRepositoryWorkspace();
        correlatedLogger.info({
            pullRequestNumber, model: analysisResult.modelUsed, success: analysisResult.success,
            executionTimeMs: analysisResult.executionTimeMs, responseLength: analysisResult.response.length,
        }, 'Review analysis completed');

        if (analysisResult.success) {
            logReviewOutputValidation(correlatedLogger, analysisResult.response, {
                taskId, pullRequestNumber, model: analysisResult.modelUsed || model, changedFilePaths: ctx.changedFilePaths,
            });
        }

        const costUsd = await calculateReviewCost(analysisResult, analysisResult.modelUsed || model, correlatedLogger);
        const { coverage, remaining, truncated, isPartial } = assessOmissions(promptResult, ctx.subReviewCoverage);
        await assertDotReviewCanPublish(ctx.dotReviewRun);
        const { reviewCommentBody, findingCount, suggestionCount } = await buildReviewCommentWithReservedRecordRanges(
            attempt.assignment, analysisResult, taskUrl, {
                reviewedHead: ctx.reviewedHead, taskId,
                omittedDiffFiles: remaining,
                subReviewCoverage: coverage,
                missingPatchFiles: promptResult.missingPatchFiles,
                ioGuardOmittedFiles: promptResult.ioGuardOmittedFiles,
                budgetOmittedFiles: promptResult.budgetOmittedFiles,
                prDiffTruncated: truncated,
                costUsd,
                repositoryAccess,
                hasCurrentCheckFailure: ctx.hasCurrentCheckFailure,
                changedFilePaths: ctx.changedFilePaths,
                redisClient: ctx.redisClient, issueRef: { repoOwner, repoName, pullRequestNumber },
                observedNextFindingNumber: ctx.findingStartNumber,
                observedNextSuggestionNumber: ctx.suggestionStartNumber,
            },
        );

        const body = rewriteWorkspaceLinks(reviewCommentBody, {
            ...(ctx.reviewedRepository ?? { repoOwner, repoName }), headSha: ctx.reviewedHead,
        });
        await assertDotReviewCanPublish(ctx.dotReviewRun);
        const reviewComment = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner: repoOwner, repo: repoName, issue_number: pullRequestNumber, body,
        });

        // Still partial with repository access: ProPR cannot know which omitted files the reviewer read.
        return { assignment: attempt.assignment, analysisResult, commentId: reviewComment.data.id, commentUrl: reviewComment.data.html_url, prompt: reviewPrompt, findingCount, suggestionCount, isPartial, ...(coverage?.covered && { subReviewCoverage: coverage }), commentBody: body, repositoryAccess };
    } catch (reviewError) {
        propagatePinnedReviewError(assignment, reviewError);
        const errorMsg = (reviewError as Error).message;
        if (await isStoppedDotReview(attempt.agentType, reviewError, ctx.dotReviewRun)) {
            return { assignment, analysisResult: { response: '', modelUsed: model, executionTimeMs: 0, success: false, error: errorMsg }, error: errorMsg };
        }
        correlatedLogger.error({ pullRequestNumber, model, error: errorMsg }, 'Review analysis failed');

        let errorComment: { data: { id: number; html_url: string } } | undefined;
        let publishedModelLabel: string | undefined;
        try {
            const displayLabel = reviewModelDisplayName(attempt.assignment);
            errorComment = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner: repoOwner, repo: repoName, issue_number: pullRequestNumber,
                body: buildReviewErrorComment(attempt.assignment, errorMsg, taskUrl),
            });
            publishedModelLabel = displayLabel;
        } catch (commentError) {
            correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post review error comment');
        }

        return { assignment, analysisResult: { response: '', modelUsed: model, executionTimeMs: 0, success: false, error: errorMsg }, commentId: errorComment?.data.id, commentUrl: errorComment?.data.html_url, publishedModelLabel, error: errorMsg, prompt: reviewPrompt, repositoryAccess };
    } finally {
        await releaseRepositoryWorkspace();
    }
}

/**
 * Log why a reviewer response will not be published, or which suggestions are
 * shown verbatim, so an invalid-review comment can be traced to its cause.
 */
function logReviewOutputValidation(
    log: Logger,
    response: string,
    context: { taskId: string; pullRequestNumber: number; model: string; changedFilePaths?: readonly string[] },
): void {
    const { taskId, pullRequestNumber, model } = context;
    if (!response.trim()) {
        log.warn({ taskId, pullRequestNumber, model, reviewRejection: { section: 'review', rule: 'response is empty' } },
            'Review output rejected');
        return;
    }
    const { rejection, degradedSuggestions } = analyzeReviewResponse(response, { changedFilePaths: context.changedFilePaths });
    if (rejection) {
        log.warn({ taskId, pullRequestNumber, model, reviewRejection: rejection },
            `Review output rejected: ${formatReviewRejection(rejection)}`);
    } else if (degradedSuggestions.length > 0) {
        log.warn({ taskId, pullRequestNumber, model, degradedSuggestions },
            'Review suggestions broke the record grammar and are shown verbatim');
    }
}

type ReviewRoutingOutcome = { status: 'routed'; assignment: ReviewAssignment }
    | { status: 'failed'; result: ReviewResult };

/**
 * Selects every reviewer's physical route before any review is posted. Routing
 * is capacity-aware: a synthetic reviewer skips members whose direct agent is at
 * its per-agent ceiling for another member of the same tier, and when a
 * reviewer's direct agent (or every member of its tier) is saturated the whole
 * review job is deferred with one AgentCapacityError naming each saturated
 * alias, rather than holding the worker while that reviewer waits. Without a
 * per-agent policy nothing is ever saturated here.
 */
export async function routeReviewAssignments(
    registry: AgentRegistry, assignments: ReviewAssignment[], target: number | { pullRequestNumber: number; taskId: string }, correlatedLogger: Logger,
): Promise<ReviewRoutingOutcome[]> {
    const { pullRequestNumber, taskId } = typeof target === 'number' ? { pullRequestNumber: target, taskId: undefined } : target;
    const saturated: Array<{ aliases: string[]; ceilings: Record<string, number> }> = [];
    const outcomes = await Promise.all(assignments.map(async (assignment): Promise<ReviewRoutingOutcome | null> => {
        try {
            const routingSession = registry.beginRoutingSession({ ...(taskId ? { taskId } : {}), requestedAgentAlias: assignment.agentAlias, requestedModel: assignment.model, deferOnCapacity: true });
            const selection = await routingSession.select();
            return {
                status: 'routed' as const,
                assignment: { ...assignment, routingSession, synthetic: selection.synthetic,
                    physicalAgentAlias: selection.physicalAgentAlias,
                    physicalModel: selection.physicalModel },
            };
        } catch (routingError) {
            if ((routingError as Error).name === 'AgentCapacityError') {
                saturated.push(routingError as unknown as { aliases: string[]; ceilings: Record<string, number> });
                return null;
            }
            const error = `Failed to route review assignment '${assignment.label}': ${(routingError as Error).message}`;
            correlatedLogger.warn({ pullRequestNumber, agentAlias: assignment.agentAlias,
                model: assignment.model, error: (routingError as Error).message,
            }, 'Review assignment unavailable; continuing with remaining reviewers');
            return {
                status: 'failed' as const,
                result: { assignment,
                    analysisResult: { response: '', modelUsed: assignment.model,
                        executionTimeMs: 0, success: false, error }, error },
            };
        }
    }));
    if (saturated.length) throw reviewCapacityRefusal(saturated);
    const routed = outcomes.filter((outcome): outcome is ReviewRoutingOutcome => outcome !== null);
    const pin = assignments[0]?.pin;
    if (pin) (await import('./ultrafixPins.js')).requirePinnedReviewRoute(pin, routed);
    return routed;
}

/** One refusal naming every saturated reviewer alias; matched by name like core's AgentCapacityError. */
function reviewCapacityRefusal(refusals: Array<{ aliases: string[]; ceilings: Record<string, number> }>): Error {
    const aliases = [...new Set(refusals.flatMap(refusal => refusal.aliases ?? []))];
    const ceilings = Object.assign({}, ...refusals.map(refusal => refusal.ceilings ?? {})) as Record<string, number>;
    return Object.assign(new Error(`Waiting for agent capacity: ${aliases.map(alias => `'${alias}'`).join(', ')} at its ceiling`), { name: 'AgentCapacityError', aliases, ceilings });
}

export async function runReviewRoutingOutcomes(
    routingOutcomes: ReviewRoutingOutcome[], reviewCtx: RunReviewsContext, startNumbers: ReviewRecordStartNumbers,
): Promise<ReviewResult[]> {
    const reviewResults: ReviewResult[] = [];
    let nextFindingNumber = startNumbers.firstFindingNumber;
    let nextSuggestionNumber = startNumbers.firstSuggestionNumber;
    for (const outcome of routingOutcomes) {
        if (!await dotReviewCanPublish(reviewCtx.dotReviewRun)) break;
        if (outcome.status === 'failed') {
            reviewResults.push(outcome.result);
            continue;
        }
        const result = await runSingleReview(outcome.assignment, {
            ...reviewCtx, findingStartNumber: nextFindingNumber, suggestionStartNumber: nextSuggestionNumber,
        });
        reviewResults.push(result);
        // Reviewers of one job publish in turn, so each continues both sequences
        // where the previous reviewer's comment stopped.
        nextFindingNumber += result.findingCount ?? 0;
        nextSuggestionNumber += result.suggestionCount ?? 0;
    }
    return reviewResults;
}
