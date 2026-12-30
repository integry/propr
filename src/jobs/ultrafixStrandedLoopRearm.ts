import { reviewedHeadStillCurrent } from './ultrafixReviewedHead.js';
import { restoredUltrafixRoles } from '@propr/shared';
/**
 * Ultrafix Stranded Loop Re-arming
 *
 * Re-arms an active Ultrafix loop whose deferred continuation was cleared or
 * superseded, so a green check run cannot leave the loop stranded.
 */

import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { generateCorrelationId, withUltrafixLabelTransition } from '@propr/core';
import {
    clearDeferredContinuationIfCurrent,
    clearUltrafixStateIfUnchanged,
    getUltrafixAutomaticWorkEpoch,
} from './ultrafixAutomaticWorkEpoch.js';
import {
    loadDeferredContinuation,
    loadRearmRetryRaw,
    saveDeferredContinuation,
    type UltrafixReadinessResult,
} from './ultrafixOrchestrationService.js';
import { applyUltrafixCiDeferral } from './ultrafixCiWait.js';
import {
    enqueueNextStep,
    evaluateReadiness,
    findOutstandingUltrafixWork,
    finishUltrafixLoop,
    getUltrafixLabelState,
} from './ultrafixLoopContinuationHelpers.js';
import type { CheckRunDeps, ContinuationResult, UltrafixContinuationParams } from './ultrafixLoopContinuation.js';
import {
    evaluateStrandedLoopRearm,
    getNextStepNumber,
    loadStateSnapshot,
    RESUME_CLAIM_LOST_REASON,
    reserveStateWorkEpoch,
} from './ultrafixResumeClaim.js';
import type { ResumeClaim, StrandedLoopRearmDecision, UltrafixPrId, UltrafixStateSnapshot } from './ultrafixResumeClaim.js';
import { findLiveCurrentEpochStep, STEP_RECENTLY_ENQUEUED_REASON } from './ultrafixStepEnqueueMarker.js';
import {
    DISK_PRESSURE_WAIT_REASON,
    diskPressureRetryDelayMs,
    explainDiskPressureStop,
    getCurrentDiskPressureWait,
    handOverDiskPressureWait,
    ULTRAFIX_DISK_PRESSURE_REASON,
} from './ultrafixDiskPressureWait.js';
import type { UltrafixDiskPressureWait } from './ultrafixDiskPressureWait.js';

/** Bound on re-evaluations when the loop state changes underneath a re-arm. */
const MAX_REARM_ATTEMPTS = 3;

/**
 * Sweep cadence for a loop held only by its own in-flight step. That step's
 * continuation owns the loop, so the retry is just a backstop in case the step
 * never settles it, not something to re-run every sweep.
 */
export const IN_FLIGHT_STEP_RETRY_DELAY_MS = 15 * 60_000;

/** Readiness reason when GitHub could not confirm whether the `ultrafix` label is still attached. */
export const LABEL_UNVERIFIED_REASON = 'label_unverified';

const STATE_CHANGED = Symbol('state_changed');
const CLAIM_LOST = Symbol('claim_lost');

function claimLost(): ContinuationResult {
    return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
}

/** Dependencies of one re-arm attempt, run under a held resume claim. */
export interface StrandedLoopRearmContext {
    redisClient: Redis;
    correlatedLogger: Logger;
    checkRunDeps: CheckRunDeps;
    claim: ResumeClaim;
}

/** Reason when the loop turned out to be driven by its current epoch's own step. */
export const LOOP_OWNED_BY_CURRENT_EPOCH_REASON = 'loop_owned_by_current_epoch';

/** The handoff obligation this re-arm itself recorded, which is no evidence the loop is stranded. */
interface OwnHandoff {
    raw?: string;
}

/**
 * Re-arm an active loop whose deferred continuation was cleared or superseded.
 * The caller must hold the resume claim (see `withResumeClaim`).
 *
 * Nothing is decided while Ultrafix work is still queued, running, or batched:
 * that work's own continuation owns the loop, including its terminal
 * bookkeeping. Every circuit breaker still applies: the loop must be active
 * and labelled, within its cycle budget, and short of its goal. A review is
 * only scheduled when the PR is idle (no Ultrafix job in flight, no pending
 * batched comments) and its head checks are green. If the loop state changes
 * while this is being decided, the decision is discarded and recomputed from
 * the new state.
 */
export async function rearmStrandedUltrafixLoop(
    prId: UltrafixPrId,
    ctx: StrandedLoopRearmContext,
): Promise<ContinuationResult> {
    const ownHandoff: OwnHandoff = {};
    for (let attempt = 1; attempt <= MAX_REARM_ATTEMPTS; attempt++) {
        const result = await rearmFromSnapshot(prId, ctx, ownHandoff);
        if (result !== STATE_CHANGED) return result;
        ctx.correlatedLogger.info({ pr: prId.pr, attempt }, 'Ultrafix re-arm: loop state changed, re-evaluating');
    }
    return { continued: false, reason: 'ultrafix_superseded' };
}

type RearmAttemptResult = ContinuationResult | typeof STATE_CHANGED;

/** One snapshot-bound attempt: every write it makes is conditional on `snapshot`. */
interface RearmAttempt {
    prId: UltrafixPrId;
    ctx: StrandedLoopRearmContext;
    snapshot: UltrafixStateSnapshot;
    currentEpoch: number;
    ownHandoff: OwnHandoff;
    /** The disk-pressure wait this attempt retries, read against `currentEpoch`; null: resume with a review. */
    diskPressureWait: UltrafixDiskPressureWait | null;
}

/**
 * Whether the loop is owned by the current epoch with nothing durable naming
 * it as stranded: no deferred record and no retry obligation other than the
 * one this re-arm recorded itself. That is a healthy loop driven by its own
 * step, e.g. a `/ultrafix` startup that committed its state (under the label
 * lease) after this re-arm's previous snapshot but has not queued its initial
 * job yet; taking ownership would fence that job.
 */
async function isOwnedByCurrentEpoch(
    prId: UltrafixPrId,
    redisClient: Redis,
    state: UltrafixStateSnapshot['state'],
    ownHandoff: OwnHandoff,
): Promise<boolean> {
    const { owner, repo, pr } = prId;
    const stateEpoch = typeof state.workEpoch === 'number' ? state.workEpoch : 0;
    if (stateEpoch !== await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pr)) return false;
    if (await loadDeferredContinuation(redisClient, owner, repo, pr)) return false;
    const retry = await loadRearmRetryRaw(redisClient, owner, repo, pr);
    return retry === null || retry === ownHandoff.raw;
}

async function rearmFromSnapshot(
    prId: UltrafixPrId,
    ctx: StrandedLoopRearmContext,
    ownHandoff: OwnHandoff,
): Promise<RearmAttemptResult> {
    const { owner, repo, pr } = prId;
    const { redisClient, correlatedLogger } = ctx;
    const snapshot = await loadStateSnapshot(redisClient, owner, repo, pr);
    if (!snapshot?.state.active) return { continued: false, reason: 'no_active_loop' };
    // Read before any decision and used for the reservation, so the wait
    // judged current here is exactly the one handed to the re-armed step.
    const currentEpoch = await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pr);
    // A disk-pressure wait is only the loop's own while no other work advanced
    // the epoch; a superseded wait gives way to an ordinary recovery review.
    let diskPressureWait = getCurrentDiskPressureWait(snapshot.state, currentEpoch);
    if (diskPressureWait?.action === 'fix') {
        // Old review-derived waits cannot authorize another head. Initial
        // manually requested fixes have no completed review to bind yet.
        const stale = diskPressureWait.reviewedHead
            ? !await reviewedHeadStillCurrent({ owner, repo, pullRequestNumber: pr, reviewedHead: diskPressureWait.reviewedHead, correlatedLogger })
            : snapshot.state.reviewCount > 0;
        if (stale) diskPressureWait = null;
    }
    const recoveryState = diskPressureWait ? snapshot.state : handOverDiskPressureWait(snapshot.state, null, currentEpoch);
    const decision = evaluateStrandedLoopRearm(recoveryState);
    if (decision.action === 'skip') return { continued: false, reason: 'no_active_loop' };
    // Re-checked on every snapshot, not only by the candidate check made
    // before the claim: the loop may have been (re)started since.
    if (await isOwnedByCurrentEpoch(prId, redisClient, snapshot.state, ownHandoff)) {
        correlatedLogger.info({ pr }, 'Ultrafix re-arm: loop is owned by its current epoch, leaving it to its own step');
        return { continued: false, reason: LOOP_OWNED_BY_CURRENT_EPOCH_REASON };
    }
    // A step refused for disk pressure is retried on its backoff, never sooner,
    // whichever trigger (sweep or check event) gets here first.
    const diskPressureDelayMs = diskPressureRetryDelayMs(diskPressureWait);
    if (diskPressureDelayMs > 0) {
        const details = diskPressureWait?.details;
        correlatedLogger.info({ pr, retryDelayMs: diskPressureDelayMs, ...(details ? { diskPressureDetails: details } : {}) },
            `Ultrafix re-arm: waiting for free disk space on the worker${details ? ` (${details})` : ''}`);
        return { continued: false, reason: `rearm_not_ready: ${DISK_PRESSURE_WAIT_REASON}`, retryDelayMs: diskPressureDelayMs };
    }

    // A queued or running step (e.g. a permitted final fix) is not stranded:
    // finishing or clearing the loop here would cut that continuation off.
    const { reasons: outstanding, currentStepsOnly } = await findOutstandingUltrafixWork(owner, repo, pr, redisClient);
    if (outstanding.length > 0) {
        correlatedLogger.info({ pr, outstanding }, 'Ultrafix re-arm: Ultrafix work outstanding, leaving loop to it');
        return {
            continued: false,
            reason: `rearm_not_ready: ${outstanding.join(', ')}`,
            ...(currentStepsOnly ? { retryDelayMs: IN_FLIGHT_STEP_RETRY_DELAY_MS } : {}),
        };
    }

    // The step this epoch last enqueued may be delayed, waiting for capacity or
    // running without the scan above seeing it: re-arming would supersede it.
    const liveStep = await findLiveCurrentEpochStep(redisClient, prId, currentEpoch);
    if (liveStep) {
        correlatedLogger.info({ pr, workEpoch: currentEpoch, jobState: liveStep.jobState, retryDelayMs: liveStep.retryDelayMs },
            'Ultrafix re-arm: current step was enqueued recently and has not finished, leaving loop to it');
        return { continued: false, reason: `rearm_not_ready: ${STEP_RECENTLY_ENQUEUED_REASON}`, retryDelayMs: liveStep.retryDelayMs };
    }

    const attempt: RearmAttempt = { prId, ctx, snapshot, ownHandoff, currentEpoch, diskPressureWait };
    const label = await getUltrafixLabelState(owner, repo, pr, correlatedLogger);
    // A failed lookup is not a removed label: keep the loop and retry later.
    if (label === 'unverified') return { continued: false, reason: `rearm_not_ready: ${LABEL_UNVERIFIED_REASON}` };
    if (label === 'absent') return clearUnlabelledLoop(attempt);
    if (decision.action === 'complete') return completeStrandedLoop(attempt, decision);
    return enqueueRearmReview(attempt);
}

/** Reason recorded on the retry obligation that covers an ownership handoff. */
export const REARM_HANDOFF_RETRY_REASON = 'rearm_handoff_pending';

/**
 * Hand the snapshot's loop to a freshly reserved epoch (the returned state
 * carries it), so the re-armed step is fenced like any other automatic step.
 * Startup reserves its epoch and commits its state under the label transition
 * lease, so taking ownership under it never lands in between.
 *
 * A retry obligation is persisted first: once the epoch moves, nothing else
 * durable names this loop until its review is queued, deferred or finished,
 * so a process lost in between leaves the sweep something to resume. The
 * resume caller releases it once the attempt settles.
 */
function takeOwnership({ prId, ctx, snapshot, currentEpoch, ownHandoff, diskPressureWait }: RearmAttempt) {
    return withUltrafixLabelTransition(
        ctx.redisClient,
        prId,
        async () => {
            if (!await ctx.claim.confirm()) return CLAIM_LOST;
            const retry = {
                ...prId,
                workEpoch: currentEpoch,
                reason: REARM_HANDOFF_RETRY_REASON,
                savedAt: new Date().toISOString(),
            };
            // Through the claim, so settlement releases exactly this obligation
            // and not a failure notification that replaces it meanwhile.
            if (!await ctx.claim.saveRetry(retry)) return CLAIM_LOST;
            ownHandoff.raw = JSON.stringify(retry);
            // The retried wait moves to the new epoch; a superseded one is retired.
            return reserveStateWorkEpoch(ctx.redisClient, snapshot, currentEpoch,
                (state, reserved) => handOverDiskPressureWait(state, diskPressureWait, reserved));
        },
    );
}

function buildRearmParams({ prId, ctx, snapshot, diskPressureWait }: RearmAttempt, workEpoch: number): UltrafixContinuationParams {
    const { state } = snapshot;
    return {
        owner: prId.owner,
        repo: prId.repo,
        pullRequestNumber: prId.pr,
        completedAction: state.lastAction ?? 'review',
        ...(diskPressureWait?.reviewedHead && { reviewedHead: diskPressureWait.reviewedHead }),
        ...(state.userId ? { userId: state.userId } : {}),
        ultrafixMeta: {
            mode: 'ultrafix',
            goal: state.goal,
            maxCycles: state.maxCycles,
            pauseSeconds: state.pauseSeconds,
            reviewModel: state.reviewModel || undefined,
            ...restoredUltrafixRoles(state),
            ...(state.reviewPanelSize !== undefined && { reviewPanelSize: state.reviewPanelSize }),
            ...(state.validationMode && { validation: state.validationMode }),
            // The deferred record that carried them is gone; the loop state keeps them.
            instructions: state.instructions ?? '',
            sourceCommentId: state.sourceCommentId,
            sourceCommentType: state.sourceCommentType,
            workEpoch,
        },
        redisClient: ctx.redisClient,
        correlatedLogger: ctx.correlatedLogger,
        correlationId: generateCorrelationId(),
    };
}

async function clearUnlabelledLoop({ prId, ctx, snapshot, currentEpoch }: RearmAttempt): Promise<RearmAttemptResult> {
    const { redisClient } = ctx;
    const { state } = snapshot;
    ctx.correlatedLogger.info({ pr: prId.pr }, 'Ultrafix re-arm: label removed, clearing stranded loop');
    const cleared = await withUltrafixLabelTransition(
        redisClient,
        prId,
        async () => (await ctx.claim.confirm()
            ? clearUltrafixStateIfUnchanged(redisClient, prId, { workEpoch: currentEpoch, rawState: snapshot.raw })
            : CLAIM_LOST),
    );
    if (cleared === CLAIM_LOST) return claimLost();
    if (!cleared) return STATE_CHANGED;
    await clearDeferredContinuationIfCurrent(redisClient, prId, currentEpoch);
    return {
        continued: false, reason: 'label_removed', outcome: 'stopped',
        cycleCount: state.cycleCount, goal: state.goal, maxCycles: state.maxCycles,
    };
}

async function completeStrandedLoop(
    attempt: RearmAttempt,
    decision: Extract<StrandedLoopRearmDecision, { action: 'complete' }>,
): Promise<RearmAttemptResult> {
    // Take ownership first so terminal bookkeeping passes the epoch fence.
    const owned = await takeOwnership(attempt);
    if (owned === CLAIM_LOST) return claimLost();
    if (!owned) return STATE_CHANGED;
    if (!await attempt.ctx.claim.confirm()) return claimLost();
    attempt.ctx.correlatedLogger.info(
        { pr: attempt.prId.pr, completionStatus: decision.completionStatus, reason: decision.reason },
        'Ultrafix re-arm: circuit breaker tripped, finishing loop',
    );
    const params = buildRearmParams(attempt, owned.workEpoch);
    const succeeded = decision.completionStatus === 'succeeded';
    return finishUltrafixLoop({
        params: { ...params, completedAction: succeeded ? 'review' : params.completedAction },
        state: owned,
        // An active loop has no final score yet: its latest review's score is the real last score.
        latestScore: owned.finalScore ?? owned.lastScore ?? null,
        reviewStatus: succeeded ? 'valid_clean' : 'invalid',
        isPartial: false,
        decisionReason: decision.reason,
        ...(succeeded ? {} : { stopExplanation: explainStrandedLoopStop(decision.reason, owned) }),
    });
}

/** The breaker's reason in plain words, with what the user can do about it. */
export function explainStrandedLoopStop(reason: string, state?: UltrafixStateSnapshot['state']): string {
    if (reason.startsWith('Max cycles reached')) return 'Max cycles were exhausted, so manual review and merge are now required.';
    if (reason === ULTRAFIX_DISK_PRESSURE_REASON && state) return explainDiskPressureStop(state);
    return `${reason}, so the loop was stopped instead of retrying again. Check the failed Ultrafix tasks for this pull request, then restart the loop with \`/ultrafix\`.`;
}

async function enqueueRearmReview(attempt: RearmAttempt): Promise<RearmAttemptResult> {
    const { prId: { pr }, ctx, snapshot, currentEpoch, diskPressureWait } = attempt;
    // A step refused for disk pressure is retried as the same step; anything else resumes with a review.
    const action = diskPressureWait?.action ?? 'review';
    const readiness = await evaluateReadiness(buildRearmParams(attempt, currentEpoch), action, ctx.checkRunDeps);
    ctx.correlatedLogger.info(
        { pr, ready: readiness.ready, reasons: readiness.reasons },
        'Ultrafix re-arm: readiness check for stranded loop',
    );
    if (!readiness.ready) {
        if (readiness.reasons.every(reason => reason === 'checks_not_passing')) {
            return deferRearmedReview(attempt, readiness);
        }
        return { continued: false, reason: `rearm_not_ready: ${readiness.reasons.join(', ')}` };
    }

    const owned = await takeOwnership(attempt);
    if (owned === CLAIM_LOST) return claimLost();
    if (!owned) return STATE_CHANGED;
    if (!await ctx.claim.confirm()) return claimLost();

    const enqueued = await enqueueNextStep(
        { ...buildRearmParams(attempt, owned.workEpoch), confirmClaim: ctx.claim.confirm },
        action,
        (owned.pauseSeconds || 60) * 1000,
        getNextStepNumber(owned, action),
    );
    if (!enqueued) return { continued: false, reason: 'rearm_duplicate' };

    ctx.correlatedLogger.info(
        { pr, action, workEpoch: owned.workEpoch, previousWorkEpoch: snapshot.state.workEpoch },
        `Ultrafix re-arm: enqueued ${action} for stranded loop`,
    );
    return {
        continued: true,
        reason: 'stranded_loop_rearmed',
        nextAction: action,
        cycleCount: owned.cycleCount,
        workEpoch: owned.workEpoch,
    };
}

/**
 * The loop is idle and only CI holds the review back: take ownership and turn
 * it back into an ordinary deferred review under its reserved epoch. The CI
 * wait then applies exactly as for any deferral — one notice per head, and
 * the loop stops with "CI did not settle" once `ultrafix_ci_wait_timeout_ms`
 * elapses, counted from when this head first held the loop back — and the
 * deferred record keeps the review durable for the sweep.
 */
async function deferRearmedReview(
    attempt: RearmAttempt,
    readiness: UltrafixReadinessResult,
): Promise<RearmAttemptResult> {
    const { prId, ctx } = attempt;
    const owned = await takeOwnership(attempt);
    if (owned === CLAIM_LOST) return claimLost();
    if (!owned) return STATE_CHANGED;
    if (!await ctx.claim.confirm()) return claimLost();
    const { workEpoch } = owned;
    const params = buildRearmParams(attempt, workEpoch);

    const reasons = readiness.reasons.join(', ');
    const saved = await saveDeferredContinuation(ctx.redisClient, {
        owner: prId.owner,
        repo: prId.repo,
        pr: prId.pr,
        nextAction: 'review',
        savedAt: new Date().toISOString(),
        reason: reasons,
        ...(params.userId ? { userId: params.userId } : {}),
        ultrafixMeta: params.ultrafixMeta,
        workEpoch,
    });
    if (!saved) return { continued: false, reason: 'ultrafix_superseded' };
    ctx.correlatedLogger.info({ pr: prId.pr, workEpoch, reasons }, 'Ultrafix re-arm: CI not green, review deferred under its reserved epoch');

    if (!await ctx.claim.confirm()) return claimLost();
    // A wait already recorded for this head by the loop's previous owner is
    // the same wait: keep its notice and its start time.
    const ci = await applyUltrafixCiDeferral(params, readiness, owned, { carryOverFromEpoch: attempt.snapshot.state.workEpoch });
    return ci.terminal ?? {
        continued: false,
        deferred: true,
        reason: `rearm_deferred: ${reasons}`,
        nextAction: 'review',
        cycleCount: owned.cycleCount,
        workEpoch,
        ...ci.extra,
    };
}
