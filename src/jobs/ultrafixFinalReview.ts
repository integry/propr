import type { NextActionDecision, UltrafixAction, UltrafixLoopState } from './ultrafixOrchestrationService.js';
import type { ReviewOutputStatus } from './reviewCommentGatherer.js';

/** The publication receipt distinguishes a changed head from a no-op or blocked fix. */
export function recordFinalFix(state: UltrafixLoopState, action: UltrafixAction, publishedCommit?: string): void {
    if (action === 'fix' && publishedCommit && state.reviewCount >= state.maxCycles) state.terminalReviewCommit = publishedCommit;
}

/** The verification uses ordinary review machinery, not a second budget of fixes. */
export function afterFixDecision(state: UltrafixLoopState, reviewCount: number): NextActionDecision {
    if (state.terminalReviewCommit) return { action: 'review', reason: 'Verifying the last published fix outside the cycle budget' };
    if (reviewCount >= state.maxCycles) {
        return { action: null, reason: `Max cycles reached: ${reviewCount} ${reviewCount === 1 ? 'review step has' : 'review steps have'} completed (limit ${state.maxCycles})` };
    }
    return { action: 'review', reason: 'Last action was fix, next is review' };
}

/** A terminal review with no clean result can never schedule more work. */
export function terminalReviewStop(reviewStatus: ReviewOutputStatus): NextActionDecision {
    const detail = reviewStatus === 'invalid' ? 'invalid review output' : 'actionable findings remain';
    return { action: null, reason: `Final verification after the last published fix: ${detail}; no further fix is allowed` };
}

export function completionScore(state: UltrafixLoopState, score: number | null): number | null {
    // When verification had no score, don't reuse an earlier head's score.
    if (state.terminalReviewCommit) return score;
    return score ?? state.lastReviewScore ?? null;
}

/** Use the instance reviewer captured at start, even if the command omitted model=. */
export function withTerminalReviewer<T extends { ultrafixMeta?: { reviewModel?: string } }>(params: T, state: UltrafixLoopState): T {
    return state.terminalReviewCommit && state.reviewModel && params.ultrafixMeta
        ? { ...params, ultrafixMeta: { ...params.ultrafixMeta, reviewModel: state.reviewModel } }
        : params;
}
