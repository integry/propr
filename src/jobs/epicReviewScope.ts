/**
 * Resolves the objective and epic plan scope a pull request review runs against,
 * and keeps it across Ultrafix cycles.
 */
import type { Logger } from 'pino';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { epicReviewScoreProgress, getBotUsername, resolveEpicReviewContext, type getAuthenticatedOctokit } from '@propr/core';
import type { CommentJobData, ReviewScoreEpicProgress } from '@propr/core';
import type { PRData } from './reviewContextHelpers.js';
import { retainOriginalReviewScope } from './ultrafixReviewScope.js';
import { buildEpicReviewObjective, formatEpicReviewPlan, formatEpicReviewScope, partialEpicReviewLine } from './epicReviewPrompt.js';
import { collectEpicSeams, type EpicSeams, type EpicSeamsGitHub } from './epicReviewSeams.js';
import { formatEpicCarriedFindings, loadEpicCarriedFindings, selectEpicCarriedIssues } from './epicCarriedFindings.js';

/**
 * An epic PR with a resolvable plan is reviewed as an integration of its plan
 * issues: the plan, not the epic PR body, is the objective. Every review cycle
 * (/review and Ultrafix) comes through here. Any other pull request keeps the
 * given objective and has no epic plan. Merged issues whose review left its
 * goal unreached or blockers open carry their latest review's findings.
 */
export async function resolveReviewScope(
    prData: PRData,
    ref: {
        repoOwner: string; repoName: string; pullRequestNumber: number;
        octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
        changedFiles: readonly string[]; reviewer: { login: string } | null | undefined;
    },
    objective: string, correlatedLogger: Logger,
): Promise<ReviewScope> {
    const context = await resolveEpicReviewContext(`${ref.repoOwner}/${ref.repoName}`, {
        number: ref.pullRequestNumber, headBranch: prData.data.head.ref, headSha: prData.data.head.sha ?? null,
    });
    // A non-epic review makes no further GitHub calls.
    if (!context) return { objective };
    const epicProgress = epicReviewScoreProgress(context);
    correlatedLogger.info({ pullRequestNumber: ref.pullRequestNumber, draftId: context.plan.draftId, issueCount: context.issues.length,
        mergedCount: epicProgress.mergedCount, partial: epicProgress.partial },
    epicProgress.partial ? 'Reviewing incomplete epic pull request as a partial integration review of its merged plan issues'
        : 'Reviewing epic pull request as an integration of its plan issues');
    const epicSeams = await collectEpicSeams(ref.octokit as unknown as EpicSeamsGitHub, context, {
        repoOwner: ref.repoOwner, repoName: ref.repoName, changedFiles: ref.changedFiles, logger: correlatedLogger,
    });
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
        ...(epicSeams && { epicSeams }),
        ...(epicCarriedFindings && { epicCarriedFindings }),
    };
}

/**
 * An Ultrafix review keeps its scope across cycles: a resolved plan replaces a fallback
 * objective captured while the plan could not be read, and a retained epic objective keeps
 * its plan, scope, progress and carried findings when a later cycle cannot read it. A `/review`
 * uses the scope as read.
 */
export async function retainReviewScope(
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
export function partialEpicCounts(progress: ReviewScoreEpicProgress | undefined): { mergedCount: number; totalCount: number } | undefined {
    return progress?.partial ? { mergedCount: progress.mergedCount, totalCount: progress.totalCount } : undefined;
}

export interface ReviewScope {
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
    /** Seam files and unreviewed commits of this head; read on every cycle and never retained. */
    epicSeams?: EpicSeams;
}
