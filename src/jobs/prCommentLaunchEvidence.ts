import type { Job } from 'bullmq';
import { TaskStates, type CommentJobData, type TaskStateData } from '@propr/core';
import { PRCommentUnknownLaunchError } from './prCommentModelAdmissionError.js';
import { handoffRepositoryKey, loadFollowupHandoff } from './followupHandoffStore.js';

interface LaunchEvidence {
    job: Job<CommentJobData>;
    taskId: string;
    preexistingState: TaskStateData | null;
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
}

/**
 * Called under the PR lease only when a stale queued model could not select
 * a runtime. No prior activity means there is no container to probe. A
 * matching durable handoff is inspected by the ordinary predecessor gate,
 * using the actual launch runtime, not the current default.
 */
export async function hasUnverifiedPRCommentAttempt(params: LaunchEvidence): Promise<boolean> {
    const { job, taskId, preexistingState, repoOwner, repoName, pullRequestNumber } = params;
    const candidateIds = new Set(job.data.containerCollisionTaskIds);
    if (job.data.containerCollisionTaskId) candidateIds.add(job.data.containerCollisionTaskId);
    // A worker stall can redeliver without incrementing attemptsMade. In-place
    // PR lock/predecessor waits are recorded before execution and prove those
    // prior deliveries never made it to the agent.
    const preExecutionWaits = (job.data.prLockWaitAttempts ?? 0) + (job.data.predecessorWaitAttempts ?? 0);
    const unaccountedStart = job.attemptsStarted > 1 + preExecutionWaits;
    if (job.attemptsMade > 0 || unaccountedStart || (preexistingState && preexistingState.state !== TaskStates.PENDING)
        || preexistingState?.history.some(entry => entry.state !== TaskStates.PENDING)) candidateIds.add(taskId);
    if (candidateIds.size === 0) return false;

    const handoff = await loadFollowupHandoff({}, {
        repository: handoffRepositoryKey(repoOwner, repoName), pull_request: pullRequestNumber,
    });
    if (handoff) candidateIds.delete(handoff.task_id);
    return candidateIds.size > 0;
}

export function assertVerifiedPRCommentAttempt(unverified: boolean, requests: ReadonlyArray<{ id: number; author: string }>): void {
    if (unverified) throw new PRCommentUnknownLaunchError(requests);
}
