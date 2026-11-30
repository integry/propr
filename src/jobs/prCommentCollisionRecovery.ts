import { DelayedError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import {
    inspectLegacyDockerContainerLivenessForTask,
    inspectTaskContainerLivenessForTask,
    issueQueue,
    TaskStates,
    type CommentJobData,
    type ProviderAgentRuntime,
    type TaskContainerInspection,
    type TaskStateData,
    type UnprocessedComment,
    type WorkerStateManager,
} from '@propr/core';
import { restorePendingComments } from './prPendingComments.js';

export interface PRCommentContainerCollision {
    taskId: string;
    inspection: TaskContainerInspection;
    source: 'exact-label' | 'legacy-name' | 'runtime';
    runtime?: string;
}

async function inspectRemoteTaskLiveness(runtime: ProviderAgentRuntime, taskId: string) {
    try {
        const liveness = await runtime.inspectTaskLiveness?.(taskId);
        if (liveness === 'running' || liveness === 'stopped' || liveness === 'not_found') return liveness;
    } catch {
        return 'unavailable';
    }
    return 'unavailable';
}

/** Only collision-owned cancellation may create a replacement automatically. */
export function isContainerCollisionCancellation(state: TaskStateData | null): boolean {
    if (state?.state !== TaskStates.CANCELLED) return false;
    const cancellation = state.history.findLast(entry => entry.state === TaskStates.CANCELLED);
    if (cancellation) {
        return cancellation.reason.includes('agent_container_already_running')
            || cancellation.metadata?.recoveryReason === 'agent_container_already_running';
    }
    // Legacy task records may predate cancellation history metadata.
    return state.lastError?.message.includes('agent_container_already_running') === true;
}

/** Fail-closed collision check for the current task and any recovery ancestor. */
export async function inspectPRCommentContainerCollision(
    taskIds: string[],
    getRuntime = async () => (await import('@propr/core')).getAgentRuntime(),
): Promise<PRCommentContainerCollision | null> {
    const uniqueTaskIds = [...new Set(taskIds)];
    const firstTaskId = uniqueTaskIds[0];
    if (!firstTaskId) return null;
    let runtime: ProviderAgentRuntime;
    try {
        runtime = await getRuntime();
    } catch {
        return { taskId: firstTaskId, inspection: { liveness: 'unavailable', container: null }, source: 'runtime' };
    }
    for (const taskId of uniqueTaskIds) {
        if (runtime.kind !== 'docker') {
            const liveness = await inspectRemoteTaskLiveness(runtime, taskId);
            if (liveness === 'running' || liveness === 'unavailable') {
                return { taskId, inspection: { liveness, container: null }, source: 'runtime', runtime: runtime.kind };
            }
            continue;
        }
        const inspection = await inspectTaskContainerLivenessForTask(taskId);
        if (inspection.liveness === 'running' || inspection.liveness === 'unavailable') {
            return { taskId, inspection, source: 'exact-label' };
        }

        const legacyLiveness = await inspectLegacyDockerContainerLivenessForTask(taskId);
        if (legacyLiveness !== 'not_found') {
            return {
                taskId,
                inspection: {
                    liveness: legacyLiveness === 'running' ? 'running' : 'unavailable',
                    container: null,
                },
                source: 'legacy-name',
            };
        }
    }
    return null;
}

interface ScheduleRecoveryParams {
    job: Job<CommentJobData>;
    taskId: string;
    stateManager: WorkerStateManager;
    redisClient: Redis;
    pickedUpComments: UnprocessedComment[];
    delay: number;
    reason: string;
    correlatedLogger: Logger;
    containerCollisionTaskId?: string;
    containerCollisionTaskIds?: string[];
}

async function recordRecoveryLink(
    params: ScheduleRecoveryParams,
    replacementTaskId: string,
): Promise<void> {
    const { job, taskId, stateManager, reason, correlatedLogger } = params;
    const historyMetadata = {
        recoveryOfTaskId: taskId,
        replacementTaskId,
        recoveryReason: reason,
    };
    try {
        const replacementState = await stateManager.createTaskStateIfAbsent(replacementTaskId, {
            number: job.data.pullRequestNumber,
            pullRequestNumber: job.data.pullRequestNumber,
            repoOwner: job.data.repoOwner,
            repoName: job.data.repoName,
            type: 'pr-comment',
            comments: job.data.comments,
            modelName: job.data.llm ?? undefined,
        }, job.data.correlationId, replacementTaskId);
        if (replacementState) {
            await stateManager.updateHistoryMetadata(replacementTaskId, replacementState.state, historyMetadata);
        }

        const originalState = await stateManager.getTaskState(taskId);
        if (originalState) {
            await stateManager.updateHistoryMetadata(taskId, originalState.state, historyMetadata);
        }
    } catch (error) {
        correlatedLogger.warn({ taskId, replacementTaskId, error: (error as Error).message }, 'Failed to link PR comment recovery task state');
    }
}

/** Restore destructively claimed comments before publishing a delayed owner. */
export async function schedulePRCommentRecovery(
    params: ScheduleRecoveryParams,
): Promise<string | undefined> {
    const { job, taskId, redisClient, pickedUpComments, delay, reason, correlatedLogger } = params;
    await restorePendingComments(pickedUpComments, {
        repoOwner: job.data.repoOwner,
        repoName: job.data.repoName,
        pullRequestNumber: job.data.pullRequestNumber,
        redisClient,
    });

    const recoveryData = { ...job.data };
    delete recoveryData.prProcessingLockToken;
    delete recoveryData.prLockWaitAttempts;
    delete recoveryData.predecessorWaitAttempts;
    const recoveryJob = await issueQueue.add(job.name, {
        ...recoveryData,
        ...(params.containerCollisionTaskId
            ? { containerCollisionTaskId: params.containerCollisionTaskId }
            : {}),
        ...(params.containerCollisionTaskIds
            ? { containerCollisionTaskIds: params.containerCollisionTaskIds }
            : {}),
    }, { delay });
    const replacementTaskId = recoveryJob?.id ? String(recoveryJob.id) : undefined;
    correlatedLogger.info({ taskId, replacementTaskId, delay, reason, restoredCommentCount: pickedUpComments.length }, 'Scheduled PR comment recovery job');
    if (replacementTaskId) await recordRecoveryLink(params, replacementTaskId);
    return replacementTaskId;
}

interface PreExecutionRecoveryParams {
    job: Job<CommentJobData>;
    taskId: string;
    stateManager: WorkerStateManager;
    redisClient: Redis;
    pickedUpComments: UnprocessedComment[];
    correlatedLogger: Logger;
}

export interface PreExecutionRecoveryDecision {
    preexistingState: TaskStateData | null;
    result?: { status: string; reason: string; replacementTaskId?: string };
}

/** Preserve a latest explicit user cancellation before any replacement is queued. */
export async function evaluatePRCommentCancellation(
    params: PreExecutionRecoveryParams,
): Promise<PreExecutionRecoveryDecision> {
    const { job, taskId, stateManager, redisClient, pickedUpComments, correlatedLogger } = params;
    const preexistingState = await stateManager.getTaskState(taskId);
    if (preexistingState?.state !== TaskStates.CANCELLED
        || isContainerCollisionCancellation(preexistingState)) {
        return { preexistingState };
    }

    await restorePendingComments(pickedUpComments, {
        repoOwner: job.data.repoOwner,
        repoName: job.data.repoName,
        pullRequestNumber: job.data.pullRequestNumber,
        redisClient,
    });
    correlatedLogger.info({ taskId }, 'Task was already cancelled; preserving terminal state and not starting a recovery agent');
    return { preexistingState, result: { status: 'cancelled', reason: 'task_already_cancelled' } };
}

const PR_LOCK_WAIT_BASE_DELAY_MS = 10_000;
const PR_LOCK_WAIT_MAX_DELAY_MS = 120_000;

/** Backoff while another job holds the PR: 10s, 20s, 40s, 80s, then every 2 minutes. */
export function prLockWaitDelay(attempt: number): number {
    return Math.min(PR_LOCK_WAIT_BASE_DELAY_MS * 2 ** Math.max(0, attempt), PR_LOCK_WAIT_MAX_DELAY_MS);
}

const PREDECESSOR_WAIT_BASE_DELAY_MS = 60_000;
const PREDECESSOR_WAIT_MAX_DELAY_MS = 15 * 60_000;

/**
 * Backoff behind a blocked predecessor handoff: 1, 2, 4, 8 minutes, then every
 * 15 minutes. An operator hold can stand for days, so a fixed one-minute retry
 * would spin the worker for as long as nobody settles it.
 */
export function predecessorWaitDelay(attempt: number): number {
    return Math.min(PREDECESSOR_WAIT_BASE_DELAY_MS * 2 ** Math.max(0, attempt), PREDECESSOR_WAIT_MAX_DELAY_MS);
}

type WaitAttemptsField = 'prLockWaitAttempts' | 'predecessorWaitAttempts';

/**
 * Delays this same job — and so the same task — instead of queueing a
 * replacement. Claimed comments go back to the pending list first, exactly as
 * for a replacement job, so newer comments are batched with them on the next
 * attempt. Returns false when the job is not held by a worker and cannot be
 * delayed; the caller then falls back to a replacement job. The caller throws
 * DelayedError after releasing anything it holds.
 */
export async function delayPRCommentJobInPlace(
    params: Pick<ScheduleRecoveryParams, 'job' | 'taskId' | 'redisClient' | 'pickedUpComments' | 'correlatedLogger'>,
    options: { attemptsField: WaitAttemptsField; delayFor: (attempt: number) => number; reason: string; message: string },
): Promise<boolean> {
    const { job, taskId, redisClient, pickedUpComments, correlatedLogger } = params;
    if (!job.token || typeof job.moveToDelayed !== 'function') return false;
    await restorePendingComments(pickedUpComments, {
        repoOwner: job.data.repoOwner,
        repoName: job.data.repoName,
        pullRequestNumber: job.data.pullRequestNumber,
        redisClient,
    });
    const attempt = job.data[options.attemptsField] ?? 0;
    const delay = options.delayFor(attempt);
    await job.updateData({ ...job.data, [options.attemptsField]: attempt + 1 });
    await job.moveToDelayed(Date.now() + delay, job.token);
    correlatedLogger.info({ taskId, delay, attempt: attempt + 1, reason: options.reason, restoredCommentCount: pickedUpComments.length }, options.message);
    return true;
}

/**
 * Resolve cancellation ownership, then wait for the PR lock. A job running under
 * a worker waits in place — the same job, and so the same task, is delayed — so a
 * follow-up queued behind an hour-long run stays one pending task instead of
 * leaving a cancelled task behind every retry.
 */
export async function handlePRCommentLockContention(
    params: PreExecutionRecoveryParams,
): Promise<{ status: string; reason: string; replacementTaskId?: string }> {
    const cancellationDecision = await evaluatePRCommentCancellation(params);
    if (cancellationDecision.result) return cancellationDecision.result;
    const waited = await delayPRCommentJobInPlace(params, {
        attemptsField: 'prLockWaitAttempts', delayFor: prLockWaitDelay, reason: 'pr_locked_by_other_job',
        message: 'PR is locked by another job; waiting in place for the lock',
    });
    if (waited) throw new DelayedError();
    const replacementTaskId = await schedulePRCommentRecovery({
        ...params,
        delay: 10000,
        reason: 'pr_locked_by_other_job',
    });
    return { status: 'rescheduled', reason: 'pr_locked_by_other_job', replacementTaskId };
}

/** Resolves terminal ownership and container liveness before an agent starts. */
export async function evaluatePRCommentPreExecutionRecovery(
    params: PreExecutionRecoveryParams & { getRuntime?: () => Promise<ProviderAgentRuntime> },
): Promise<PreExecutionRecoveryDecision> {
    const { job, taskId, correlatedLogger } = params;
    const cancellationDecision = await evaluatePRCommentCancellation(params);
    const { preexistingState } = cancellationDecision;
    if (cancellationDecision.result) return cancellationDecision;
    const collisionCancellation = isContainerCollisionCancellation(preexistingState);

    const collisionAncestorTaskIds = [...new Set([
        ...(job.data.containerCollisionTaskIds ?? []),
        ...(job.data.containerCollisionTaskId ? [job.data.containerCollisionTaskId] : []),
    ])];
    const collision = await inspectPRCommentContainerCollision([taskId, ...collisionAncestorTaskIds], params.getRuntime);
    if (collision) {
        correlatedLogger.warn({
            taskId,
            collisionTaskId: collision.taskId,
            liveness: collision.inspection.liveness,
            inspectionSource: collision.source,
            runtime: collision.runtime,
            containerId: collision.inspection.container?.id,
            containerName: collision.inspection.container?.name,
        }, 'Agent execution for this task may already be running. Rescheduling without starting another attempt.');
        const replacementTaskId = await schedulePRCommentRecovery({
            ...params,
            delay: 60000,
            reason: 'agent_container_already_running',
            containerCollisionTaskId: job.data.containerCollisionTaskId ?? collision.taskId,
            containerCollisionTaskIds: [...new Set([...collisionAncestorTaskIds, collision.taskId])],
        });
        return { preexistingState, result: { status: 'rescheduled', reason: 'agent_container_already_running', replacementTaskId } };
    }

    if (collisionCancellation) {
        const replacementTaskId = await schedulePRCommentRecovery({
            ...params,
            delay: 3000,
            reason: 'cancelled_collision_attempt_recovery',
        });
        return { preexistingState, result: { status: 'rescheduled', reason: 'cancelled_collision_attempt_recovery', replacementTaskId } };
    }
    return { preexistingState };
}

/** Create only a genuinely new attempt; never overwrite recovery/cancellation history. */
export async function createPRCommentTaskStateIfMissing(params: {
    job: Job<CommentJobData>;
    taskId: string;
    stateManager: WorkerStateManager;
    preexistingState: TaskStateData | null;
    modelName: string | null;
    correlatedLogger: Logger;
}): Promise<void> {
    if (params.preexistingState) return;
    const { job, taskId, stateManager, modelName, correlatedLogger } = params;
    try {
        await stateManager.createTaskStateIfAbsent(taskId, {
            number: job.data.pullRequestNumber,
            pullRequestNumber: job.data.pullRequestNumber,
            repoOwner: job.data.repoOwner,
            repoName: job.data.repoName,
            type: 'pr-comment',
            comments: job.data.comments,
            modelName: modelName ?? undefined,
        }, job.data.correlationId, String(job.id ?? taskId));
    } catch (error) {
        correlatedLogger.warn({ taskId, error: (error as Error).message }, 'Failed to create initial task state, continuing anyway');
    }
}
