/**
 * Ultrafix Stall Stop
 *
 * Keeps the per-review score history of an Ultrafix loop and the number of
 * consecutive reviews since its best score last improved. When that count
 * reaches the instance `ultrafix_stall_limit`, the loop ends with the outcome
 * `stalled` before another fix runs: the reviews keep finding work, but the
 * score has stopped improving, so a person should look at the loop.
 *
 * The stall count is independent of model escalation: escalating the fix
 * model does not reset it. A partial review, or one that reported no score,
 * is recorded in the history but leaves the count unchanged.
 *
 * Loop state is JSON in Redis, so every field here is optional when read:
 * a state saved before this module existed starts with an empty history.
 */

import { getActionCounts, ultrafixStepCycle } from '@propr/shared';

/** One review of the loop, as kept in the loop state. */
export interface UltrafixScoreHistoryEntry {
    /** Cycle of the review (see ultrafixStepCycle). */
    cycle: number;
    /** Score the review reported, or null when it reported none. */
    score: number | null;
    /** Merge blockers the review raised. */
    blockers: number;
    /** The review had partial diff coverage and did not count toward the stall. */
    partial?: true;
}

/** Loop-state fields of the stall stop; all optional so earlier saved states load. */
export interface UltrafixStallFields {
    /** Every recorded review of the loop, oldest first. */
    scoreHistory?: UltrafixScoreHistoryEntry[];
    /** Consecutive counted reviews since the best score last improved. */
    stalledReviews?: number;
    /** Best score among the counted reviews. */
    stallBestScore?: number;
}

/** Default of `ultrafix_stall_limit`; 0 turns the stall stop off. */
export const DEFAULT_ULTRAFIX_STALL_LIMIT = 4;

/** Completion reason prefix of a loop ended by the stall stop. */
export const ULTRAFIX_STALLED_REASON = 'Review score stopped improving';

/** Most history entries kept, so a long loop's state stays small. */
const MAX_HISTORY_ENTRIES = 50;

/** The loop-state fields the cycle of a review is derived from (see ultrafixStepCycle). */
interface UltrafixCycleFields {
    reviewCount?: number;
    fixCount?: number;
    cycleCount: number;
    lastAction: 'review' | 'fix' | 'validate' | null;
    maxCycles: number;
}

/**
 * Record one completed review in the loop state: append it to the history and
 * update the stall count. A partial review or one without a score does not
 * change the count; a review that beats the best score resets it to zero.
 */
export function recordStallReview(
    state: UltrafixStallFields & UltrafixCycleFields,
    review: { score: number | null; blockers: number; isPartial: boolean },
): void {
    const cycle = ultrafixStepCycle({ ...getActionCounts(state), maxCycles: state.maxCycles }, { action: 'review', completed: true });
    const entry: UltrafixScoreHistoryEntry = {
        cycle, score: review.score, blockers: review.blockers,
        ...(review.isPartial ? { partial: true as const } : {}),
    };
    state.scoreHistory = [...(state.scoreHistory ?? []), entry].slice(-MAX_HISTORY_ENTRIES);
    if (review.isPartial || review.score === null) return;
    if (state.stallBestScore === undefined || review.score > state.stallBestScore) {
        state.stallBestScore = review.score;
        state.stalledReviews = 0;
        return;
    }
    state.stalledReviews = (state.stalledReviews ?? 0) + 1;
}

/** Decision of the stall stop: the loop ends with `stalled` instead of running another fix. */
export interface UltrafixStallDecision {
    action: null;
    reason: string;
    stalled: true;
}

/** The stall stop's decision, or null when the loop may go on (or the stop is off). */
export function reviewStallStop(state: UltrafixStallFields, stallLimit: number | undefined): UltrafixStallDecision | null {
    if (!stallLimit || stallLimit < 1) return null;
    const stalled = state.stalledReviews ?? 0;
    if (stalled < stallLimit) return null;
    const best = state.stallBestScore !== undefined ? ` since the best score of ${state.stallBestScore}/10` : '';
    return {
        action: null,
        stalled: true,
        reason: `${ULTRAFIX_STALLED_REASON}: no improvement for ${stalled} ${stalled === 1 ? 'review' : 'reviews'}${best} (stall limit ${stallLimit})`,
    };
}

/** Markdown table of the loop's review history: cycle, score and blocker count. */
export function scoreHistoryTable(history: readonly UltrafixScoreHistoryEntry[]): string {
    const rows = history.map(entry => {
        const score = entry.score === null ? '—' : `${entry.score}/10`;
        return `| ${entry.cycle} | ${score}${entry.partial ? ' (partial)' : ''} | ${entry.blockers} |`;
    });
    return ['| Cycle | Score | Blockers |', '| ---: | ---: | ---: |', ...rows].join('\n');
}

/** Stop-notice explanation of a loop ended by the stall stop. */
export function stalledNotice(state: UltrafixStallFields): string {
    const stalled = state.stalledReviews ?? 0;
    const history = state.scoreHistory ?? [];
    const table = history.length > 0 ? `\n\n${scoreHistoryTable(history)}\n\n` : ' ';
    return `The review score has not improved for ${stalled} ${stalled === 1 ? 'review' : 'reviews'}, so no further fix was scheduled.${table}`
        + 'A person should look at whether the findings are converging or whether the approach needs to change. '
        + 'Record a decision with `/scope`, then run `/ultrafix` to resume.';
}
