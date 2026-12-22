import { assertDotReviewCanPublish, dotReviewCanPublish, dotReviewOptions, isStoppedDotReview, type DotReviewRun } from './dotReviewOwnership.js';
import { runReviewAnalysis } from './agentCapacityDeferral.js';
import type { EpicCoverage } from './epicCoverageGit.js';
import { assessOmissions, type OmittedCoverage } from './epicCoverageOmissions.js';
import type { Logger } from 'pino';
import { buildAnalysisSafetySuffix, getAuthenticatedOctokit } from '@propr/core';
import type { Agent, AgentRegistry, AnalysisResult, AnalyzeOptions, SyntheticRoutingSession } from '@propr/core';
import {
    normalizeReviewRepositoryAccess, rewriteWorkspaceLinks, type AcceptanceCriterion, type ReasoningLevel, type ReviewRepositoryAccessMode,
} from '@propr/shared';
import type { Redis } from 'ioredis';
import { calculateReviewCost, resolveReviewerBudget, type ReviewBudgetSettings } from './reviewContextHelpers.js';
import { fitDotReviewPrompt } from './dotReviewPromptBudget.js';
import { buildReviewPromptWithinBudget, type ReviewPromptBudgetResult, type ReviewPromptOptions } from './reviewPromptBuilder.js';
import { changesSinceReviewPromptInputs, type ChangesSinceLastReview } from './reviewSinceLastReviewText.js';
import type { PreparedPRDiff } from './prDiffFormatting.js';
import { ReviewTokenEstimator, type ReviewTokenStatsCache } from './reviewTokenEstimator.js';
import type { EpicReviewScopeText } from './epicReviewPrompt.js';
import {
    analyzeReviewResponse, buildReviewErrorComment, formatReviewRejection, type ReviewRecordStartNumbers,
    type ReviewRepositoryAccessOutcome,
} from './reviewCommentFormatter.js';
import type { AcquireReviewRepositoryWorkspace, ReviewRepositoryWorkspace } from './reviewRepositoryWorkspace.js';
import { buildReviewCommentWithReservedRecordRanges } from './reviewFindingNumberAllocator.js';

const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;
const REVIEW_ANALYSIS_SAFETY_SUFFIX = buildAnalysisSafetySuffix('text', false, undefined);
/** The suffix the analysis runtime appends with repository inspection; only the path's presence matters. */
const repositoryAccessSafetySuffix = (workspacePath: string): string => buildAnalysisSafetySuffix('text', true, workspacePath);

export interface ReviewAssignment {
    agentAlias: string;
    model: string;
    label: string;
    /** Physical route selected before this reviewer's own input budget is resolved. */
    routingSession?: SyntheticRoutingSession;
    pin?: import('@propr/shared').UltrafixAgentPin;
    physicalAgentAlias?: string;
    physicalModel?: string;
}
export interface ReviewResult {
    assignment: ReviewAssignment;
    analysisResult: AnalysisResult;
    commentId?: number;
    commentUrl?: string;
    error?: string;
    prompt?: string;
    findingCount?: number;
    suggestionCount?: number;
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

/** The review would be partial: the prompt does not show every change. */
function isPartialPrompt(promptResult: ReviewPromptBudgetResult): boolean {
    return promptResult.prDiffTruncated === true || promptResult.missingPatchFiles.length > 0
        || promptResult.ioGuardOmittedFiles.length > 0 || promptResult.budgetOmittedFiles.length > 0;
}

type RepositoryAccessGrant = { outcome: ReviewRepositoryAccessOutcome; workspace?: ReviewRepositoryWorkspace };

/**
 * A read-only checkout of the reviewed head for this reviewer, or why it has
 * none. Only an agent that confines analysis to runtime-enforced read-only
 * repository tools gets one; the scout's sandbox is the limit.
 */
async function grantRepositoryAccess(agent: Agent, ctx: RunReviewsContext, logContext: Record<string, unknown>): Promise<RepositoryAccessGrant> {
    // A capability the agent declares (see `Agent.readOnlyRepositoryInspection`), not a list of agent types.
    if (agent.readOnlyRepositoryInspection !== true) {
        ctx.correlatedLogger.info({ ...logContext, agentType: agent.config.type },
            'Reviewer cannot run with a read-only workspace; reviewing without repository access');
        return { outcome: { status: 'unavailable', reason: 'this reviewer cannot run with a read-only workspace' } };
    }
    if (!ctx.acquireRepositoryWorkspace) {
        return { outcome: { status: 'unavailable', reason: 'the reviewed head could not be checked out' } };
    }
    try {
        const workspace = await ctx.acquireRepositoryWorkspace();
        return { outcome: { status: 'granted' }, workspace };
    } catch (error) {
        ctx.correlatedLogger.warn({ ...logContext, error: (error as Error).message },
            'Could not prepare the read-only review checkout; reviewing without repository access');
        return { outcome: { status: 'unavailable', reason: 'the reviewed head could not be checked out' } };
    }
}

/**
 * This reviewer's prompt and, when `pr_review_repository_access` asks for it,
 * its repository access. `partial` keys on this reviewer's own budget
 * selection: only a review that would otherwise omit changes gets the checkout.
 */
async function fitReviewerPrompt(
    agent: Agent, ctx: RunReviewsContext, buildPrompt: (workspacePath?: string) => ReviewPromptBudgetResult, logContext: Record<string, unknown>,
): Promise<{ promptResult: ReviewPromptBudgetResult } & Partial<RepositoryAccessGrant>> {
    const accessMode = normalizeReviewRepositoryAccess(ctx.reviewRepositoryAccess);
    const withoutAccess = accessMode === 'always' ? undefined : buildPrompt();
    if (withoutAccess && (accessMode === 'off' || !isPartialPrompt(withoutAccess))) return { promptResult: withoutAccess };
    const { outcome, workspace } = await grantRepositoryAccess(agent, ctx, { ...logContext, accessMode });
    if (!workspace) return { promptResult: withoutAccess ?? buildPrompt(), outcome };
    try {
        return { promptResult: buildPrompt(workspace.path), outcome, workspace };
    } catch (error) {
        await workspace.release();
        throw error;
    }
}

/** Prompt inputs shared by every reviewer of the job; each reviewer fits them to its own budget. */
function reviewPromptOptions(ctx: RunReviewsContext, sinceReviewOptions: Partial<ReviewPromptOptions>): ReviewPromptOptions {
    return {
        pullRequestNumber: ctx.pullRequestNumber, combinedCommentBody: ctx.combinedCommentBody, commentHistory: ctx.commentHistory,
        originalTaskSpec: ctx.originalTaskSpec, authorizedFollowups: ctx.authorizedFollowups, acceptanceCriteria: ctx.acceptanceCriteria,
        ...(ctx.scopeExclusions && { scopeExclusions: ctx.scopeExclusions }),
        acceptanceCriteriaOmittedIssues: ctx.acceptanceCriteriaOmittedIssues, acceptanceCriteriaUnparsedIssues: ctx.acceptanceCriteriaUnparsedIssues,
        repoOwner: ctx.repoOwner, repoName: ctx.repoName,
        instructions: ctx.commandInstructions, fileContents: ctx.fileContents, relatedContext: ctx.relatedContext,
        checkSummary: ctx.checkSummary, reviewPromptOverride: ctx.reviewPromptOverride,
        ...(ctx.epicPlan !== undefined && { epicPlan: ctx.epicPlan }),
        ...(ctx.epicSeams && { epicSeams: ctx.epicSeams }),
        // The rules are fixed; the issue lists are budgeted separately (compacted, then cut).
        ...epicScopeOptions(ctx.epicScope),
        epicPartialLine: ctx.epicPartialLine,
        epicCarriedFindings: ctx.epicCarriedFindings,
        declinedFindings: ctx.declinedFindings,
        addressedFindings: ctx.addressedFindings,
        ...sinceReviewOptions,
    };
}

/** The prompt options of an epic review scope: fixed rules, and issue lists in full and compact form. */
function epicScopeOptions(scope: EpicReviewScopeText | undefined): { epicScope?: string; epicScopeIssues?: string; epicScopeIssuesCompact?: string } {
    return scope ? { epicScope: scope.rules, epicScopeIssues: scope.issues, epicScopeIssuesCompact: scope.compactIssues } : {};
}

async function assignedReviewer(assignment: ReviewAssignment, alias: string, registry: AgentRegistry) {
    return assignment.pin ? (await import('./ultrafixPins.js')).requirePhysicalPin(assignment.pin, registry) : registry.getAgentByAlias(alias);
}

async function analyzeAsAssigned({ assignment, registry, agent }: { assignment: ReviewAssignment; registry: AgentRegistry; agent: Agent }, prompt: string, options: AnalyzeOptions) {
    // Never use a pool session for a pinned review; check again immediately before physical invocation.
    if (assignment.pin) return (await import('./ultrafixPins.js')).requirePhysicalPin(assignment.pin, registry).analyze(prompt, options);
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
    const agent = await assignedReviewer(assignment, executionAgentAlias, registry);
    if (!agent) {
        const errorMsg = `Agent not found for alias: ${agentAlias}`;
        correlatedLogger.error({ agentAlias }, errorMsg);
        return { assignment, analysisResult: { response: '', modelUsed: model, executionTimeMs: 0, success: false, error: errorMsg }, error: errorMsg };
    }

    // Built inside the try so a budget too small for the mandatory review
    // instructions is reported like any other review failure instead of
    // aborting the remaining reviewers.
    let reviewPrompt = '';
    let repositoryAccess: ReviewRepositoryAccessOutcome | undefined;
    let repositoryWorkspace: ReviewRepositoryWorkspace | undefined;
    const releaseRepositoryWorkspace = async (): Promise<void> => {
        const workspace = repositoryWorkspace;
        repositoryWorkspace = undefined;
        await workspace?.release();
    };
    try {
        const { capacity, ceiling } = resolveReviewerBudget({
            agentType: agent.config.type,
            model: executionModel,
            runtimeEnv: agent.config.envVars,
        }, ctx.reviewBudgetSettings);
        const sinceReview = changesSinceReviewPromptInputs(ctx.changesSinceReview);
        const promptOptions = reviewPromptOptions(ctx, sinceReview.options);
        const estimator = new ReviewTokenEstimator(capacity.tokenizerProfile, ctx.tokenStats);
        const buildPrompt = (workspacePath?: string): ReviewPromptBudgetResult => {
            const fit = (limit: number) => buildReviewPromptWithinBudget(
                workspacePath ? { ...promptOptions, repositoryAccess: true } : promptOptions,
                limit,
                workspacePath ? repositoryAccessSafetySuffix(workspacePath) : REVIEW_ANALYSIS_SAFETY_SUFFIX,
                { preparedDiff: ctx.preparedDiff, ...sinceReview.budget, estimator },
            );
            return agent.config.type === 'dot' ? fitDotReviewPrompt(fit, ceiling.ceiling) : fit(ceiling.ceiling);
        };

        const { promptResult, outcome, workspace } = await fitReviewerPrompt(agent, ctx, buildPrompt, { pullRequestNumber, agentAlias: executionAgentAlias });
        repositoryAccess = outcome;
        repositoryWorkspace = workspace;
        reviewPrompt = promptResult.prompt;
        // Sizes and reasons only: prompt text stays out of ordinary logs.
        const budgetLog = {
            pullRequestNumber,
            agentAlias: executionAgentAlias,
            agentType: agent.config.type,
            model: executionModel,
            capacitySource: capacity.source,
            contextWindow: capacity.contextWindow,
            outputReserve: capacity.outputReserve,
            runtimeOverheadReserve: capacity.runtimeOverheadReserve,
            safeInputTokens: capacity.safeInputTokens,
            budgetPercent: ceiling.percent,
            legacyMaxContextTokens: ceiling.legacyMaxContextTokens,
            ceilingLimitedBy: ceiling.limitedBy,
            maxContextTokens: ceiling.ceiling,
            tokenizerProfile: capacity.tokenizerProfile,
            estimatedTokens: promptResult.estimatedTokens,
            sectionTokens: promptResult.sectionTokens,
            missingPatchFileCount: promptResult.missingPatchFiles.length,
            ioGuardOmittedFileCount: promptResult.ioGuardOmittedFiles.length,
            budgetOmittedFileCount: promptResult.budgetOmittedFiles.length,
            repositoryAccess: repositoryAccess?.status ?? 'off',
        };
        if (promptResult.trimmedSections.length > 0) {
            correlatedLogger.warn({
                ...budgetLog,
                truncatedSections: promptResult.trimmedSections,
                trimReason: ceiling.limitedBy === 'legacy-cap' ? 'legacy token cap' : 'review context budget',
            }, 'Trimmed PR review context to fit token budget');
        } else {
            correlatedLogger.info(budgetLog, 'PR review context fits token budget');
        }

        const analyzeOptions: AnalyzeOptions = {
            model: executionModel,
            taskId,
            prNumber: pullRequestNumber,
            repository: `${repoOwner}/${repoName}`,
            executionType: 'pr-review',
            repositoryRevision: ctx.reviewedHead,
            responseFormat: 'text',
            ...dotReviewOptions(ctx.dotReviewRun, assignment),
            reasoningLevel: ctx.reasoningLevel,
            timeoutMs: REVIEW_TIMEOUT_MS,
            // The scout's sandbox: a read-only mount and read-only repository tools only.
            ...(repositoryWorkspace && { readOnlyWorkspacePath: repositoryWorkspace.path, allowReadOnlyCommands: true }),
        };
        const analysisResult = await runReviewAnalysis(() => analyzeAsAssigned({ assignment, registry, agent }, reviewPrompt, analyzeOptions));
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
            assignment, analysisResult, taskUrl, {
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
        return { assignment, analysisResult, commentId: reviewComment.data.id, commentUrl: reviewComment.data.html_url, prompt: reviewPrompt, findingCount, suggestionCount, isPartial, ...(coverage?.covered && { subReviewCoverage: coverage }), commentBody: body, repositoryAccess };
    } catch (reviewError) {
        propagatePinnedReviewError(assignment, reviewError);
        const errorMsg = (reviewError as Error).message;
        if (await isStoppedDotReview(agent.config.type, reviewError, ctx.dotReviewRun)) {
            return { assignment, analysisResult: { response: '', modelUsed: model, executionTimeMs: 0, success: false, error: errorMsg }, error: errorMsg };
        }
        correlatedLogger.error({ pullRequestNumber, model, error: errorMsg }, 'Review analysis failed');

        let errorComment: { data: { id: number; html_url: string } } | undefined;
        try {
            errorComment = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner: repoOwner, repo: repoName, issue_number: pullRequestNumber,
                body: buildReviewErrorComment(label, model, errorMsg),
            });
        } catch (commentError) {
            correlatedLogger.error({ error: (commentError as Error).message }, 'Failed to post review error comment');
        }

        return { assignment, analysisResult: { response: '', modelUsed: model, executionTimeMs: 0, success: false, error: errorMsg }, commentId: errorComment?.data.id, commentUrl: errorComment?.data.html_url, error: errorMsg, prompt: reviewPrompt, repositoryAccess };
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
    registry: AgentRegistry, assignments: ReviewAssignment[], pullRequestNumber: number, correlatedLogger: Logger,
): Promise<ReviewRoutingOutcome[]> {
    const saturated: Array<{ aliases: string[]; ceilings: Record<string, number> }> = [];
    const outcomes = await Promise.all(assignments.map(async (assignment): Promise<ReviewRoutingOutcome | null> => {
        try {
            const routingSession = registry.beginRoutingSession({ requestedAgentAlias: assignment.agentAlias, requestedModel: assignment.model, deferOnCapacity: true });
            const selection = await routingSession.select();
            return {
                status: 'routed' as const,
                assignment: { ...assignment, routingSession,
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
