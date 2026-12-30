import { reviewedHeadStillCurrent, REVIEWED_HEAD_CHANGED, ReviewedHeadChangedError } from './ultrafixReviewedHead.js';
import { withTerminalReviewer } from './ultrafixFinalReview.js';
/**
 * Ultrafix Loop Continuation
 *
 * Called after review or fix job completion to decide whether
 * the ultrafix cycle should continue and enqueue the next step.
 */

import type { Logger } from 'pino';
import type { UltrafixOutcome } from '@propr/shared';
import { recordUltrafixEscalationReview } from './ultrafixEscalation.js';
import type { Redis } from 'ioredis';
import {
    getAuthenticatedOctokit,
    loadUltrafixStallLimit,
    withRetry,
    retryConfigs,
    type UltrafixCommandMeta,
} from '@propr/core';
import {
    loadState,
    loadDeferredContinuation,
    recordAction,
    clearUltrafixStateIfCurrent,
    determineNextAction,
    recordReviewFindings,
    saveDeferredContinuation,
    clearDeferredContinuationIfCurrent,
    isUltrafixAutomaticWorkCurrent,
} from './ultrafixOrchestrationService.js';
import type {
    UltrafixAction,
    UltrafixLoopState,
    UltrafixReadinessResult,
} from './ultrafixOrchestrationService.js';
import { countValidationCandidates, insertValidationStep, type UltrafixValidationCandidates, type UltrafixValidationResult } from './ultrafixValidationStep.js';
import { fetchAllComments } from './prCommentJobUtils.js';
import { getPendingReviewState } from './reviewCommentGatherer.js';
import type { ReviewOutputStatus } from './reviewCommentGatherer.js';
import type { ReviewFindingCategory } from './reviewFindingCategory.js';
import {
    enqueueNextStep,
    evaluateReadiness,
    finishUltrafixLoop,
    hasUltrafixLabel,
} from './ultrafixLoopContinuationHelpers.js';
import { applyUltrafixCiDeferral } from './ultrafixCiWait.js';
import { getCheckRunDeps } from './ultrafixCheckRunDeps.js';
import { NEXT_STEP_ALREADY_QUEUED_REASON } from './ultrafixDeferredResume.js';
import { getNextStepNumber, loadStateSnapshot } from './ultrafixResumeClaim.js';
import { restoreDeferredContinuationIfUnchanged } from './ultrafixAutomaticWorkEpoch.js';
import { indexUltrafixResumeCandidate } from './ultrafixResumeIndex.js';
import { recordLatestReviewScore } from './ultrafixDiskPressureWait.js';
import type { UltrafixStallFields } from './ultrafixStall.js';
import {
    disputedFindings as findDisputedFindings, priorDeclineReader, mustImplementFindings, type UltrafixDeclinedFinding, type UltrafixDisputedFinding, type UltrafixUnresolvedFinding,
} from './ultrafixFindingDisputes.js';

export interface UltrafixContinuationParams {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    completedAction: UltrafixAction;
    userId?: string;
    ultrafixMeta?: UltrafixCommandMeta;
    redisClient: Redis;
    correlatedLogger: Logger;
    correlationId: string;
    /** The ID of the current job running this continuation, to exclude from queue checks */
    currentJobId?: string;
    /** Review comment IDs posted by the current job. Empty means the current review produced no usable output. */
    currentReviewCommentIds?: number[];
    reviewedHead?: string;
    /** Number of required reviewers, including assignments without a usable result. */
    currentReviewResultCount?: number;
    currentReviewPanelComplete?: boolean;
    /** The completed step stopped on a reported blocker: the loop ends instead of recording the step. */
    blockedStep?: boolean;
    /** Commit actually published by this fix (also supplied by publication recovery). */
    publishedFixCommit?: string;
    /** Findings the completed fix step declined; the loop records them as `declined` and reviews next. */
    declinedFindings?: UltrafixDeclinedFinding[];
    /** Selected findings the completed fix declined without an explanation; they stay `open`. */
    unresolvedFindings?: UltrafixUnresolvedFinding[];
    /** What the completed validation step left for the fix; absent for a validation that failed. */
    validationResult?: UltrafixValidationResult;
    /**
     * The completed review was a partial epic review: the epic PR's plan still
     * has issues that are neither merged nor skipped. Such a review never ends
     * the run with `goal_reached`.
     */
    epicIncomplete?: { mergedCount: number; totalCount: number };
}

export {
    getCheckRunDeps,
    setCheckRunDeps,
    type CheckRunDeps,
    type ChecksPassingFn,
    type GetCheckRunsStatusFn,
    type GetPRHeadFn,
} from './ultrafixCheckRunDeps.js';
export {
    DEFERRED_CLAIM_RETRY_REASON,
    NEXT_STEP_ALREADY_QUEUED_REASON,
    resumeDeferredContinuation,
    sweepUltrafixResumeCandidates,
} from './ultrafixDeferredResume.js';

/** Stop reason of a loop whose step reported a blocker. */
export const ULTRAFIX_BLOCKED_STEP_REASON = 'fix_step_blocked';

export interface ContinuationResult {
    continued: boolean;
    reason: string;
    nextAction?: UltrafixAction;
    score?: number | null;
    cycleCount?: number;
    deferred?: boolean;
    outcome?: UltrafixOutcome;
    goal?: number;
    maxCycles?: number;
    /** Blocking checks holding a deferred review back (non-blocking checks are never listed). */
    blockingChecks?: string[];
    /** For an unsettled loop: how long the sweep should wait before retrying it. */
    retryDelayMs?: number;
    /**
     * Automatic-work epoch of the step this resume handed the loop to (queued
     * or deferred). The retry obligation is only released while it is current.
     */
    workEpoch?: number;
}

async function deferNextAction(
    input: {
        params: UltrafixContinuationParams;
        nextAction: UltrafixAction;
        readiness: UltrafixReadinessResult;
        latestScore: number | null;
        state: UltrafixLoopState;
    },
): Promise<ContinuationResult> {
    const { params, nextAction, readiness, readiness: { reasons }, latestScore, state, state: { cycleCount } } = input;
    const { owner, repo, pullRequestNumber, redisClient, correlatedLogger } = params;
    const saved = await saveDeferredContinuation(redisClient, {
        owner,
        repo,
        pr: pullRequestNumber,
        nextAction,
        savedAt: new Date().toISOString(),
        reason: reasons.join(', '),
        ...(params.userId ? { userId: params.userId } : {}),
        ultrafixMeta: params.ultrafixMeta,
        workEpoch: params.ultrafixMeta?.workEpoch,
        ...(nextAction !== 'review' && params.reviewedHead && { reviewedHead: params.reviewedHead }),
    });
    if (!saved) return { continued: false, reason: 'ultrafix_superseded' };
    if (!await reviewedHeadStillCurrent(params)) return retryMovedReview(params, state);
    correlatedLogger.info(
        { pullRequestNumber, nextAction, blockingReasons: reasons },
        'Ultrafix loop: deferred continuation — waiting for readiness',
    );
    const ci = await applyUltrafixCiDeferral(params, readiness, { ...state, lastScore: latestScore });
    return ci.terminal ?? {
        continued: false, deferred: true,
        reason: `deferred: ${reasons.join(', ')}`,
        nextAction, score: latestScore, cycleCount, ...ci.extra,
    };
}

async function enqueueCurrentNextAction(
    input: {
        params: UltrafixContinuationParams;
        nextAction: UltrafixAction;
        decisionReason: string;
        latestScore: number | null;
        state: UltrafixLoopState;
    },
): Promise<ContinuationResult> {
    const { params, nextAction, decisionReason, latestScore, state, state: { cycleCount, pauseSeconds } } = input;
    const { owner, repo, pullRequestNumber, redisClient } = params;
    const cleared = await clearDeferredContinuationIfCurrent(
        redisClient,
        { owner, repo, pr: pullRequestNumber },
        params.ultrafixMeta?.workEpoch ?? 0,
    );
    if (!cleared) return { continued: false, reason: 'ultrafix_superseded' };
    if (!await reviewedHeadStillCurrent(params)) return retryMovedReview(params, state);
    let enqueued: boolean;
    try {
        enqueued = await enqueueNextStep(params, nextAction, (pauseSeconds || 60) * 1000, getNextStepNumber(state, nextAction));
    } catch (error) {
        if (!(error instanceof ReviewedHeadChangedError)) throw error;
        return retryMovedReview(params, state);
    }
    if (!enqueued) {
        return { continued: false, reason: NEXT_STEP_ALREADY_QUEUED_REASON, nextAction, score: latestScore, cycleCount };
    }
    return {
        continued: true, reason: decisionReason,
        nextAction, score: latestScore, cycleCount,
    };
}

interface CollectedReviewOutput {
    latestScore: number | null;
    reviewStatus: ReviewOutputStatus;
    isPartial: boolean;
    unresolvedReviewComments?: number[];
    /** Category of every remaining blocker in the current result set. */
    findingCategories: ReviewFindingCategory[];
    /** Findings of this review raised a third time after a decline. */
    disputedFindings?: UltrafixDisputedFinding[];
    /** Score history and stall count after this review was recorded. */
    stall?: UltrafixStallFields;
    /** The review's selected findings a validation before the fix could check. */
    validationCandidates?: UltrafixValidationCandidates;
}

function invalidReview(): CollectedReviewOutput {
    return { latestScore: null, reviewStatus: 'invalid', isPartial: false, findingCategories: [] };
}

async function collectReviewOutput(
    params: UltrafixContinuationParams,
    goal: number,
): Promise<CollectedReviewOutput> {
    if (params.completedAction !== 'review') {
        return { latestScore: null, reviewStatus: 'invalid', isPartial: false, findingCategories: [] };
    }
    const { owner, repo, pullRequestNumber, redisClient, correlatedLogger, correlationId } = params;
    try {
        const octokit = await withRetry(
            () => getAuthenticatedOctokit(),
            { ...retryConfigs.githubApi, correlationId },
            'get_authenticated_octokit_ultrafix_score',
        );
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        const allComments = await fetchAllComments(octokit, owner, repo, pullRequestNumber);
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        const pendingState = await getPendingReviewState(allComments, {
            repoOwner: owner, repoName: repo, pullRequestNumber, redisClient, correlatedLogger,
            currentReviewCommentIds: params.currentReviewCommentIds ?? [],
            currentReviewResultCount: params.currentReviewResultCount ?? 0,
            currentReviewPanelComplete: params.currentReviewPanelComplete,
        });
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        // Keep the worker's assigned-roster proof authoritative even if a
        // comment parser reports a clean score. Known blockers still take precedence.
        if (pendingState.reviewStatus === 'valid_clean' && params.currentReviewPanelComplete === false) return invalidReview();
        let disputedFindings: UltrafixDisputedFinding[] = [];
        let stall: UltrafixStallFields | undefined;
        let validationCandidates: UltrafixValidationCandidates | undefined;
        const findingCategories = pendingState.reviewStatus === 'valid_with_blockers'
            ? pendingState.unprocessedComments.flatMap(comment => comment.actionableFindings.map(finding => finding.category))
            : [];
        if (pendingState.reviewStatus !== 'invalid') {
            const priorDecline = await priorDeclineReader(params, allComments, pendingState.unprocessedComments);
            const findings = pendingState.unprocessedComments.flatMap(comment =>
                comment.actionableFindings.map(finding => ({
                    id: finding.id,
                    sourceCommentId: comment.id,
                    title: finding.title,
                    ...(finding.reraises && { reraises: finding.reraises }),
                    // A current review comment's author is the authenticated ProPR identity whose declines count.
                    ...(finding.reraises && { priorDecline: priorDecline(comment.author, finding.reraises) }),
                    position: [finding.title, finding.violatedRequirement].filter(Boolean).join(': '),
                })),
            );
            if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
            const recorded = await recordReviewFindings(redisClient, {
                owner,
                repo,
                pr: pullRequestNumber,
                workEpoch: params.ultrafixMeta?.workEpoch ?? 0,
                score: pendingState.latestScore,
                findings,
                review: { blockers: findingCategories.length, isPartial: pendingState.isPartial },
                canRecord: () => reviewedHeadStillCurrent(params, octokit),
            });
            if (recorded) {
                stall = { scoreHistory: recorded.scoreHistory, stalledReviews: recorded.stalledReviews, stallBestScore: recorded.stallBestScore };
            }
            if (pendingState.reviewStatus === 'valid_with_blockers') {
                disputedFindings = findDisputedFindings(recorded?.findingLifecycle, findings);
                validationCandidates = countValidationCandidates(pendingState.unprocessedComments, mustImplementFindings(recorded?.findingLifecycle));
            }
        }
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        correlatedLogger.info(
            {
                pullRequestNumber,
                latestScore: pendingState.latestScore,
                reviewStatus: pendingState.reviewStatus,
                isPartial: pendingState.isPartial,
                findingCategories,
                stalledReviews: stall?.stalledReviews,
                goal,
            },
            'Ultrafix loop: parsed latest review output',
        );
        return {
            latestScore: pendingState.latestScore,
            reviewStatus: pendingState.reviewStatus,
            isPartial: pendingState.isPartial,
            findingCategories,
            unresolvedReviewComments: pendingState.unprocessedComments.filter(comment => comment.actionableFindings.length > 0).map(comment => comment.id),
            ...(disputedFindings.length > 0 && { disputedFindings }),
            ...(stall && { stall }),
            ...(validationCandidates && { validationCandidates }),
        };
    } catch (err) {
        correlatedLogger.warn(
            { error: (err as Error).message, pullRequestNumber },
            'Ultrafix loop: failed to parse review output, scheduling a review retry',
        );
        return { latestScore: null, reviewStatus: 'invalid', isPartial: false, findingCategories: [] };
    }
}

/**
 * The next-action decision after a step; a recorded review's history and stall
 * count decide the stall stop. A fix a review calls for is preceded by a
 * validation when the loop's validation mode asks for one (ultrafixValidationStep.ts).
 */
async function decideNextAction(
    state: UltrafixLoopState,
    review: CollectedReviewOutput,
    completedAction: UltrafixAction,
): Promise<{ state: UltrafixLoopState; decision: ReturnType<typeof determineNextAction> }> {
    const current = review.stall ? { ...state, ...review.stall } : state;
    const decision = determineNextAction(current, review.latestScore, review.reviewStatus, {
        isPartial: review.isPartial, findingCategories: review.findingCategories, disputedFindings: review.disputedFindings,
        stallLimit: review.stall ? await loadUltrafixStallLimit() : 0,
    });
    insertValidationStep(decision, current, completedAction, review.validationCandidates);
    return { state: current, decision };
}

async function applyReviewEscalation(
    params: UltrafixContinuationParams,
    state: UltrafixLoopState,
    review: Awaited<ReturnType<typeof collectReviewOutput>>,
    decision: ReturnType<typeof determineNextAction>,
): Promise<UltrafixLoopState | null> {
    const { completedAction, redisClient } = params;
    const { latestScore, reviewStatus, isPartial } = review;
    // Existing goal, coverage, invalid-output, and overall cycle limits take precedence.
    if (completedAction === 'review' && latestScore !== null && !isPartial
        && reviewStatus !== 'invalid' && decision.action !== null) {
        const escalatedState = await recordUltrafixEscalationReview(redisClient, state, latestScore);
        if (!escalatedState) return null;
        state = escalatedState;
        if (state.escalation?.exhausted) {
            decision.action = null;
            decision.reason = 'Escalation exhausted: all available models and reasoning levels stalled';
        }
    }
    return state;
}

/**
 * Main continuation entry point. Call after a review or fix step completes
 * to decide whether to continue the ultrafix loop.
 *
 * Returns a ContinuationResult describing what happened.
 */
export async function continueUltrafixLoop(
    params: UltrafixContinuationParams,
): Promise<ContinuationResult> {
    const {
        owner, repo, pullRequestNumber, completedAction,
        redisClient, correlatedLogger,
    } = params;
    const workEpoch = params.ultrafixMeta?.workEpoch ?? 0;

    if (!await isUltrafixAutomaticWorkCurrent(
        redisClient,
        { owner, repo, pr: pullRequestNumber },
        workEpoch,
    )) {
        return { continued: false, reason: 'ultrafix_superseded', outcome: 'stopped' };
    }

    // 1. Load current loop state
    const state = await loadState(redisClient, owner, repo, pullRequestNumber);
    const stateWorkEpoch = typeof state?.workEpoch === 'number' ? state.workEpoch : 0;
    if (!state || !state.active || stateWorkEpoch !== workEpoch) {
        correlatedLogger.info(
            { pullRequestNumber, hasState: !!state },
            'Ultrafix loop: no active loop state, skipping continuation',
        );
        return {
            continued: false,
            reason: state && stateWorkEpoch !== workEpoch ? 'ultrafix_superseded' : 'no_active_loop',
            outcome: 'stopped',
        };
    }

    // A blocked fix step changed nothing, so it is not a completed fix; another
    // cycle would hit the same blocker. Stop the loop with that reason.
    if (params.blockedStep) {
        return finishUltrafixLoop({
            params, state, latestScore: null, reviewStatus: 'invalid', isPartial: false,
            decisionReason: ULTRAFIX_BLOCKED_STEP_REASON, blocked: true,
        });
    }

    if (completedAction === 'validate' && !await reviewedHeadStillCurrent(params)) return retryMovedReview(params, state);
    // 2. Record the completed action
    let updatedState = await recordAction(redisClient, {
        owner, repo, pr: pullRequestNumber, action: completedAction, workEpoch, publishedFixCommit: params.publishedFixCommit,
        // Only a fix settles selected findings and only a validation declines open ones; a review ignores them.
        declinedFindings: params.declinedFindings,
        unresolvedFindings: params.unresolvedFindings,
        validation: params.validationResult,
        ...(completedAction === 'validate' && params.reviewedHead && { canRecord: () => reviewedHeadStillCurrent(params) }),
    });
    if (!updatedState) {
        if (completedAction === 'validate' && !await reviewedHeadStillCurrent(params)) return retryMovedReview(params, state);
        // One epoch read decides both fields, so they cannot disagree when the
        // epoch moves between two separate Redis reads.
        const stillCurrent = await isUltrafixAutomaticWorkCurrent(
            redisClient,
            { owner, repo, pr: pullRequestNumber },
            workEpoch,
        );
        return stillCurrent
            ? { continued: false, reason: 'state_lost_after_record', outcome: 'failed' }
            : { continued: false, reason: 'ultrafix_superseded', outcome: 'stopped' };
    }

    correlatedLogger.info(
        { pullRequestNumber, completedAction, cycleCount: updatedState.cycleCount, goal: updatedState.goal },
        'Ultrafix loop: recorded completed action',
    );

    // 3. Check if ultrafix label is still present
    const labelPresent = await hasUltrafixLabel(owner, repo, pullRequestNumber, correlatedLogger);
    if (!labelPresent) {
        correlatedLogger.info({ pullRequestNumber }, 'Ultrafix loop: label removed, stopping loop');
        const stateCleared = await clearUltrafixStateIfCurrent(
            redisClient,
            { owner, repo, pr: pullRequestNumber },
            workEpoch,
        );
        if (!stateCleared) return { continued: false, reason: 'ultrafix_superseded' };
        await clearDeferredContinuationIfCurrent(
            redisClient,
            { owner, repo, pr: pullRequestNumber },
            workEpoch,
        );
        return { continued: false, reason: 'label_removed', cycleCount: updatedState.cycleCount,
            outcome: 'stopped', goal: updatedState.goal, maxCycles: updatedState.maxCycles };
    }

    // 4. Get the latest review score. Re-check after every async evidence
    // read, and before using it for the continuation.
    const review = await collectReviewOutput(params, updatedState.goal);
    if (!await reviewedHeadStillCurrent(params)) return retryMovedReview(params, updatedState);
    const { latestScore, reviewStatus, isPartial } = review;
    if (completedAction === 'review') {
        await recordLatestReviewScore(redisClient, { owner, repo, pr: pullRequestNumber }, workEpoch, latestScore);
    }

    // 5. Determine next action
    const decided = await decideNextAction(updatedState, review, completedAction);
    const { decision } = decided;
    if (!await reviewedHeadStillCurrent(params)) return retryMovedReview(params, updatedState);
    updatedState = await applyReviewEscalation(params, decided.state, review, decision);
    if (!updatedState) return { continued: false, reason: 'ultrafix_superseded' };
    if (!await reviewedHeadStillCurrent(params)) return retryMovedReview(params, updatedState);
    correlatedLogger.info(
        { pullRequestNumber, nextAction: decision.action, reason: decision.reason, latestScore, isPartial },
        'Ultrafix loop: next action decision',
    );

    // 6. If loop should stop, clean up
    if (decision.action === null) {
        const finished = await finishUltrafixLoop({
            params,
            state: updatedState,
            latestScore,
            reviewStatus,
            isPartial,
            decisionReason: decision.reason,
            unresolvedReviewComments: review.unresolvedReviewComments,
            styleFindingsOnly: decision.styleFindingsOnly,
            disputedFindings: decision.disputedFindings,
            stalled: decision.stalled,
        });
        return finished.reason === REVIEWED_HEAD_CHANGED ? retryMovedReview(params, updatedState) : finished;
    }

    params = withTerminalReviewer(params, updatedState);

    // 7. Readiness gating — verify all conditions before enqueueing
    const readiness = await evaluateReadiness(params, decision.action, getCheckRunDeps());
    if (!await reviewedHeadStillCurrent(params)) return retryMovedReview(params, updatedState);
    correlatedLogger.info(
        { pullRequestNumber, ready: readiness.ready, reasons: readiness.reasons },
        'Ultrafix loop: readiness check',
    );

    if (!readiness.ready) {
        return deferNextAction({
            params, nextAction: decision.action,
            readiness, latestScore, state: updatedState,
        });
    }

    return enqueueCurrentNextAction({
        params,
        nextAction: decision.action,
        decisionReason: decision.reason,
        latestScore,
        state: updatedState,
    });
}

async function retryMovedReview(params: UltrafixContinuationParams, state: UltrafixLoopState): Promise<ContinuationResult> {
    const { owner, repo, pullRequestNumber: pr, redisClient } = params;
    const workEpoch = params.ultrafixMeta?.workEpoch ?? 0;
    const identity = { owner, repo, pr };
    const snapshot = await loadStateSnapshot(redisClient, owner, repo, pr);
    if (!snapshot?.state.active || (snapshot.state.workEpoch ?? 0) !== workEpoch
        || snapshot.state.reviewCount !== state.reviewCount || snapshot.state.fixCount !== state.fixCount
        || !await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)) return { continued: false, reason: 'ultrafix_superseded' };
    const retry = { continued: false, deferred: true, reason: REVIEWED_HEAD_CHANGED, nextAction: 'review' as const,
        score: null, cycleCount: snapshot.state.cycleCount, workEpoch };
    // Never clear a same-epoch successor. If our own already-deferred fix
    // remains, its claim will turn the stale head binding into a review.
    const existing = await loadDeferredContinuation(redisClient, owner, repo, pr);
    if (existing) return existing.nextAction === 'review' || existing.reviewedHead === params.reviewedHead
        ? retry : { continued: false, reason: 'ultrafix_superseded' };
    const decision = determineNextAction({ ...snapshot.state, lastAction: 'review' }, null, 'invalid');
    if (decision.action === null) {
        return finishUltrafixLoop({ params: { ...params, reviewedHead: undefined, epicIncomplete: undefined }, state: snapshot.state,
            latestScore: null, reviewStatus: 'invalid', isPartial: false,
            staleTerminalExpectation: { rawState: snapshot.raw, workEpoch },
            decisionReason: `${REVIEWED_HEAD_CHANGED}: ${decision.reason}` });
    }
    const saved = await restoreDeferredContinuationIfUnchanged(redisClient, identity, { workEpoch, rawState: snapshot.raw },
        JSON.stringify({ ...identity, workEpoch, nextAction: 'review', savedAt: new Date().toISOString(),
            reason: REVIEWED_HEAD_CHANGED, userId: params.userId, ultrafixMeta: params.ultrafixMeta }));
    if (!saved) return { continued: false, reason: 'ultrafix_superseded' };
    await indexUltrafixResumeCandidate(redisClient, identity);
    return retry;
}
