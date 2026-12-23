import { buildAnalysisSafetySuffix, type Agent } from '@propr/core';
import { normalizeReviewRepositoryAccess } from '@propr/shared';
import { fitDotReviewPrompt } from './dotReviewPromptBudget.js';
import type { EpicReviewScopeText } from './epicReviewPrompt.js';
import type { RunReviewsContext } from './prReviewRunner.js';
import type { ReviewRepositoryAccessOutcome } from './reviewCommentFormatter.js';
import { resolvePhysicalReviewerBudget } from './reviewContextHelpers.js';
import { buildReviewPromptWithinBudget, type ReviewPromptBudgetResult, type ReviewPromptOptions } from './reviewPromptBuilder.js';
import type { ReviewRepositoryWorkspace } from './reviewRepositoryWorkspace.js';
import { changesSinceReviewPromptInputs } from './reviewSinceLastReviewText.js';
import { ReviewTokenEstimator } from './reviewTokenEstimator.js';

const REVIEW_ANALYSIS_SAFETY_SUFFIX = buildAnalysisSafetySuffix('text', false, undefined);
/** The suffix the analysis runtime appends with repository inspection; only the path's presence matters. */
const repositoryAccessSafetySuffix = (workspacePath: string): string => buildAnalysisSafetySuffix('text', true, workspacePath);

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
        repoOwner: ctx.repoOwner, repoName: ctx.repoName, instructions: ctx.commandInstructions,
        fileContents: ctx.fileContents, relatedContext: ctx.relatedContext, checkSummary: ctx.checkSummary, reviewPromptOverride: ctx.reviewPromptOverride,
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

export async function prepareReviewAttempt(agent: Agent, executionModel: string, executionAgentAlias: string, ctx: RunReviewsContext) {
    const { pullRequestNumber, correlatedLogger } = ctx;
    const { capacity, ceiling } = await resolvePhysicalReviewerBudget(agent, executionModel, ctx.reviewBudgetSettings);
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
        repositoryAccess: outcome?.status ?? 'off',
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

    return { promptResult, outcome, workspace };
}
