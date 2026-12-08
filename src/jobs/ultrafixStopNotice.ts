import type { ReviewOutputStatus } from './reviewCommentGatherer.js';
import { disputedFindingsNotice, type UltrafixDisputedFinding } from './ultrafixFindingDisputes.js';
import type { UltrafixAction, UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { stalledNotice, type UltrafixStallFields } from './ultrafixStall.js';

/**
 * Shared opening of every "Ultrafix stopped before reaching its goal" comment:
 * the requested goal, the score of the loop's last review, and the cycle it
 * stopped in (numbered as on the PR status line, see ultrafixStepCycle).
 */
export function buildUltrafixStopNoticeHeader(input: {
    goal?: number;
    lastScore?: number | null;
    cycle?: number;
    maxCycles?: number;
}): string {
    const goal = input.goal !== undefined ? `Requested goal: ${input.goal}/10. ` : '';
    const score = typeof input.lastScore === 'number' ? `${input.lastScore}/10` : 'unknown';
    const cycle = input.cycle !== undefined
        ? `Stopped in cycle ${input.cycle}${input.maxCycles ? ` of ${input.maxCycles}` : ''}. `
        : '';
    return `⚠️ **Ultrafix stopped before reaching its goal.** ${goal}Last score: ${score}. ${cycle}`;
}

/** Plain-words explanation of a stop that did not reach the goal, for the stop notice. */
export function stopNoticeExplanation(input: {
    completedAction: UltrafixAction;
    reviewStatus: ReviewOutputStatus;
    isPartial: boolean;
    state: UltrafixLoopState;
    epicIncomplete: { mergedCount: number; totalCount: number } | null;
    blocked?: boolean;
    disputed: readonly UltrafixDisputedFinding[] | null;
    redact: (text: string) => string;
    styleFindingsOnly?: boolean;
    /** Score history and stall count of a loop ended by the stall stop. */
    stalled?: UltrafixStallFields | null;
    stopExplanation?: string;
}): string {
    const { epicIncomplete, disputed } = input;
    const cleanReviewMissedGoal = input.completedAction === 'review' && input.reviewStatus === 'valid_clean';
    if (epicIncomplete) {
        return `The review met the goal, but it was a partial epic review: only ${epicIncomplete.mergedCount} of ${epicIncomplete.totalCount} plan issues are merged into the epic branch, so it judged the progress so far and is not the final review of the epic. Run Ultrafix again once every plan issue is merged or skipped.`;
    }
    if (input.blocked) {
        return 'The fix step stopped on a blocker it could not resolve, so the loop was stopped instead of counting it as a completed fix. Resolve the blocker described in the fix comment, then restart Ultrafix.';
    }
    if (disputed) return disputedFindingsNotice(disputed, input.redact);
    if (input.stalled) return stalledNotice(input.stalled);
    if (input.styleFindingsOnly) {
        return 'Only stylistic findings remain, so no further fix was scheduled. Review them manually, or run `/fix` for the ones worth applying.';
    }
    if (input.state.escalation?.exhausted) return 'All available escalation models and reasoning levels stalled. Manual review and merge are now required.';
    if (cleanReviewMissedGoal && input.isPartial) {
        return 'The latest review had partial diff coverage, so it cannot establish merge readiness. Manual review and merge are now required.';
    }
    if (cleanReviewMissedGoal) return 'The review has no actionable blockers, so no fix was scheduled. Manual review and merge are now required.';
    return input.stopExplanation ?? 'Max cycles were exhausted, so manual review and merge are now required.';
}
