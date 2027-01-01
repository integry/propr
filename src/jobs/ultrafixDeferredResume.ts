import { reviewedHeadStillCurrent, REVIEWED_HEAD_CHANGED, ReviewedHeadChangedError } from './ultrafixReviewedHead.js';
import { restoredUltrafixRoles } from '@propr/shared';
/**
 * Ultrafix Deferred Resume
 *
 * Resumes a deferred Ultrafix continuation (or re-arms a stranded loop) when
 * CI events or the periodic sweep indicate the loop may be able to proceed.
 */

import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { generateCorrelationId } from '@propr/core';
import {
    saveDeferredContinuation,
    getUltrafixAutomaticWorkEpoch,
    determineNextAction,
    isUltrafixAutomaticWorkCurrent,
    listDeferredContinuationKeys,
    listRearmRetryKeys,
    loadDeferredContinuation,
    loadRearmRetry,
    loadRearmRetryRaw,
    parseDeferredKey,
    parseRearmRetryKey,
} from './ultrafixOrchestrationService.js';
import type { UltrafixDeferredContinuation, UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { enqueueNextStep, evaluateReadiness, finishUltrafixLoop } from './ultrafixLoopContinuationHelpers.js';
import { applyUltrafixCiDeferral } from './ultrafixCiWait.js';
import { rearmStrandedUltrafixLoop } from './ultrafixStrandedLoopRearm.js';
import { restoreDeferredContinuationIfUnchanged } from './ultrafixAutomaticWorkEpoch.js';
import { getCheckRunDeps } from './ultrafixCheckRunDeps.js';
import { claimDeferredStep, findPendingClaimedStep, restoreInterruptedClaim } from './ultrafixDeferredClaim.js';
import {
    acquireUltrafixResumeSweepLease,
    indexUltrafixResumeCandidate,
    listIndexedUltrafixResumeCandidates,
    pruneUltrafixResumeCandidate,
} from './ultrafixResumeIndex.js';
import {
    getNextStepNumber,
    loadStateSnapshot,
    RESUME_CLAIM_LOST_REASON,
    withResumeClaim,
    type ResumeClaim,
    type UltrafixStateSnapshot,
} from './ultrafixResumeClaim.js';
import type { ContinuationResult, UltrafixContinuationParams } from './ultrafixLoopContinuation.js';

export { DEFERRED_CLAIM_RETRY_REASON } from './ultrafixDeferredClaim.js';

/** The deferred record kept changing while this resume tried to claim it; it is still there. */
const DEFERRED_CLAIM_CONTENDED_REASON = 'deferred_claim_contended';

/** The step this continuation would enqueue is already queued or running; that job owns the loop. */
export const NEXT_STEP_ALREADY_QUEUED_REASON = 'next_step_already_queued';

/**
 * Resume a deferred ultrafix continuation. Called when a check_run event
 * indicates that checks may now be green for a PR with a waiting loop.
 *
 * Re-evaluates readiness. If ready, enqueues the next step and clears the
 * deferred record. If still not ready, leaves the deferred record in place.
 *
 * When the deferred record is gone or belongs to a superseded epoch (e.g. a
 * CI-failure follow-up or manual command fenced it) an active loop would
 * otherwise be stranded, so the loop is re-armed with a fresh review.
 */
export async function resumeDeferredContinuation(
    prId: { owner: string; repo: string; pr: number },
    redisClient: Redis,
    correlatedLogger: Logger,
): Promise<ContinuationResult> {
    // Both branches decide and enqueue under one per-PR claim, so a trigger
    // resuming the deferred step and one re-arming the loop cannot interleave.
    // Set once a pass schedules the next step: that step owns the loop, so a
    // later re-check pass that finds it outstanding must not record a retry.
    let scheduled = false;
    return withResumeClaim(prId, redisClient, correlatedLogger, async claim => {
        let result: ContinuationResult;
        try {
            result = await resumeClaimedContinuation(prId, redisClient, correlatedLogger, claim);
        } catch (err) {
            // e.g. the queue failed after the deferred record was claimed: keep a retry.
            await settleRearmRetry(prId, { continued: false, reason: `resume_failed: ${(err as Error).message}` }, { redisClient, correlatedLogger, claim });
            throw err;
        }
        if (!scheduled || !leavesLoopWaiting(result.reason)) {
            result = await settleRearmRetry(prId, result, { redisClient, correlatedLogger, claim });
        }
        scheduled ||= result.continued;
        return result;
    });
}

/**
 * Outcomes after which an active loop may be left with no deferred record, no
 * queued step and no further CI event to wake it.
 */
function leavesLoopWaiting(reason: string): boolean {
    return reason.startsWith('rearm_not_ready')
        || reason.startsWith('resume_failed')
        || reason === 'deferred_cancelled'
        || reason === 'ultrafix_superseded'
        || reason === DEFERRED_CLAIM_CONTENDED_REASON
        || reason === RESUME_CLAIM_LOST_REASON;
}

/**
 * Record or release the durable retry obligation for this PR. A resume that
 * could not settle the loop (outstanding or unreadable work, a superseded
 * record, a failed enqueue) leaves one so the periodic sweep re-runs it
 * without waiting for another webhook; any settled outcome releases it.
 *
 * Returns the outcome as settled: a step handed off under an epoch that was
 * invalidated meanwhile (e.g. a manual command while the enqueue was
 * outstanding) will not continue the loop, so it is reported as superseded.
 */
async function settleRearmRetry(
    prId: { owner: string; repo: string; pr: number },
    result: ContinuationResult,
    ctx: { redisClient: Redis; correlatedLogger: Logger; claim: ResumeClaim },
): Promise<ContinuationResult> {
    const { pr } = prId;
    const { correlatedLogger, claim } = ctx;
    let settled = result;
    try {
        if (!leavesLoopWaiting(result.reason)) {
            // Only the current holder may release it: a takeover may have
            // recorded a newer obligation this outcome knows nothing about.
            // So may the handed-off step itself, by failing for good before
            // its enqueue was acknowledged: the release is bound to the
            // obligation this holder recorded, and that newer one survives.
            const cleared = await claim.clearRetry({ workEpoch: result.workEpoch });
            if (cleared === 'claim_not_held') {
                correlatedLogger.info({ pr, reason: result.reason }, 'Ultrafix resume: resume claim no longer held, leaving retry obligation in place');
            }
            if (cleared === 'retry_changed') {
                correlatedLogger.info({ pr, reason: result.reason }, 'Ultrafix resume: retry obligation changed meanwhile, leaving it in place');
            }
            if (cleared !== 'superseded') return result;
            correlatedLogger.info(
                { pr, reason: result.reason, workEpoch: result.workEpoch },
                'Ultrafix resume: handed-off step superseded before settlement, keeping retry obligation',
            );
            settled = { continued: false, reason: 'ultrafix_superseded', cycleCount: result.cycleCount };
        }
        // A trigger that took the claim over owns the obligation now.
        if (await recordUnsettledRetry(prId, settled, ctx)) {
            correlatedLogger.info({ pr, reason: settled.reason, retryDelayMs: settled.retryDelayMs }, 'Ultrafix resume: recorded retry for unsettled loop');
        }
    } catch (err) {
        correlatedLogger.warn({ pr, error: (err as Error).message }, 'Ultrafix resume: failed to update retry obligation');
    }
    return settled;
}

/** Bound on re-reads when the obligation keeps changing underneath. */
const MAX_RETRY_REPLACE_ATTEMPTS = 3;

/**
 * Replace the obligation with one for this unsettled outcome. A claimed step
 * it carries stays on it while that step may still be the only copy of an
 * authorized step (see `findPendingClaimedStep`): an attempt that failed
 * between claiming the step and putting it back (or whose put-back failed)
 * must not drop it, or recovery would skip e.g. a permitted final fix.
 */
async function recordUnsettledRetry(
    prId: { owner: string; repo: string; pr: number },
    settled: ContinuationResult,
    ctx: { redisClient: Redis; claim: ResumeClaim },
): Promise<boolean> {
    const { owner, repo, pr } = prId;
    const { redisClient, claim } = ctx;
    for (let attempt = 1; attempt <= MAX_RETRY_REPLACE_ATTEMPTS; attempt++) {
        const current = await loadRearmRetryRaw(redisClient, owner, repo, pr);
        const claimedStep = await findPendingClaimedStep(redisClient, prId, current);
        const saved = await claim.replaceRetry({
            owner, repo, pr,
            workEpoch: await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pr),
            reason: settled.reason,
            savedAt: new Date().toISOString(),
            ...(settled.retryDelayMs
                ? { notBefore: new Date(Date.now() + settled.retryDelayMs).toISOString() }
                : {}),
            ...(claimedStep ? { claimedStep } : {}),
        }, current);
        if (saved !== 'retry_changed') return saved === 'saved';
    }
    return false;
}

/** Shorter than the sweep period, so the holder's next tick finds it expired. */
function sweepLeaseTtlMs(periodMs: number): number {
    return Math.max(1, Math.floor(periodMs * 0.9));
}

/** The index is backed by a full keyspace scan on a process's first sweep, then every this many sweeps. */
const FULL_SCAN_EVERY_SWEEPS = 30;
let sweepsSinceFullScan: number | null = null;

type PrRef = { owner: string; repo: string; pr: number };

/**
 * PRs the sweep should look at: the resume index, plus a full keyspace scan
 * when it is due or the index cannot be read. The scan finds records written
 * by a process lost before indexing them (or by an older release) and indexes
 * them. Returns whether the index was readable, i.e. may be pruned.
 */
async function listSweepCandidates(redisClient: Redis, fullScan?: boolean): Promise<{ refs: PrRef[]; indexed: boolean }> {
    const refs = new Map<string, PrRef>();
    const add = (ref: PrRef) => refs.set(`${ref.owner}/${ref.repo}#${ref.pr}`, ref);
    const indexed = await listIndexedUltrafixResumeCandidates(redisClient);
    indexed?.forEach(add);
    const scan = indexed === null || (fullScan ?? (sweepsSinceFullScan === null || sweepsSinceFullScan >= FULL_SCAN_EVERY_SWEEPS));
    if (fullScan === undefined) sweepsSinceFullScan = scan ? 1 : (sweepsSinceFullScan ?? 0) + 1;
    if (scan) {
        const keys = [
            ...(await listDeferredContinuationKeys(redisClient)).map(parseDeferredKey),
            ...(await listRearmRetryKeys(redisClient)).map(parseRearmRetryKey),
        ];
        for (const ref of keys) {
            if (!ref) continue;
            add(ref);
            if (indexed) await indexUltrafixResumeCandidate(redisClient, ref);
        }
    }
    return { refs: [...refs.values()], indexed: indexed !== null };
}

/**
 * Periodic reconciliation: re-run every deferred continuation and every
 * recorded retry obligation that is due, so a loop whose last trigger could
 * not settle it is retried without another webhook. Candidates come from the
 * resume index (see `ultrafixResumeIndex.ts`), so a sweep costs one set read
 * rather than a keyspace walk; `fullScan` forces or suppresses the scan that
 * otherwise backs the index up periodically.
 *
 * A periodic caller passes its period as `leaseMs`: the sweep then runs only
 * if no other process (e.g. the API server and the daemon on one Redis) has
 * swept within that period.
 */
export async function sweepUltrafixResumeCandidates(
    redisClient: Redis,
    createLogger: () => Logger,
    options: { fullScan?: boolean; leaseMs?: number } = {},
): Promise<Array<{ prId: PrRef; result: ContinuationResult }>> {
    if (options.leaseMs !== undefined && !await acquireUltrafixResumeSweepLease(redisClient, sweepLeaseTtlMs(options.leaseMs))) {
        return [];
    }
    const { refs, indexed } = await listSweepCandidates(redisClient, options.fullScan);
    const outcomes: Array<{ prId: PrRef; result: ContinuationResult }> = [];
    for (const prId of refs) {
        const { owner, repo, pr } = prId;
        const deferred = await loadDeferredContinuation(redisClient, owner, repo, pr);
        const retry = deferred ? null : await loadRearmRetry(redisClient, owner, repo, pr);
        if (!deferred && !retry) {
            // Settled since it was indexed: drop it unless a record appeared meanwhile.
            if (indexed) await pruneUltrafixResumeCandidate(redisClient, prId);
            continue;
        }
        if (retry?.notBefore && Date.parse(retry.notBefore) > Date.now()) continue;
        const log = createLogger();
        try {
            outcomes.push({ prId, result: await resumeDeferredContinuation(prId, redisClient, log) });
        } catch (err) {
            log.warn({ ...prId, error: (err as Error).message }, '[ultrafix] resume sweep failed for PR');
        }
    }
    return outcomes;
}

async function resumeClaimedContinuation(
    prId: { owner: string; repo: string; pr: number },
    redisClient: Redis,
    correlatedLogger: Logger,
    claim: ResumeClaim,
): Promise<ContinuationResult> {
    const { owner, repo, pr } = prId;
    const claimCtx = { redisClient, correlatedLogger, claim };
    // A resume that claimed a deferred step and was lost before settling it
    // left that step only in its retry obligation: put it back first, so the
    // same authorized step resumes instead of stranded-loop recovery.
    if (!await loadDeferredContinuation(redisClient, owner, repo, pr)) {
        await restoreInterruptedClaim(prId, claimCtx);
    }
    // Atomically claim the deferred record so concurrent check_run events
    // for the same PR cannot double-enqueue the next step.
    const claimedStep = await claimDeferredStep(prId, claimCtx);
    if (claimedStep.kind === 'claim_lost') return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
    if (claimedStep.kind === 'contended') return { continued: false, reason: DEFERRED_CLAIM_CONTENDED_REASON };
    if (claimedStep.kind === 'none') {
        return rearmStrandedUltrafixLoop(prId, { redisClient, correlatedLogger, checkRunDeps: getCheckRunDeps(), claim });
    }
    const { deferred } = claimedStep;

    const workEpoch = deferred.workEpoch ?? deferred.ultrafixMeta?.workEpoch;
    if (!await isUltrafixAutomaticWorkCurrent(redisClient, { owner, repo, pr }, workEpoch)) {
        return rearmStrandedUltrafixLoop(prId, { redisClient, correlatedLogger, checkRunDeps: getCheckRunDeps(), claim });
    }

    // The claimed record is the only copy of an already-authorized step (e.g. a
    // permitted final fix). If this attempt stops without handing it to the
    // queue or re-saving it, put it back so the retry resumes the same step
    // instead of falling through to stranded-loop recovery. The step is derived
    // from this snapshot, which also decides whether it may still be put back.
    const claimed = { ...deferred, workEpoch };
    const snapshot = await loadStateSnapshot(redisClient, owner, repo, pr);
    let result: ContinuationResult;
    try {
        result = await resumeClaimedDeferredStep(prId, claimed, { redisClient, correlatedLogger, claim, state: snapshot?.state ?? null, snapshotRaw: snapshot?.raw });
    } catch (err) {
        await restoreClaimedDeferred(prId, claimed, snapshot, { redisClient, correlatedLogger });
        throw err;
    }
    if (result.reason === RESUME_CLAIM_LOST_REASON) {
        await restoreClaimedDeferred(prId, claimed, snapshot, { redisClient, correlatedLogger });
    }
    return result;
}

/**
 * Put the claimed step back only while the loop is exactly as it was when the
 * step was claimed: same epoch, same state and no newer deferred record. An
 * enqueue that failed may still have reached the queue, and that step may have
 * run and advanced the loop (recorded its action, deferred its successor)
 * before the error surfaced here; the claimed step is then already done and
 * restoring it would overwrite the successor and schedule it again. A step
 * still waiting in the queue leaves the loop unchanged, and its job ID makes
 * the restored record's next attempt a no-op duplicate.
 */
async function restoreClaimedDeferred(
    prId: { owner: string; repo: string; pr: number },
    deferred: UltrafixDeferredContinuation,
    snapshot: UltrafixStateSnapshot | null,
    ctx: { redisClient: Redis; correlatedLogger: Logger },
): Promise<void> {
    if (!snapshot) return;
    try {
        const restored = await restoreDeferredContinuationIfUnchanged(
            ctx.redisClient,
            prId,
            { workEpoch: deferred.workEpoch ?? 0, rawState: snapshot.raw },
            JSON.stringify(deferred),
        );
        if (restored) await indexUltrafixResumeCandidate(ctx.redisClient, prId);
        ctx.correlatedLogger.info({ pr: prId.pr, nextAction: deferred.nextAction, restored }, 'Ultrafix deferred resume: put the claimed step back');
    } catch (err) {
        ctx.correlatedLogger.warn({ pr: prId.pr, error: (err as Error).message }, 'Ultrafix deferred resume: failed to put the claimed step back');
    }
}

function buildDeferredUltrafixMeta(
    deferred: UltrafixDeferredContinuation,
    state: UltrafixLoopState,
    workEpoch: number | undefined,
) {
    return {
        ...(deferred.ultrafixMeta ?? {
            mode: 'ultrafix' as const,
            goal: state.goal,
            maxCycles: state.maxCycles,
            pauseSeconds: state.pauseSeconds,
            reviewModel: state.reviewModel || undefined,
            ...restoredUltrafixRoles(state),
            ...(state.reviewPanelSize !== undefined && { reviewPanelSize: state.reviewPanelSize }),
            ...(state.validationMode && { validation: state.validationMode }),
            instructions: state.instructions ?? '',
            sourceCommentId: state.sourceCommentId,
            sourceCommentType: state.sourceCommentType,
        }),
        workEpoch,
    };
}

async function redeferClaimedStep(input: {
    params: UltrafixContinuationParams; readiness: Awaited<ReturnType<typeof evaluateReadiness>>;
    state: UltrafixLoopState; deferred: UltrafixDeferredContinuation;
}, claim: ResumeClaim): Promise<ContinuationResult> {
    const { params, readiness, state, deferred } = input;
    const { redisClient } = params;
    const { workEpoch } = deferred;
    // Not ready yet — re-save so a future check_run can try again
    if (!await claim.confirm()) return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
    const saved = await saveDeferredContinuation(redisClient, deferred);
    if (!saved) return { continued: false, reason: 'deferred_cancelled' };
    if (!await claim.confirm()) return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
    const ci = await applyUltrafixCiDeferral(params, readiness, state);
    return ci.terminal ?? {
        continued: false,
        reason: `still_deferred: ${readiness.reasons.join(', ')}`,
        deferred: true, workEpoch: workEpoch ?? 0, ...ci.extra,
    };
}

async function resumeClaimedDeferredStep(
    prId: { owner: string; repo: string; pr: number },
    deferred: UltrafixDeferredContinuation,
    ctx: { redisClient: Redis; correlatedLogger: Logger; claim: ResumeClaim; state: UltrafixLoopState | null; snapshotRaw?: string },
): Promise<ContinuationResult> {
    const { owner, repo, pr } = prId;
    const { redisClient, correlatedLogger, claim, state } = ctx;
    const { workEpoch } = deferred;
    if (!state || !state.active) {
        return { continued: false, reason: 'no_active_loop' };
    }

    const correlationId = generateCorrelationId();
    const ultrafixMeta = buildDeferredUltrafixMeta(deferred, state, workEpoch);
    const params: UltrafixContinuationParams = {
        owner,
        repo,
        pullRequestNumber: pr,
        completedAction: state.lastAction ?? 'review',
        userId: deferred.userId ?? state.userId,
        ultrafixMeta,
        redisClient,
        correlatedLogger,
        correlationId, reviewedHead: deferred.reviewedHead,
    };

    const replaceStaleStep = async (): Promise<ContinuationResult> => {
        if (!await claim.confirm()) return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
        // The previous review spent an attempt; a stale deferral must not
        // create an extra review beyond the existing loop budget.
        const decision = determineNextAction({ ...state, lastAction: 'review' }, null, 'invalid');
        if (decision.action === null) {
            if (!ctx.snapshotRaw || (await loadStateSnapshot(redisClient, owner, repo, pr))?.raw !== ctx.snapshotRaw
                || await loadDeferredContinuation(redisClient, owner, repo, pr) || !await claim.confirm()) {
                return { continued: false, reason: 'ultrafix_superseded' };
            }
            return finishUltrafixLoop({ params: { ...params, reviewedHead: undefined }, state, latestScore: null,
                reviewStatus: 'invalid', isPartial: false, staleTerminalExpectation: { rawState: ctx.snapshotRaw, workEpoch: workEpoch ?? 0, claim: claim.binding },
                decisionReason: `${REVIEWED_HEAD_CHANGED}: ${decision.reason}` });
        }
        if (!ctx.snapshotRaw) return { continued: false, reason: 'ultrafix_superseded' };
        const replacement = { ...deferred, reviewedHead: undefined, nextAction: 'review', reason: REVIEWED_HEAD_CHANGED };
        const saved = await restoreDeferredContinuationIfUnchanged(redisClient, prId,
            { workEpoch: workEpoch ?? 0, rawState: ctx.snapshotRaw, claim: claim.binding }, JSON.stringify(replacement));
        if (saved) await indexUltrafixResumeCandidate(redisClient, prId);
        return saved ? { continued: false, deferred: true, reason: REVIEWED_HEAD_CHANGED, nextAction: 'review', workEpoch: workEpoch ?? 0 }
            : { continued: false, reason: 'deferred_cancelled' };
    };
    if (!await reviewedHeadStillCurrent(params)) return replaceStaleStep();
    const readiness = await evaluateReadiness(params, deferred.nextAction, getCheckRunDeps());
    if (!await reviewedHeadStillCurrent(params)) return replaceStaleStep();
    correlatedLogger.info(
        { pr, ready: readiness.ready, reasons: readiness.reasons },
        'Ultrafix deferred resume: readiness re-check',
    );

    if (!readiness.ready) return redeferClaimedStep({ params, readiness, state, deferred }, claim);

    if (!await isUltrafixAutomaticWorkCurrent(redisClient, { owner, repo, pr }, workEpoch)) {
        return { continued: false, reason: 'deferred_cancelled' };
    }
    if (!await claim.confirm()) return { continued: false, reason: RESUME_CLAIM_LOST_REASON };

    if (!await reviewedHeadStillCurrent(params)) return replaceStaleStep();
    if (!await claim.confirm()) return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
    const delayMs = (state.pauseSeconds || 60) * 1000;
    let enqueued: boolean;
    try {
        enqueued = await enqueueNextStep({ ...params, confirmClaim: claim.confirm }, deferred.nextAction, delayMs, getNextStepNumber(state, deferred.nextAction));
    } catch (error) {
        if (!(error instanceof ReviewedHeadChangedError)) throw error;
        return replaceStaleStep();
    }
    if (!enqueued) {
        if (!await claim.confirm()) return { continued: false, reason: RESUME_CLAIM_LOST_REASON };
        return { continued: false, reason: NEXT_STEP_ALREADY_QUEUED_REASON, nextAction: deferred.nextAction, cycleCount: state.cycleCount };
    }

    correlatedLogger.info(
        { pr, nextAction: deferred.nextAction },
        'Ultrafix deferred resume: enqueued next step',
    );

    return {
        continued: true,
        reason: 'deferred_resumed',
        nextAction: deferred.nextAction,
        cycleCount: state.cycleCount,
        workEpoch: workEpoch ?? 0,
    };
}
