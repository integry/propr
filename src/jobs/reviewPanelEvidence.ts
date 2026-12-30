import type { ReviewAssignment, ReviewResult } from './prReviewRunner.js';
import { isPostedReview } from './reviewCompletionComment.js';

const key = (assignment: ReviewAssignment): string =>
    JSON.stringify([assignment.agentAlias.toLowerCase(), assignment.model.toLowerCase()]);
const hasCommentId = (result: ReviewResult): result is ReviewResult & { commentId: number } =>
    typeof result.commentId === 'number' && Number.isSafeInteger(result.commentId) && result.commentId > 0;

function missing(assignment: ReviewAssignment, panelFailure: NonNullable<ReviewResult['panelFailure']>): ReviewResult {
    return { assignment, panelFailure, analysisResult: { success: false, response: '', modelUsed: assignment.model, executionTimeMs: 0 } };
}

/**
 * The roster is fixed before routing, not inferred from responses. Normalize
 * it once for the receipt, check, score rows and settlement; a missing or
 * ambiguous seat must remain a failed seat. Metrics still use actual attempts.
 * A valid assigned blocker's comment remains eligible for the fix even when
 * a sibling result is absent, invalid or duplicated.
 */
export function captureReviewPanelEvidence(assignments: readonly ReviewAssignment[], requiredCount: number, results: readonly ReviewResult[]) {
    const required = Math.max(requiredCount, assignments.length);
    const roster = new Map(assignments.map(assignment => [key(assignment), assignment]));
    const assigned = results.filter(result => roster.has(key(result.assignment)));
    const ids = [...new Set(assigned.filter(result => hasCommentId(result) && isPostedReview(result)).map(result => result.commentId!))];
    const byId = new Map<number, number>();
    for (const result of assigned) if (hasCommentId(result)) byId.set(result.commentId, (byId.get(result.commentId) ?? 0) + 1);
    const effectiveResults = [...roster.values()].map((assignment): ReviewResult => {
        const seat = assigned.filter(result => key(result.assignment) === key(assignment));
        if (seat.length !== 1) return missing(assignment, seat.length === 0 ? 'missing' : 'duplicate');
        const result = seat[0];
        if (result.analysisResult.success && (!hasCommentId(result) || byId.get(result.commentId) !== 1)) {
            return missing(assignment, 'invalid_publication');
        }
        if (result.analysisResult.success && !isPostedReview(result)) {
            return { ...result, panelFailure: 'unpublishable',
                analysisResult: { ...result.analysisResult, success: false } };
        }
        return result;
    });
    while (effectiveResults.length < required) {
        const count = effectiveResults.length + 1;
        effectiveResults.push(missing({ agentAlias: 'unassigned', model: 'unassigned', label: `Unresolved reviewer ${count}` }, 'unavailable'));
    }
    // Unassigned outcomes never fill a seat or become review evidence.
    return {
        requiredCount: required,
        results: effectiveResults,
        commentIds: ids,
        complete: required > 0 && effectiveResults.length === required && ids.length === required
            && effectiveResults.every(result => hasCommentId(result) && isPostedReview(result)),
    };
}
