import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import type { CommentJobData } from '@propr/core';
import { restoreDeferredContinuationIfUnchanged } from './ultrafixAutomaticWorkEpoch.js';
import { indexUltrafixResumeCandidate } from './ultrafixResumeIndex.js';
import { ReviewedHeadChangedError, reviewedHeadStillCurrent, REVIEWED_HEAD_CHANGED } from './ultrafixReviewedHead.js';

/** The checkout and the API response must describe the head that authorized this step. */
export function assertBoundStepHead(job: Job<CommentJobData>, observed: string | null | undefined): void {
    if (job.data.ultrafixMeta && job.data.ultrafixReviewedHead && observed !== job.data.ultrafixReviewedHead) {
        throw new ReviewedHeadChangedError();
    }
}

export async function assertCurrentBoundStep(job: Job<CommentJobData>, correlatedLogger: Logger, worktree?: string): Promise<void> {
    const { ultrafixMeta, ultrafixReviewedHead, repoOwner: owner, repoName: repo, pullRequestNumber } = job.data;
    if (!ultrafixMeta || !ultrafixReviewedHead) return;
    if (worktree) {
        const { createHooklessGit } = await import('@propr/core');
        const head = await createHooklessGit(worktree).revparse(['HEAD']);
        assertBoundStepHead(job, head.trim());
    }
    if (!await reviewedHeadStillCurrent({ owner, repo, pullRequestNumber, reviewedHead: ultrafixReviewedHead, correlatedLogger })) {
        throw new ReviewedHeadChangedError();
    }
}

/** No agent may run on a newer head under old review authorization. A
 * delayed step transfers to a fresh review via the same durable deferred
 * record and epoch/state CAS; it neither records a completed fix nor
 * overwrites an already published successor. */
export async function deferMovedBoundStep(job: Job<CommentJobData>, redis: Redis, correlatedLogger: Logger): Promise<{ stopped: boolean; deferred: boolean }> {
    const { ultrafixMeta, repoOwner: owner, repoName: repo, pullRequestNumber: pr } = job.data;
    if (!ultrafixMeta) return { stopped: false, deferred: false };
    const { determineNextAction, loadOwnedState, getUltrafixStateKey } = await import('./ultrafixOrchestrationService.js');
    const workEpoch = ultrafixMeta.workEpoch ?? 0;
    const raw = await redis.get(getUltrafixStateKey(owner, repo, pr));
    const state = await loadOwnedState(redis, { owner, repo, pr }, workEpoch);
    if (!state?.active || !raw || await redis.get(getUltrafixStateKey(owner, repo, pr)) !== raw) return { stopped: false, deferred: false };
    const decision = determineNextAction({ ...state, lastAction: 'review' }, null, 'invalid');
    if (decision.action === null) {
        const { finishUltrafixLoop } = await import('./ultrafixLoopContinuationHelpers.js');
        const result = await finishUltrafixLoop({ params: { owner, repo, pullRequestNumber: pr, completedAction: 'review',
            redisClient: redis, ultrafixMeta, correlatedLogger, correlationId: job.data.correlationId }, state,
            staleTerminalExpectation: { rawState: raw, workEpoch }, latestScore: null, reviewStatus: 'invalid', isPartial: false, decisionReason: `${REVIEWED_HEAD_CHANGED}: ${decision.reason}` });
        return { stopped: result.outcome !== undefined, deferred: false };
    }
    const saved = await restoreDeferredContinuationIfUnchanged(redis, { owner, repo, pr }, { workEpoch, rawState: raw },
        JSON.stringify({ owner, repo, pr, nextAction: 'review', savedAt: new Date().toISOString(), reason: REVIEWED_HEAD_CHANGED,
            userId: job.data.userId, ultrafixMeta, workEpoch }));
    if (saved) await indexUltrafixResumeCandidate(redis, { owner, repo, pr });
    return { stopped: false, deferred: saved };
}
