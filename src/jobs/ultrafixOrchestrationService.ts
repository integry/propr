import { afterFixDecision, terminalReviewStop, recordFinalFix, completionScore } from './ultrafixFinalReview.js';
/**
 * Ultrafix Orchestration Service
 *
 * Manages persisted loop state for ultrafix cycles per PR in Redis.
 * Independent from webhook/controller code — reusable by comment intake,
 * job completion, and check-run hooks.
 */

import type { Redis } from 'ioredis';
import type { RetainedEpicReview } from './ultrafixReviewScope.js';
import { signalPullRequestStatus } from './pullRequestStatusSignal.js';
import type { UltrafixEscalationState } from './ultrafixEscalationPolicy.js';
import type { ReviewOutputStatus } from './reviewCommentGatherer.js';
import { hasOnlyStyleFindings, type ReviewFindingCategory } from './reviewFindingCategory.js';
import { isUltrafixAutomaticWorkCurrent, replaceUltrafixStateIfUnchanged, saveUltrafixStateIfCurrent } from './ultrafixAutomaticWorkEpoch.js';
import { randomUUID } from 'node:crypto';
import {
    disputedFindingsReason, ensureLifecycleEntry, linkReraisedFindings, settleSelectedFindings,
    type UltrafixDeclinedFinding, type UltrafixDisputedFinding, type UltrafixUnresolvedFinding, type UltrafixReviewFinding,
} from './ultrafixFindingDisputes.js';
import { commitStartedLoopState } from './ultrafixDeferredContinuationStore.js';
import { recordStallReview, reviewStallStop, type UltrafixStallFields } from './ultrafixStall.js';
import { initialUltrafixAction, nextActionAfterValidation, recordValidationStep, type UltrafixInitialAction, type UltrafixValidationCandidateComment as PendingReviewComment,
    type UltrafixValidationFields, type UltrafixValidationResult } from './ultrafixValidationStep.js';
import { ultrafixInstructionText, type StoredUltrafixRoles, getActionCounts, ultrafixStepCycle, type UltrafixOutcome, type UltrafixValidationMode } from '@propr/shared';
export { getActionCounts } from '@propr/shared';
import { ultrafixEndedEvent, ultrafixOutcomeFromCompletion, ultrafixStartedEvent, writeUltrafixJournalEvent as journal } from './ultrafixJournal.js';
export {
    clearDeferredContinuationIfCurrent, clearUltrafixStateIfCurrent, getUltrafixAutomaticWorkEpoch,
    getUltrafixAutomaticWorkEpochKey, getUltrafixDeferredKey, hasUltrafixAutomaticWork,
    invalidateUltrafixAutomaticWork, invalidateUltrafixAutomaticWorkForComment,
    isUltrafixAutomaticWorkCurrent, saveUltrafixStateIfCurrent,
} from './ultrafixAutomaticWorkEpoch.js';
export {
    claimDeferredContinuation, claimDeferredContinuationIfUnchanged, clearDeferredContinuation, commitStartedLoopState,
    clearRearmRetryIfClaimHeld, getUltrafixRearmRetryKey, listDeferredContinuationKeys, listRearmRetryKeys,
    loadDeferredContinuation, loadDeferredContinuationSnapshot, loadRearmRetry, loadRearmRetryRaw,
    parseDeferredKey, parseRearmRetryKey, saveDeferredContinuation, saveRearmRetryUnlessClaimTaken,
} from './ultrafixDeferredContinuationStore.js';
export type { UltrafixClaimedStep, UltrafixDeferredContinuation, UltrafixRearmRetry } from './ultrafixDeferredContinuationStore.js';
export {
    areChecksReadyForUltrafix, checkReadiness, hasFollowUpJobsForPR, hasPendingBatchedComments, isCooldownElapsed,
} from './ultrafixReadinessPolicy.js';

// --- Interfaces ---

import type { UltrafixLoopWaitFields } from './ultrafixDiskPressureWait.js';

/** `validate`: a finding validation before a fix; it is not counted as a step of a cycle. */
export type UltrafixAction = 'review' | 'fix' | 'validate';

// Its stop-notice fields (`lastScore`, `diskPressureWait`) live in `ultrafixDiskPressureWait.ts`,
// its score history and stall count in `ultrafixStall.ts`.
// Its validation mode and last validation result live in `ultrafixValidationStep.ts`.
export interface UltrafixLoopState extends StoredUltrafixRoles, UltrafixLoopWaitFields, UltrafixStallFields, UltrafixValidationFields {
    /** Repository owner */
    owner: string;
    /** Repository name */
    repo: string;
    /** Pull request number */
    pr: number;
    /** Target review score (1–10) */
    goal: number;
    /** Maximum allowed cycles before stopping */
    maxCycles: number;
    /** Seconds to pause between actions */
    pauseSeconds: number;
    /** Model to use for reviews (empty string = default), plus optional `/ultrafix reviewers=<N>` override */
    reviewModel: string; reviewPanelSize?: number;
    /** Current cycle number (starts at 0, incremented after each fix) */
    cycleCount: number;
    /** Number of completed review steps in this loop */
    reviewCount: number;
    /** A published fix exhausted the review budget; exactly one read-only verification remains. */
    terminalReviewCommit?: string;
    /** Number of completed fix steps in this loop */
    fixCount: number;
    /** Last action taken */
    lastAction: UltrafixAction | null;
    /** ISO timestamp of last action */
    lastActionTimestamp: string | null;
    /** Whether the loop is currently active */
    active: boolean;
    /** Automatic-work epoch that owns this loop state. */
    workEpoch: number;
    /** GitHub comment ID of the `/ultrafix` command that started this loop. */
    sourceCommentId?: number;
    sourceCommentType?: 'issue' | 'review';
    /** Lines written beneath `/ultrafix`; applied to every review and fix cycle. */
    instructions?: string;
    /** Explicit work still owed until this loop completes its first fix. */
    pendingInstructionFix?: true;
    /** GitHub user who started the loop, for attribution of its later steps. */
    userId?: string;
    /** In-progress terminal claim: no completion until the reviewed head is reverified after CAS. */
    reviewCompletionClaim?: { nonce: string; headSha: string };
    /** Successful completion authorizes only this exact reviewed head. */
    completedHeadSha?: string;
    /** Terminal result once the loop has stopped. */
    completionStatus: 'succeeded' | 'failed' | null;
    /** Why the loop stopped. */
    completionReason: string | null;
    /** Final review score observed when the loop stopped. */
    finalScore: number | null;
    /** Score of the latest review of this loop that reported one. */
    lastReviewScore?: number | null;
    /** Cycle the loop stopped in (see ultrafixStepCycle); set once it reaches a terminal state. */
    finalCycle?: number;
    /** ISO timestamp when the loop reached a terminal state. */
    completedAt: string | null;
    /** Original PR/issue objective captured once and reused unchanged. */
    originalScope?: string;
    /** Whether originalScope has been captured, including when it was empty. */
    originalScopeCaptured?: boolean;
    /** Whether originalScope is a resolved epic plan objective rather than the PR body or linked-issue fallback. */
    originalScopeIsEpic?: boolean;
    /** The plan and progress section last resolved with the epic originalScope, reused when a later cycle cannot resolve the plan. */
    originalScopeEpicPlan?: string;
    /** Epic review scope, partial line and progress read with originalScopeEpicPlan, reused with it. */
    originalScopeEpicReview?: RetainedEpicReview;
    /** The unresolved findings from issue reviews last resolved with the epic plan, reused with it. */
    originalScopeEpicCarriedFindings?: string;
    /** Per-review actionable finding lifecycle, keyed by comment ID and F# ID. */
    findingLifecycle?: Record<string, UltrafixFindingLifecycle>;
    escalation?: UltrafixEscalationState;
    escalationBestScore?: number;
    /**
     * Step jobs that failed for good in a row, and how many steps the loop
     * had completed then; a step completed since resets the streak.
     */
    failedStepStreak?: { completedSteps: number; count: number };
}

export interface UltrafixFindingLifecycle {
    id: string;
    sourceCommentId: number;
    title: string;
    /** `declined`: the fix cycle declined it; it stays declined unless a review raises it again. */
    status: 'open' | 'selected' | 'addressed' | 'declined' | 'resolved';
    firstSeenCycle: number;
    lastSeenCycle: number;
    /** The implementer's decline, when the status is `declined`. */
    decline?: { reason: string; explanation: string };
    /** Key of the declined finding this record raises again (its chain root); absent on ordinary records. */
    reraisesKey?: string;
    /** On a record raising a decline again: which raise-again it is (1, 2…). On a chain root: raises so far. */
    reraiseCount?: number;
}

export interface NextActionDecision {
    /** The next action to take, or null if the loop should stop */
    action: UltrafixAction | null;
    /** Reason for the decision */
    reason: string;
    /** The loop stops because every remaining blocker is stylistic. */
    styleFindingsOnly?: boolean;
    /** The loop stops because these findings were raised a third time after a decline. */
    disputedFindings?: UltrafixDisputedFinding[];
    /** The loop stops because the review score has stopped improving (see ultrafixStall.ts). */
    stalled?: true;
}

/** Stop reason of a loop whose review left only `style` blockers. */
export const ULTRAFIX_STYLE_FINDINGS_ONLY_REASON = 'Only stylistic findings remain; no further fix was scheduled';

/** Review facts beyond its status that the next-action decision reads. */
export interface ReviewDecisionInput {
    isPartial?: boolean;
    /** Categories of the review's remaining blockers, one entry per blocker. */
    findingCategories?: readonly ReviewFindingCategory[];
    /** The review's findings raised a third time after a decline (see ultrafixFindingDisputes.ts). */
    disputedFindings?: readonly UltrafixDisputedFinding[];
    /** Instance `ultrafix_stall_limit`; 0 or absent turns the stall stop off. */
    stallLimit?: number;
}

export interface StartLoopOptions extends StoredUltrafixRoles {
    owner: string; repo: string; pr: number;
    goal?: number; maxCycles?: number; pauseSeconds?: number;
    reviewModel?: string; reviewPanelSize?: number;
    /** Validation before fixes; absent: `off`. */
    validation?: UltrafixValidationMode;
    workEpoch?: number;
    /** GitHub comment ID of the `/ultrafix` command starting this loop. */
    sourceCommentId?: number;
    sourceCommentType?: 'issue' | 'review';
    /** Lines written beneath `/ultrafix`, kept so a recovered loop still applies them. */
    instructions?: string;
    /** GitHub user who started the loop. */
    userId?: string;
}

export interface UltrafixReadinessResult {
    ready: boolean;
    reasons: string[];
    /** Exact-head CI observation when blocking checks held the next step back. */
    ci?: UltrafixCiObservation;
}

export interface UltrafixCheckStatus {
    count: number;
    allPassing: boolean;
    anyPending: boolean;
    anyFailed: boolean;
    /** Blocking checks that failed / are still queued or running; nonBlockingChecks are never listed. */
    blockingFailed?: string[];
    blockingPending?: string[];
}

export type UltrafixCiObservation = { headSha: string; status: UltrafixCheckStatus };

// --- Constants ---

const KEY_PREFIX = 'ultrafix:state';
const DEFAULT_GOAL = 7;
const DEFAULT_MAX_CYCLES = 5;
const DEFAULT_PAUSE_SECONDS = 60;

// --- Key helper ---

export function getUltrafixStateKey(owner: string, repo: string, pr: number): string {
    return `${KEY_PREFIX}:${owner}:${repo}:${pr}`;
}

// --- State defaults ---

export function createDefaultState(options: StartLoopOptions): UltrafixLoopState {
    return {
        owner: options.owner,
        repo: options.repo,
        pr: options.pr,
        goal: options.goal ?? DEFAULT_GOAL,
        maxCycles: options.maxCycles ?? DEFAULT_MAX_CYCLES,
        pauseSeconds: options.pauseSeconds ?? DEFAULT_PAUSE_SECONDS,
        reviewModel: options.reviewModel ?? '', ...(options.reviewPanelSize !== undefined && { reviewPanelSize: options.reviewPanelSize }),
        ...(options.validation && options.validation !== 'off' ? { validationMode: options.validation } : {}),
        ...(options.fixModel && { fixModel: options.fixModel }), ...(options.pins && { pins: options.pins }),
        cycleCount: 0, reviewCount: 0, fixCount: 0,
        lastAction: null,
        lastActionTimestamp: null,
        active: true,
        workEpoch: options.workEpoch ?? 0, ...(options.sourceCommentId !== undefined ? { sourceCommentId: options.sourceCommentId } : {}),
        ...(options.sourceCommentType ? { sourceCommentType: options.sourceCommentType } : {}),
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...(options.userId ? { userId: options.userId } : {}),
        completionStatus: null,
        completionReason: null,
        finalScore: null,
        completedAt: null,
        originalScopeCaptured: false,
        findingLifecycle: {},
    };
}

// --- Decision logic ---

// A loop's first step: a review, or with pending reviews the fix, preceded by the validation its mode asks for.
export { initialUltrafixAction as determineInitialAction, type UltrafixInitialAction } from './ultrafixValidationStep.js';

/**
 * A review only reaches the requested Ultrafix goal when it is both clean and
 * has complete diff coverage and an explicit score at or above the configured
 * target.
 */
export function hasReviewReachedGoal(
    reviewStatus: ReviewOutputStatus,
    currentScore: number | null,
    goal: number,
    isPartial: boolean = false,
): boolean {
    return !isPartial && reviewStatus === 'valid_clean' && currentScore !== null && currentScore >= goal;
}

/** A review with blockers that still ends the loop: disputed findings, only stylistic ones, or a stalled score. */
function reviewFindingsStop(state: UltrafixLoopState, { findingCategories = [], disputedFindings = [], stallLimit }: ReviewDecisionInput): NextActionDecision | null {
    // A finding declined, raised again, not resolved and raised a third time
    // would only cycle: implementer and reviewer disagree, a person decides.
    if (disputedFindings.length > 0) {
        return { action: null, reason: disputedFindingsReason(disputedFindings), disputedFindings: [...disputedFindings] };
    }
    // Stylistic blockers alone never owe another fix: the review counts as
    // clean for continuation, while score and goal rules stay unchanged.
    if (hasOnlyStyleFindings(findingCategories.map(category => ({ category })))) {
        return { action: null, reason: ULTRAFIX_STYLE_FINDINGS_ONLY_REASON, styleFindingsOnly: true };
    }
    // The score has not improved for `stallLimit` reviews: end before another fix.
    return reviewStallStop(state, stallLimit);
}

/**
 * Determine whether the loop should continue and what action to take next.
 */
export function determineNextAction(
    state: UltrafixLoopState,
    currentScore: number | null,
    reviewStatus: ReviewOutputStatus = 'invalid',
    review: boolean | ReviewDecisionInput = false,
): NextActionDecision {
    const { reviewCount, fixCount } = getActionCounts(state);
    const reviewInput: ReviewDecisionInput = typeof review === 'boolean' ? { isPartial: review } : review;


    if (!state.active) {
        return { action: null, reason: 'Loop is inactive' };
    }

    // Determine next action based on last action
    if (state.lastAction === null) {
        return { action: 'review', reason: 'No previous action, starting with review' };
    }

    if (state.lastAction === 'review') {
        if (reviewStatus === 'valid_clean') {
            if (reviewInput.isPartial) {
                return {
                    action: null,
                    reason: 'Review reports no actionable findings but had partial diff coverage; stopping for manual review',
                };
            }
            if (hasReviewReachedGoal(reviewStatus, currentScore, state.goal, reviewInput.isPartial)) {
                return {
                    action: null,
                    reason: `Valid review reports no actionable findings and score ${currentScore}/10 reaches goal ${state.goal}/10`,
                };
            }
            const scoreDetail = currentScore === null
                ? 'no score was reported'
                : `score ${currentScore}/10 is below goal ${state.goal}/10`;
            return {
                action: null,
                reason: `Valid review reports no actionable findings, but ${scoreDetail}; stopping for manual review`,
            };
        }
        if (state.terminalReviewCommit) return terminalReviewStop(reviewStatus);
        if (reviewStatus === 'invalid') {
            if (reviewCount >= state.maxCycles) {
                return { action: null, reason: `Invalid review output and max review attempts reached (${state.maxCycles})` };
            }
            return { action: 'review', reason: 'Review output is invalid, retrying review' };
        }
        const findingsStop = reviewFindingsStop(state, reviewInput);
        if (findingsStop) return findingsStop;
        if (fixCount >= state.maxCycles) {
            return { action: null, reason: `Max cycles reached: ${fixCount} ${fixCount === 1 ? 'fix step has' : 'fix steps have'} completed (limit ${state.maxCycles})` };
        }
        return { action: 'fix', reason: 'Actionable review findings remain, next is fix' };
    }

    if (state.lastAction === 'validate') return nextActionAfterValidation(state, reviewCount, fixCount);

    return afterFixDecision(state, reviewCount);
}

// --- Redis persistence ---

export async function saveState(redis: Redis, state: UltrafixLoopState): Promise<void> {
    const key = getUltrafixStateKey(state.owner, state.repo, state.pr);
    await redis.set(key, JSON.stringify(state));
    signalPullRequestStatus(`${state.owner}/${state.repo}`, state.pr);
}

export async function loadState(redis: Redis, owner: string, repo: string, pr: number): Promise<UltrafixLoopState | null> {
    const key = getUltrafixStateKey(owner, repo, pr);
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as UltrafixLoopState;
}

export async function clearState(redis: Redis, owner: string, repo: string, pr: number): Promise<void> {
    const key = getUltrafixStateKey(owner, repo, pr);
    await redis.del(key);
}

export async function loadOwnedState(
    redis: Redis,
    identity: { owner: string; repo: string; pr: number },
    workEpoch?: number,
): Promise<UltrafixLoopState | null> {
    const state = await loadState(redis, identity.owner, identity.repo, identity.pr);
    if (!state) return null;
    // State persisted before epoch fencing belongs to the original epoch.
    state.workEpoch = typeof state.workEpoch === 'number' ? state.workEpoch : 0;
    if (workEpoch !== undefined && state.workEpoch !== workEpoch) return null;
    return state;
}

export async function saveOwnedState(redis: Redis, state: UltrafixLoopState, workEpoch?: number): Promise<boolean> {
    if (workEpoch === undefined) {
        await saveState(redis, state);
        return true;
    }
    if (state.workEpoch !== workEpoch) return false;
    const saved = await saveUltrafixStateIfCurrent(redis, { owner: state.owner, repo: state.repo, pr: state.pr }, workEpoch, JSON.stringify(state));
    if (saved) signalPullRequestStatus(`${state.owner}/${state.repo}`, state.pr);
    return saved;
}

// --- High-level helpers ---

/**
 * Start a new ultrafix loop. Writes initial state to Redis.
 * Returns the created state.
 */
// `pendingReviewComments` decide whether a validation precedes the first fix.
export async function startLoop(redis: Redis, options: StartLoopOptions, hasPendingReviews: boolean,
    pendingReviewComments?: readonly PendingReviewComment[]): Promise<{ state: UltrafixLoopState; initialAction: UltrafixInitialAction }> {
    const state = createDefaultState(options);
    if (ultrafixInstructionText(options.instructions)) state.pendingInstructionFix = true;
    const initialAction = initialUltrafixAction(hasPendingReviews || !!state.pendingInstructionFix, state.validationMode, pendingReviewComments);
    state.lastAction = initialAction;
    state.lastActionTimestamp = new Date().toISOString();
    const saved = options.workEpoch === undefined
        ? await saveOwnedState(redis, state)
        : await commitStartedLoopState(
            redis,
            { owner: state.owner, repo: state.repo, pr: state.pr },
            options.workEpoch,
            { key: getUltrafixStateKey(state.owner, state.repo, state.pr), serialized: JSON.stringify(state) },
        );
    if (!saved) throw new Error('Ultrafix startup was superseded before state commit');
    await journal(ultrafixStartedEvent(state));
    signalPullRequestStatus(`${state.owner}/${state.repo}`, state.pr);
    return { state, initialAction };
}

/**
 * Record that an action was completed and advance the cycle count if appropriate.
 */
// `declinedFindings`: findings the completed fix declined; recorded as `declined`, not `addressed`.
// `unresolvedFindings`: findings whose decline was refused; they stay `open`, not `addressed`.
// `validation`: what a completed validation step left; a validation is not counted as a step.
export async function recordAction(redis: Redis, params: {
    owner: string; repo: string; pr: number; action: UltrafixAction; workEpoch?: number; publishedFixCommit?: string;
    declinedFindings?: readonly UltrafixDeclinedFinding[]; unresolvedFindings?: readonly UltrafixUnresolvedFinding[]; validation?: UltrafixValidationResult;
    canRecord?: () => Promise<boolean>;
}): Promise<UltrafixLoopState | null> {
    const { owner, repo, pr, action, workEpoch } = params;
    const state = await loadOwnedState(redis, { owner, repo, pr }, workEpoch);
    if (!state) return null;

    const { reviewCount, fixCount } = getActionCounts(state);
    state.lastAction = action;
    state.lastActionTimestamp = new Date().toISOString();

    state.reviewCount = reviewCount + (action === 'review' ? 1 : 0);
    if (action === 'fix') delete state.pendingInstructionFix;
    state.fixCount = fixCount + (action === 'fix' ? 1 : 0);
    state.cycleCount = Math.min(state.reviewCount, state.fixCount);
    recordFinalFix(state, action, params.publishedFixCommit);

    if (action === 'fix' && state.findingLifecycle) settleSelectedFindings(state.findingLifecycle, params.declinedFindings, params.unresolvedFindings);
    recordValidationStep(state, action, params.declinedFindings, params.validation);

    if (params.canRecord && !await params.canRecord()) return null;
    return await saveOwnedState(redis, state, workEpoch) ? state : null;
}

/**
 * Capture the original objective once; later cycles always receive this value. A review whose
 * scope may be an epic plan uses retainOriginalReviewScope (ultrafixReviewScope.ts) instead.
 */
export async function retainOriginalScope(
    redis: Redis,
    params: { owner: string; repo: string; pr: number; scope: string; workEpoch?: number },
): Promise<string> {
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return params.scope;

    if (state.originalScopeCaptured === true) return state.originalScope ?? '';
    // Preserve populated legacy state; an empty legacy placeholder was not captured.
    state.originalScope ||= params.scope;
    const saved = await saveOwnedState(redis, { ...state, originalScopeCaptured: true }, params.workEpoch);
    if (!saved) return params.scope;
    return state.originalScope ?? '';
}

/** Record the blockers emitted by a review and resolve addressed predecessors. */
export async function recordReviewFindings(
    redis: Redis,
    params: {
        owner: string;
        repo: string;
        pr: number;
        findings: UltrafixReviewFinding[];
        workEpoch?: number;
        score?: number | null; // kept as the loop's last review score
        /** The review's blockers and coverage, recorded in the score history and stall count. */
        review?: { blockers: number; isPartial: boolean };
        /** Revalidate after loading state, immediately before saving reviewed findings. */
        canRecord?: () => Promise<boolean>;
    },
): Promise<UltrafixLoopState | null> {
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return null;
    if (typeof params.score === 'number') state.lastReviewScore = params.score;
    if (params.review) recordStallReview(state, { score: params.score ?? null, ...params.review });
    const lifecycle = state.findingLifecycle ?? {};
    for (const finding of Object.values(lifecycle)) {
        if (finding.status === 'addressed') finding.status = 'resolved';
    }
    for (const finding of params.findings) {
        const key = ensureLifecycleEntry(lifecycle, finding, state.cycleCount);
        lifecycle[key].title = finding.title;
        lifecycle[key].status = 'open';
        lifecycle[key].lastSeenCycle = state.cycleCount;
    }
    linkReraisedFindings(lifecycle, params.findings, state.cycleCount);
    state.findingLifecycle = lifecycle;
    if (params.canRecord && !await params.canRecord()) return null;
    return await saveOwnedState(redis, state, params.workEpoch) ? state : null;
}

/** Mark exactly the finding records selected for the next automatic fix. */
export async function markFindingsSelected(
    redis: Redis,
    params: { owner: string; repo: string; pr: number; findings: Array<{ id: string; sourceCommentId: number; title: string }>; workEpoch?: number },
): Promise<UltrafixLoopState | null> {
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return null;
    const lifecycle = state.findingLifecycle ?? {};
    for (const selected of params.findings) {
        const key = ensureLifecycleEntry(lifecycle, selected, state.cycleCount);
        lifecycle[key].status = 'selected';
        lifecycle[key].lastSeenCycle = state.cycleCount;
    }
    state.findingLifecycle = lifecycle;
    return await saveOwnedState(redis, state, params.workEpoch) ? state : null;
}

/**
 * Stop a loop by marking it inactive.
 */
export async function stopLoop(redis: Redis, owner: string, repo: string, pr: number): Promise<UltrafixLoopState | null> {
    const state = await loadState(redis, owner, repo, pr);
    if (!state) return null;

    const wasRunning = state.active && state.completionStatus === null;
    state.active = false;
    await saveState(redis, state);
    // Only a running loop ends here; one that already completed has its event.
    if (wasRunning) await journal(ultrafixEndedEvent(state, { outcome: 'stopped', finalScore: state.finalScore, reason: 'Ultrafix was stopped' }));
    return state;
}

export interface StaleTerminalExpectation {
    rawState: string;
    workEpoch: number;
    claim?: { key: string; token: string };
}

interface ReviewCompletionGuard {
    headSha: string;
    confirm(): Promise<boolean>;
    onMoved(): void;
}

/** Claim and replace the exact active state; roll back only our own unchanged
 * claim/candidate if the head moved during an awaited Redis write. Never
 * journal or remove the label for a provisional completion. */
async function commitGuardedReviewCompletion(redis: Redis, identity: { owner: string; repo: string; pr: number },
    raw: string, completed: UltrafixLoopState, workEpoch: number, guard: ReviewCompletionGuard): Promise<boolean> {
    const original = JSON.parse(raw) as UltrafixLoopState;
    const claim = { nonce: randomUUID(), headSha: guard.headSha };
    const claimRaw = JSON.stringify({ ...original, reviewCompletionClaim: claim });
    // The provisional write remains active/non-success until verified. A
    // crash at this point leaves recoverable work rather than a terminal verdict.
    const provisionalRaw = JSON.stringify({ ...original, reviewCompletionClaim: claim, active: true,
        completionStatus: null, completionReason: null, finalScore: null, completedAt: null });
    const restoreIfMoved = async (claimed: string): Promise<boolean> => {
        if (await guard.confirm()) return true;
        if (await replaceUltrafixStateIfUnchanged(redis, identity, { workEpoch, rawState: claimed }, raw)) guard.onMoved();
        return false;
    };
    if (!await guard.confirm()) { guard.onMoved(); return false; }
    if (!await replaceUltrafixStateIfUnchanged(redis, identity, { workEpoch, rawState: raw }, claimRaw)) return false;
    if (!await restoreIfMoved(claimRaw)) return false;
    if (!await replaceUltrafixStateIfUnchanged(redis, identity, { workEpoch, rawState: claimRaw }, provisionalRaw)) return false;
    if (!await restoreIfMoved(provisionalRaw)) return false;
    // Publish only the already reverified terminal claim. The persistent head
    // binding makes this safe even if another check-run reads it before the
    // final post-write check, or the worker crashes immediately afterwards.
    const completedRaw = JSON.stringify(completed);
    if (!await replaceUltrafixStateIfUnchanged(redis, identity, { workEpoch, rawState: provisionalRaw }, completedRaw)) return false;
    if (!await restoreIfMoved(completedRaw)) return false;
    // A competing successor or newer epoch owns its state and journal.
    if (!await isUltrafixAutomaticWorkCurrent(redis, identity, workEpoch)) return false;
    if (await redis.get(getUltrafixStateKey(identity.owner, identity.repo, identity.pr)) !== completedRaw) return false;
    signalPullRequestStatus(`${identity.owner}/${identity.repo}`, identity.pr);
    return true;
}

export async function completeLoop(
    redis: Redis,
    params: {
        owner: string;
        repo: string;
        pr: number;
        completionStatus: 'succeeded' | 'failed';
        completionReason: string;
        finalScore: number | null; // the loop's last review score when null
        workEpoch?: number;
        /** Coded outcome; derived from the status and reason when omitted. */
        outcome?: UltrafixOutcome;
        /** Step the loop stopped on, for its cycle: the last completed one unless given (a blocked fix, a review held back by CI). */
        endedOn?: { action: 'review' | 'fix'; completed: boolean };
        reviewGuard?: ReviewCompletionGuard;
        staleTerminalExpectation?: StaleTerminalExpectation;
    },
): Promise<UltrafixLoopState | null> {
    const guarded = params.reviewGuard || params.staleTerminalExpectation;
    const raw = guarded ? await redis.get(getUltrafixStateKey(params.owner, params.repo, params.pr)) : null;
    if (params.staleTerminalExpectation && raw !== params.staleTerminalExpectation.rawState) return null;
    const state = guarded ? (raw ? JSON.parse(raw) as UltrafixLoopState : null)
        : await loadOwnedState(redis, params, params.workEpoch);
    if (!state || (guarded && (!state.active || (state.workEpoch ?? 0) !== (params.workEpoch ?? 0)))) return null;
    delete state.reviewCompletionClaim;

    state.active = false;
    state.completionStatus = params.completionStatus;
    delete state.completedHeadSha;
    if (params.completionStatus === 'succeeded' && params.reviewGuard) state.completedHeadSha = params.reviewGuard.headSha;
    state.completionReason = params.completionReason;
    state.finalScore = completionScore(state, params.finalScore);
    state.finalCycle = ultrafixStepCycle({ ...getActionCounts(state), maxCycles: state.maxCycles },
        // A validation belongs to the cycle of the review it followed.
        params.endedOn ?? { action: state.lastAction === 'fix' ? 'fix' : 'review', completed: true });
    state.completedAt = new Date().toISOString();

    const saved = params.reviewGuard && raw
        ? await commitGuardedReviewCompletion(redis, params, raw, state, params.workEpoch ?? 0, params.reviewGuard)
        : params.staleTerminalExpectation
            ? await replaceUltrafixStateIfUnchanged(redis, params, params.staleTerminalExpectation, JSON.stringify(state),
                { requireNoDeferred: true, claim: params.staleTerminalExpectation.claim })
            : await saveOwnedState(redis, state, params.workEpoch);
    if (!saved) return null;
    if (params.staleTerminalExpectation) signalPullRequestStatus(`${params.owner}/${params.repo}`, params.pr);
    await journal(ultrafixEndedEvent(state, { finalScore: state.finalScore, reason: params.completionReason,
        outcome: params.outcome ?? ultrafixOutcomeFromCompletion(params.completionStatus, params.completionReason) }));
    return state;
}
