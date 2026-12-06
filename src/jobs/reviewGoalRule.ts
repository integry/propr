import type { EffectiveReviewScore } from './reviewCommentFormatter.js';

/** The posted result of one reviewer, as the goal rule reads it. */
export interface GoalRuleResult {
    analysisResult: { success: boolean };
    commentId?: number;
    isPartial?: boolean;
}

export const positiveInteger = (value: unknown): number | null => {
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
export function jobReachedGoal(
    results: readonly GoalRuleResult[], reviews: ReadonlyArray<EffectiveReviewScore | null>, goal: number,
): boolean {
    if (results.length === 0) return false;
    const complete = results.every((result, index) =>
        result.analysisResult.success && result.commentId !== undefined && !result.isPartial && reviews[index] !== null);
    if (!complete || reviews.some(review => review!.blockerCount > 0)) return false;
    return reviews.every(review => review!.score >= goal);
}
