import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { CommentJobData } from '@propr/core';
import { loadOwnedState } from './ultrafixOrchestrationService.js';
import { finishUltrafixLoop } from './ultrafixLoopContinuationHelpers.js';

/** The ordinary terminal path fences by epoch, journals the outcome, and retires only its own circuit breaker. */
export async function finishUnavailablePin(job: Job<CommentJobData>, redisClient: Redis, correlatedLogger: Logger, reason: string): Promise<void> {
    const { repoOwner: owner, repoName: repo, pullRequestNumber, commandMode, correlationId, ultrafixMeta } = job.data;
    const state = await loadOwnedState(redisClient, { owner, repo, pr: pullRequestNumber }, ultrafixMeta?.workEpoch ?? 0);
    if (!state?.active) return;
    await finishUltrafixLoop({
        params: { owner, repo, pullRequestNumber, completedAction: commandMode === 'review' ? 'review' : 'fix',
            correlationId: correlationId ?? String(job.id), ultrafixMeta, redisClient, correlatedLogger, currentJobId: job.id },
        state, latestScore: null, reviewStatus: 'invalid', isPartial: false, blocked: true,
        decisionReason: reason, stopExplanation: reason,
    });
}
