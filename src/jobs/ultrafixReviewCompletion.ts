import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { getActionCounts, ultrafixStepCycle, type UltrafixOutcome } from '@propr/shared';
import { getUltrafixStateKey, loadOwnedState, saveOwnedState, type UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { isUltrafixAutomaticWorkCurrent, replaceUltrafixStateIfUnchanged } from './ultrafixAutomaticWorkEpoch.js';
import { signalPullRequestStatus } from './pullRequestStatusSignal.js';
import { completionScore } from './ultrafixFinalReview.js';
import { ultrafixEndedEvent, ultrafixOutcomeFromCompletion, writeUltrafixJournalEvent as journal } from './ultrafixJournal.js';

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
    { raw, completed, workEpoch, guard }: { raw: string; completed: UltrafixLoopState; workEpoch: number; guard: ReviewCompletionGuard }): Promise<boolean> {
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

type CompleteLoopParams = {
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
};

async function loadCompletionState(redis: Redis, params: CompleteLoopParams) {
    const guarded = params.reviewGuard || params.staleTerminalExpectation;
    const raw = guarded ? await redis.get(getUltrafixStateKey(params.owner, params.repo, params.pr)) : null;
    if (params.staleTerminalExpectation && raw !== params.staleTerminalExpectation.rawState) return null;
    const state = guarded ? (raw ? JSON.parse(raw) as UltrafixLoopState : null)
        : await loadOwnedState(redis, params, params.workEpoch);
    if (!state || (guarded && (!state.active || (state.workEpoch ?? 0) !== (params.workEpoch ?? 0)))) return null;
    return { state, raw };
}

async function saveCompletedState(redis: Redis, params: CompleteLoopParams, state: UltrafixLoopState, raw: string | null): Promise<boolean> {
    if (params.reviewGuard && raw) return commitGuardedReviewCompletion(redis, params, { raw, completed: state, workEpoch: params.workEpoch ?? 0, guard: params.reviewGuard });
    if (params.staleTerminalExpectation) {
        return replaceUltrafixStateIfUnchanged(redis, params, { ...params.staleTerminalExpectation,
            terminalGuard: { requireNoDeferred: true, claim: params.staleTerminalExpectation.claim } }, JSON.stringify(state));
    }
    return saveOwnedState(redis, state, params.workEpoch);
}

export async function completeLoop(redis: Redis, params: CompleteLoopParams): Promise<UltrafixLoopState | null> {
    const loaded = await loadCompletionState(redis, params);
    if (!loaded) return null;
    const { state, raw } = loaded;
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

    const saved = await saveCompletedState(redis, params, state, raw);
    if (!saved) return null;
    if (params.staleTerminalExpectation) signalPullRequestStatus(`${params.owner}/${params.repo}`, params.pr);
    await journal(ultrafixEndedEvent(state, { finalScore: state.finalScore, reason: params.completionReason,
        outcome: params.outcome ?? ultrafixOutcomeFromCompletion(params.completionStatus, params.completionReason) }));
    return state;
}
