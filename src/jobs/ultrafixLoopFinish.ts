import { reviewedHeadStillCurrent, REVIEWED_HEAD_CHANGED } from './ultrafixReviewedHead.js';
import type { UltrafixOutcome } from '@propr/shared';
import { withUltrafixLabelTransition } from '@propr/core';
import { clearDeferredContinuationIfCurrent, clearUltrafixStateIfCurrent, completeLoop, getUltrafixStateKey,
    hasReviewReachedGoal, isUltrafixAutomaticWorkCurrent, type StaleTerminalExpectation, type UltrafixLoopState } from './ultrafixOrchestrationService.js';
import type { ReviewOutputStatus } from './reviewCommentGatherer.js';
import type { ContinuationResult, UltrafixContinuationParams } from './ultrafixLoopContinuation.js';
import { maybeEnableAutoMerge, postPrComment, removeUltrafixLabel } from './ultrafixLoopGithub.js';
import { finalizeEpicPullRequest } from './epicPrFinalization.js';
import { publishUltrafixLoopEndStatus } from './proprReviewStatus.js';
import { buildUltrafixStopNoticeHeader, stopNoticeExplanation } from './ultrafixStopNotice.js';
import { ULTRAFIX_EPIC_INCOMPLETE_REASON } from './ultrafixJournal.js';
import { loadSecretRedaction, type UltrafixDisputedFinding } from './ultrafixFindingDisputes.js';

/** The merged and total counts of the partial epic review the loop state retained; null for any other scope. */
export function retainedPartialEpic(state: Pick<UltrafixLoopState, 'originalScopeIsEpic' | 'originalScopeEpicReview'>): { mergedCount: number; totalCount: number } | null {
    const progress = state.originalScopeIsEpic === true ? state.originalScopeEpicReview?.epicProgress : undefined;
    return progress?.partial ? { mergedCount: progress.mergedCount, totalCount: progress.totalCount } : null;
}

/** Finish a loop without allowing an older automatic job to clean up newer work. */
type FinishLoopInput = {
    params: UltrafixContinuationParams;
    state: UltrafixLoopState;
    latestScore: number | null;
    reviewStatus: ReviewOutputStatus;
    isPartial: boolean;
    decisionReason: string;
    unresolvedReviewComments?: number[];
    staleTerminalExpectation?: StaleTerminalExpectation;
    /** The step stopped on a reported blocker. */
    blocked?: boolean;
    /** The review left only stylistic blockers, so no fix was scheduled. */
    styleFindingsOnly?: boolean;
    /** Findings raised a third time after a decline: the loop ends with `findings_disputed`. */
    disputedFindings?: readonly UltrafixDisputedFinding[];
    /** The review score stopped improving for the stall limit: the loop ends with `stalled`. */
    stalled?: boolean;
    /** Plain-words reason for the stop notice when none of the cases above applies. */
    stopExplanation?: string;
};

function loopStopDecision(input: FinishLoopInput) {
    const { params, state, latestScore, reviewStatus, isPartial, decisionReason, blocked, styleFindingsOnly } = input;
    const disputed = input.disputedFindings?.length ? input.disputedFindings : null;
    const { completedAction } = params;
    const goalMet = completedAction === 'review'
        && hasReviewReachedGoal(reviewStatus, latestScore, state.goal, isPartial);
    // A partial epic review judged only the merged plan issues: meeting the goal
    // ends the run, but it is not the epic's final review, so it is no success.
    // The loop state keeps the progress of the last epic review, so a caller that
    // finishes from a recorded score (recovery, re-arm) is held to it too.
    const epicIncomplete = goalMet ? params.epicIncomplete ?? retainedPartialEpic(state) : null;
    const goalReached = goalMet && !epicIncomplete;
    const outcome: UltrafixOutcome = goalReached ? 'goal_reached' : epicIncomplete ? 'epic_incomplete' : blocked ? 'stopped'
        : disputed ? 'findings_disputed' : input.stalled ? 'stalled'
        : styleFindingsOnly ? 'style_findings_only' : state.escalation?.exhausted ? 'failed' : 'cycles_exhausted';
    const completionReason = epicIncomplete
        ? `${ULTRAFIX_EPIC_INCOMPLETE_REASON}: ${epicIncomplete.mergedCount} of ${epicIncomplete.totalCount} plan issues merged (${decisionReason})`
        : decisionReason;
    return { goalReached, epicIncomplete, disputed, outcome, completionReason };
}

async function completedStateStillOwned(params: UltrafixContinuationParams, completed: UltrafixLoopState): Promise<boolean> {
    const { owner, repo, pullRequestNumber, redisClient } = params;
    const workEpoch = params.ultrafixMeta?.workEpoch ?? 0;
    return await isUltrafixAutomaticWorkCurrent(redisClient, { owner, repo, pr: pullRequestNumber }, workEpoch)
        && await redisClient.get(getUltrafixStateKey(owner, repo, pullRequestNumber)) === JSON.stringify(completed);
}

export async function finishUltrafixLoop(input: FinishLoopInput): Promise<ContinuationResult> {
    const { params, state, latestScore, blocked } = input;
    const { owner, repo, pullRequestNumber, completedAction, redisClient, correlatedLogger } = params;
    const workEpoch = params.ultrafixMeta?.workEpoch ?? 0;
    const identity = { owner, repo, pr: pullRequestNumber };
    const { goalReached, epicIncomplete, disputed, outcome, completionReason } = loopStopDecision(input);
    let finalScore = latestScore;
    let finalCycle = state.cycleCount;
    const epicFinalization = {
        owner, repo, pullRequestNumber, correlationId: params.correlationId, currentJobId: params.currentJobId,
        outcome, goal: state.goal, workEpoch,
        ...(params.reviewedHead && { expectedHeadSha: params.reviewedHead }),
    };
    let headChanged = false;
    const finishResult = await withUltrafixLabelTransition(redisClient, identity, async () => {
        if (!await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)) return false;
        if (!await reviewedHeadStillCurrent(params)) { headChanged = true; return false; }
        // The network read above must not relax the existing epoch fence.
        if (!await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)) return false;
        const completedState = await completeLoop(redisClient, {
            ...identity,
            completionStatus: goalReached ? 'succeeded' : 'failed',
            completionReason,
            finalScore: latestScore,
            workEpoch,
            outcome,
            staleTerminalExpectation: input.staleTerminalExpectation,
            ...(params.reviewedHead && { reviewGuard: { headSha: params.reviewedHead,
                confirm: () => reviewedHeadStillCurrent(params), onMoved: () => { headChanged = true; } } }),
            // A blocked fix never completed, so the loop stopped in that fix's cycle.
            ...(blocked ? { endedOn: { action: 'fix' as const, completed: false } } : {}),
        });
        if (!completedState) return false;
        if ((params.reviewedHead || input.staleTerminalExpectation)
            && !await completedStateStillOwned(params, completedState)) return false;
        finalScore = completedState.finalScore;
        finalCycle = completedState.finalCycle ?? finalCycle;
        if (!goalReached) {
            const redact = disputed ? await loadSecretRedaction() : (text: string) => text;
            const manualReason = stopNoticeExplanation({
                ...input, completedAction, epicIncomplete, disputed, redact,
                // The saved state holds the history including the review that stalled.
                stalled: input.stalled ? completedState : null,
            });
            const remaining = input.unresolvedReviewComments?.map(id =>
                `[review #${id}](https://github.com/${owner}/${repo}/pull/${pullRequestNumber}#issuecomment-${id})`);
            await postPrComment({
                owner,
                repo,
                pullRequestNumber,
                body: buildUltrafixStopNoticeHeader({
                    goal: state.goal, lastScore: completedState.finalScore,
                    cycle: completedState.finalCycle, maxCycles: completedState.maxCycles,
                }) + manualReason + (remaining?.length ? `\n\nUnresolved findings in ${remaining.join(', ')}.` : ''),
                correlatedLogger,
            });
            // The loop is over: the label must not keep advertising it as in progress.
            await removeUltrafixLabel(owner, repo, pullRequestNumber, correlatedLogger);
            // A completed epic's PR: nothing is merged; the plan's policy sends a "needs attention" notification.
            await finalizeEpicPullRequest({ ...epicFinalization, score: completedState.finalScore }, correlatedLogger);
            return true;
        }

        // Keep the bound successful receipt across label removal and future
        // epochs. A newer head must earn its own passing review.
        const stateSettled = params.reviewedHead
            ? await completedStateStillOwned(params, completedState)
            : await clearUltrafixStateIfCurrent(redisClient, identity, workEpoch);
        if (!stateSettled) return false;
        await clearDeferredContinuationIfCurrent(redisClient, identity, workEpoch);
        await removeUltrafixLabel(owner, repo, pullRequestNumber, correlatedLogger);
        await maybeEnableAutoMerge(
            { owner, repo, pullRequestNumber, correlationId: params.correlationId, currentJobId: params.currentJobId, expectedHeadSha: params.reviewedHead },
            correlatedLogger,
        );
        // A completed epic's PR: policy `merge` hands it to auto-merge, `review` notifies it is ready.
        await finalizeEpicPullRequest({ ...epicFinalization, score: completedState.finalScore }, correlatedLogger);
        return true;
    });
    if (!finishResult) return { continued: false, reason: headChanged ? REVIEWED_HEAD_CHANGED : 'ultrafix_superseded' };
    // The loop is over: the last reviewed head's `ProPR review` status shows the final review.
    await publishUltrafixLoopEndStatus({ owner, repo, pullRequestNumber, goalReached, expectedHeadSha: params.reviewedHead, redis: redisClient }, { logger: correlatedLogger });

    correlatedLogger.info(
        { pullRequestNumber, reason: completionReason, cycleCount: state.cycleCount, finalCycle, goalReached, outcome },
        'Ultrafix loop: loop finished',
    );
    return {
        continued: false,
        reason: completionReason,
        score: finalScore,
        cycleCount: state.cycleCount,
        outcome,
        goal: state.goal,
        maxCycles: state.maxCycles,
    };
}
