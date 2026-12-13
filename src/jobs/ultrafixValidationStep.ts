/**
 * Ultrafix validation step
 *
 * An Ultrafix loop may run a finding validation (the `/validate` run) between
 * a review and the fix it calls for, so findings that cannot be reproduced are
 * declined instead of fixed. The loop's validation mode decides when:
 *
 * - `off`: never; the loop behaves as before validation existed.
 * - `static`: before each fix, for the selected findings whose evidence has no
 *   `executed:` provenance label. No validation runs when every selected
 *   finding was executed.
 * - `on_stall`: before each fix once the loop's stall count reaches
 *   {@link ULTRAFIX_VALIDATION_STALL_THRESHOLD}, for all selected findings.
 *
 * A validation is not a cycle: it never changes the review or fix count.
 * Findings a review raised again after a decline must be implemented, so they
 * are never sent to validation (which could decline them a second time).
 */

import {
    hasExecutedProvenance, ULTRAFIX_VALIDATION_STALL_THRESHOLD, type UltrafixValidationMode,
} from '@propr/shared';
import type { AIReviewComment } from './reviewCommentGatherer.js';
import type { NextActionDecision, UltrafixAction, UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { recordValidationDeclines, type UltrafixDeclinedFinding } from './ultrafixFindingDisputes.js';

/** What a completed validation step left for the fix. */
export interface UltrafixValidationResult {
    /** Selected findings still to fix; null when unknown (a failed run: the fix takes all of them). */
    remaining: number | null;
    /** Findings the validation declined (not reproduced, or out of scope). */
    declined: number;
    /** The validation run failed; nothing was declined. */
    failed?: boolean;
}

/** Loop-state fields of the validation step; optional so states saved before it load as `off`. */
export interface UltrafixValidationFields {
    /** When the loop validates findings before a fix; absent: `off`. */
    validationMode?: UltrafixValidationMode;
    /** Result of the last validation step, read when `lastAction` is `validate`. */
    lastValidation?: UltrafixValidationResult;
}

/**
 * Records a completed step's effect on the validation fields. A validation
 * declines its `not_reproduced` findings exactly like a fix decline (so a review
 * raising them again, and disputes, follow the same rules) and keeps its result;
 * without a result it failed, and the fix takes every selected finding. Any
 * other step clears the result.
 */
export function recordValidationStep(
    state: UltrafixValidationFields & Pick<UltrafixLoopState, 'findingLifecycle' | 'cycleCount'>,
    action: UltrafixAction,
    declined: readonly UltrafixDeclinedFinding[] = [],
    result?: UltrafixValidationResult,
): void {
    if (action !== 'validate') {
        delete state.lastValidation;
        return;
    }
    state.findingLifecycle = recordValidationDeclines(state.findingLifecycle ?? {}, declined, state.cycleCount);
    state.lastValidation = result ?? { remaining: null, declined: 0, failed: true };
}

/** Selected findings of a review a validation could check, by validation scope. */
export interface UltrafixValidationCandidates {
    /** Every selected finding that is not must-implement. */
    all: number;
    /** Of those, the findings without `executed:` evidence. */
    unexecuted: number;
}

/** The loop's mode; a state saved before validation existed has none and never validates. */
export function ultrafixValidationMode(state: Pick<UltrafixLoopState, 'validationMode'> | null | undefined): UltrafixValidationMode {
    return state?.validationMode ?? 'off';
}

/**
 * Whether a validation run precedes the fix a review just called for.
 * `candidates` counts the review's selected findings a validation could check.
 */
export function shouldValidateBeforeFix(
    state: Pick<UltrafixLoopState, 'validationMode' | 'stalledReviews'>,
    candidates: UltrafixValidationCandidates,
): boolean {
    switch (ultrafixValidationMode(state)) {
        case 'static':
            return candidates.unexecuted > 0;
        case 'on_stall':
            return (state.stalledReviews ?? 0) >= ULTRAFIX_VALIDATION_STALL_THRESHOLD && candidates.all > 0;
        default:
            return false;
    }
}

/** Turns the fix a review just called for into a validation when the loop's mode asks for one. */
export function insertValidationStep(
    decision: NextActionDecision,
    state: Pick<UltrafixLoopState, 'validationMode' | 'stalledReviews'>,
    completedAction: UltrafixAction,
    candidates: UltrafixValidationCandidates | undefined,
): void {
    if (completedAction !== 'review' || decision.action !== 'fix' || !candidates || !shouldValidateBeforeFix(state, candidates)) return;
    decision.action = 'validate';
    decision.reason = `Actionable review findings remain, next is validation before the fix (mode ${state.validationMode})`;
}

export type UltrafixInitialAction = 'review' | 'fix' | 'validate';

/**
 * The first step of a new loop: a review, or, when reviews with findings are
 * already pending, the fix they call for, preceded by a validation when the
 * loop's mode asks for one, exactly as after a review the loop ran itself.
 * A new loop has no stall count, so only `static` can validate here.
 */
export function initialUltrafixAction(
    hasPendingReviews: boolean,
    validationMode: UltrafixValidationMode | undefined,
    pendingReviewComments: readonly UltrafixValidationCandidateComment[] = [],
): UltrafixInitialAction {
    if (!hasPendingReviews) return 'review';
    // A new loop has declined nothing yet, so no pending finding is must-implement.
    const candidates = countValidationCandidates(pendingReviewComments);
    return shouldValidateBeforeFix({ validationMode, stalledReviews: 0 }, candidates) ? 'validate' : 'fix';
}

function maxCyclesReached(count: number, kind: 'review' | 'fix', maxCycles: number): NextActionDecision {
    return { action: null, reason: `Max cycles reached: ${count} ${kind} ${count === 1 ? 'step has' : 'steps have'} completed (limit ${maxCycles})` };
}

/**
 * After a validation: the fix runs on what is left, or, when the validation
 * declined every selected finding, the next review runs instead. A failed
 * validation leaves the count unknown, and the fix takes all selected findings.
 */
export function nextActionAfterValidation(
    state: Pick<UltrafixLoopState, 'lastValidation' | 'maxCycles' | 'pendingInstructionFix'>,
    reviewCount: number,
    fixCount: number,
): NextActionDecision {
    if (!state.pendingInstructionFix && state.lastValidation?.remaining === 0) {
        if (reviewCount >= state.maxCycles) return maxCyclesReached(reviewCount, 'review', state.maxCycles);
        return { action: 'review', reason: 'Validation declined every selected finding, next is review' };
    }
    if (fixCount >= state.maxCycles) return maxCyclesReached(fixCount, 'fix', state.maxCycles);
    return {
        action: 'fix',
        reason: state.lastValidation?.failed ? 'Validation failed, next is fix on all selected findings' : 'Findings remain after validation, next is fix',
    };
}

type FindingRef = { sourceCommentId: number; id: string };

function isRequired(required: readonly FindingRef[], commentId: number, findingId: string): boolean {
    return required.some(entry => entry.sourceCommentId === commentId && entry.id.toUpperCase() === findingId.toUpperCase());
}

/** The parts of a review comment that decide which of its findings a validation could check. */
export interface UltrafixValidationCandidateComment {
    id: number;
    actionableFindings: ReadonlyArray<{ id: string; evidence?: string | null }>;
}

/** Counts the findings of `comments` a validation could check. */
export function countValidationCandidates(
    comments: readonly UltrafixValidationCandidateComment[],
    mustImplement: readonly FindingRef[] = [],
): UltrafixValidationCandidates {
    const findings = comments.flatMap(comment => comment.actionableFindings
        .filter(finding => !isRequired(mustImplement, comment.id, finding.id)));
    return { all: findings.length, unexecuted: findings.filter(finding => !hasExecutedProvenance(finding.evidence)).length };
}

/**
 * The review comments narrowed to the findings an Ultrafix validation receives:
 * no must-implement finding, and under `static` only findings without
 * `executed:` evidence. Comments left without findings are dropped.
 */
export function selectUltrafixValidationComments(
    comments: readonly AIReviewComment[],
    mode: UltrafixValidationMode,
    mustImplement: readonly FindingRef[] = [],
): AIReviewComment[] {
    return comments
        .map(comment => ({
            ...comment,
            actionableFindings: comment.actionableFindings.filter(finding =>
                !isRequired(mustImplement, comment.id, finding.id)
                && (mode !== 'static' || !hasExecutedProvenance(finding.evidence))),
        }))
        .filter(comment => comment.actionableFindings.length > 0);
}
