import { signalPullRequestStatus } from './pullRequestStatusSignal.js';
import type { Logger } from 'pino';
import type { Knex } from 'knex';
import { db, recordReviewScores, type ReviewScoreEpicProgress, type ReviewScoreInput } from '@propr/core';
import { effectiveReviewScore, type EffectiveReviewScore } from './reviewCommentFormatter.js';

interface ScoredReviewResult {
    assignment: { agentAlias: string; model: string; physicalAgentAlias?: string; physicalModel?: string };
    analysisResult: { success: boolean; response: string; modelUsed?: string };
    commentId?: number;
    isPartial?: boolean;
}

export interface ReviewScoreContext {
    repository: string;
    pullRequestNumber: number;
    taskId: string;
    headSha?: string | null;
    /** The same publication inputs the review comment used, so the stored score matches the published one. */
    hasCurrentCheckFailure?: boolean;
    changedFilePaths?: readonly string[];
    /** The Ultrafix history metadata of the cycle; absent for a plain `/review`. */
    ultrafix?: { ultrafixCycle?: unknown; ultrafixGoal?: unknown };
    /** Epic progress when the reviewed pull request is an epic PR whose plan resolved. */
    epic?: ReviewScoreEpicProgress;
}

const positiveInteger = (value: unknown): number | null => {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null;
};

/**
 * Whether the review job reached the Ultrafix goal, by the rules the loop
 * applies to the job's combined result (`getPendingReviewState`,
 * `hasReviewReachedGoal`): every reviewer must post a complete, valid, scored
 * review, a blocker from any reviewer takes precedence, and the job's score is
 * its lowest reviewer's, as the PR status shows it (`latestReviewRound`). One
 * reviewer's clean or higher score cannot pass a cycle another reviewer
 * blocked or scored below the goal, whichever posted last.
 */
function jobReachedGoal(
    results: readonly ScoredReviewResult[], reviews: ReadonlyArray<EffectiveReviewScore | null>, goal: number,
): boolean {
    if (results.length === 0) return false;
    const complete = results.every((result, index) =>
        result.analysisResult.success && result.commentId !== undefined && !result.isPartial && reviews[index] !== null);
    if (!complete || reviews.some(review => review!.blockerCount > 0)) return false;
    return reviews.every(review => review!.score >= goal);
}

/**
 * One row per reviewer whose response parsed into a valid scored review.
 * Failed or unpublishable reviews have no score, so they write nothing. The
 * score is the effective one the review comment publishes, including the
 * blocker cap and the current-head check cap. An Ultrafix cycle's rows also
 * carry the job's combined goal verdict.
 */
export function buildReviewScoreInputs(
    results: readonly ScoredReviewResult[], context: ReviewScoreContext, createdAt = new Date(),
): ReviewScoreInput[] {
    const reviews = results.map(result => result.analysisResult.success
        ? effectiveReviewScore(result.analysisResult.response, {
            hasCurrentCheckFailure: context.hasCurrentCheckFailure,
            changedFilePaths: context.changedFilePaths,
        })
        : null);
    const goal = context.ultrafix ? positiveInteger(context.ultrafix.ultrafixGoal) : null;
    // A partial epic review judged only the progress so far, so it never reaches the goal.
    const goalReached = goal === null ? (context.epic?.partial ? false : null)
        : !context.epic?.partial && jobReachedGoal(results, reviews, goal);
    // The rows share one timestamp and history orders ties by insertion, so
    // insert in publication order: the newest posted review is also the
    // latest stored row (the round's verdict reads every row of the job, see
    // latestReviewRound). Reviews that were never posted come first, in their
    // original order.
    const publicationOrder = results.map((_, index) => index).sort((left, right) =>
        (results[left].commentId ?? -Infinity) - (results[right].commentId ?? -Infinity) || left - right);
    return publicationOrder.flatMap(index => {
        const result = results[index];
        const review = reviews[index];
        if (!review) return [];
        return [{
            repository: context.repository,
            prNumber: context.pullRequestNumber,
            taskId: context.taskId,
            reviewerAgent: result.assignment.physicalAgentAlias || result.assignment.agentAlias || null,
            reviewerModel: result.analysisResult.modelUsed || result.assignment.physicalModel || result.assignment.model || null,
            score: review.score,
            blockerCount: review.blockerCount,
            blockerCategoryCounts: review.blockerCategoryCounts,
            suggestionCount: review.suggestionCount,
            source: context.ultrafix ? 'ultrafix' as const : 'review' as const,
            cycleNumber: context.ultrafix ? positiveInteger(context.ultrafix.ultrafixCycle) : null,
            goal,
            goalReached,
            headSha: context.headSha ?? null,
            createdAt,
            ...(context.epic && { epic: context.epic }),
        }];
    });
}

/** Persist parsed scores. Analytics are best effort and never fail the review. */
export async function persistReviewScores(
    results: readonly ScoredReviewResult[], context: ReviewScoreContext, logger: Logger, database: Knex = db,
): Promise<number> {
    const inputs = buildReviewScoreInputs(results, context);
    if (inputs.length === 0) return 0;
    try {
        const recorded = await recordReviewScores(database, inputs);
        // A new review score can move the pull request status (below or at the goal).
        signalPullRequestStatus(inputs[0].repository, inputs[0].prNumber);
        return recorded;
    } catch (error) {
        logger.warn({ error: (error as Error).message, taskId: context.taskId, pullRequestNumber: context.pullRequestNumber },
            'Failed to persist review scores');
        return 0;
    }
}
