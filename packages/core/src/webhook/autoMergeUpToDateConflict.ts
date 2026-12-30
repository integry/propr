import { randomUUID } from 'node:crypto';
import logger from '../utils/logger.js';
import { getUltrafixStateRedis } from './checkRunHelpers.js';
import { recordDecision } from './autoMergeUpToDateDecision.js';
import type { UpToDateTarget, UpToDateDependencies, UpToDateOutcome } from './autoMergeUpToDate.js';

async function defaultQueueConflictResolution(input: { owner: string; repo: string; prNumber: number }): Promise<{ queued: boolean; reason?: string }> {
    // Loaded lazily: the detector pulls in queue and settings modules the merge path does not otherwise need.
    const { maybeQueueConflictResolution } = await import('./mergeConflictAutoResolve.js');
    const result = await maybeQueueConflictResolution({
        owner: input.owner, repoName: input.repo, prNumber: input.prNumber, trigger: 'auto_merge',
        redisClient: getUltrafixStateRedis() as never, correlationId: randomUUID(),
    });
    // A resolution already queued for this conflict state is as good as a new one.
    return { queued: result.outcome === 'queued' || result.reason === 'already_queued', reason: result.reason };
}

/** Both a rejected update request and an affirmative exact conflict trial
 * use the existing resolver, including its head/base reservation and comment
 * deduplication. Callers must confirm their own admission first. */
export async function handleUpdateConflict(target: UpToDateTarget, baseSha: string | undefined, deps: UpToDateDependencies): Promise<UpToDateOutcome> {
    const log = target.log ?? logger;
    let resolution: { queued: boolean; reason?: string } = { queued: false };
    try {
        resolution = await (deps.queueConflictResolution ?? defaultQueueConflictResolution)(target);
    } catch (queueError) {
        log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (queueError as Error).message }, 'Failed to queue conflict resolution for a behind PR');
    }
    // The resolver already logged the verified peer ownership. Do not turn
    // that skip into a local waiting decision or GitHub comment.
    if (resolution.reason === 'foreign_pr_origin') return 'waiting';
    const detail = resolution.queued
        ? 'automatic merge-conflict resolution was queued'
        : `automatic merge-conflict resolution did not start${resolution.reason ? ` (${resolution.reason})` : ''}`;
    await recordDecision(target, 'waiting_branch_update_conflict', { action: 'waiting', detail, baseSha, comment: !resolution.queued }, deps);
    return 'waiting';
}
