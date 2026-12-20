import { DelayedError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import {
    inspectLegacyDockerContainerLivenessForTask,
    inspectTaskContainerLivenessForTask,
    issueQueue,
    TaskStates,
    type AgentRunLiveness,
    type CommentJobData,
    type ProviderAgentRuntime,
    type TaskContainerInspection,
    type TaskStateData,
    type UnprocessedComment,
    type WorkerStateManager,
} from '@propr/core';
import { automaticCiBatchHandle } from './prAutomaticCiBatch.js';
import { restorePendingComments } from './prPendingComments.js';
import { keepOwnCommandComment } from './prCommentCommandOwnership.js';

export interface PRCommentContainerCollision {
    taskId: string;
    inspection: TaskContainerInspection;
    source: 'exact-label' | 'legacy-name' | 'runtime';
    runtime?: string;
}

async function inspectRemoteTaskCollision(
    runtime: ProviderAgentRuntime,
    taskIds: string[],
): Promise<PRCommentContainerCollision | null> {
    if (!runtime.inspectTaskLiveness) return null;
    let unavailable: PRCommentContainerCollision | null = null;
    for (const taskId of taskIds) {
        let liveness: AgentRunLiveness;
        try {
            liveness = await runtime.inspectTaskLiveness(taskId);
        } catch {
            liveness = 'unavailable';
        }
        if (liveness === 'running' || liveness === 'unavailable') {
            const collision = { taskId, inspection: { liveness, container: null }, source: 'runtime', runtime: runtime.kind } as const;
            if (liveness === 'running') return collision;
            unavailable ??= collision;
        }
    }
    return unavailable;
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

type ResolveCollisionRuntime = () => Promise<ProviderAgentRuntime | null>;

/**
 * The runtime task `taskId`'s latest run was placed on, when one is recorded
 * (an agent listing several runners); undefined otherwise. Suites that mock
 * `@propr/core` with a fixed export list may not provide the lookup.
 */
async function recordedTaskRuntime(taskId: string): Promise<ProviderAgentRuntime | undefined> {
    const core = await import('@propr/core') as { taskAgentRunnerRuntime?: (taskId: string) => Promise<ProviderAgentRuntime | undefined> };
    if (typeof core.taskAgentRunnerRuntime !== 'function') return undefined;
    try { return await core.taskAgentRunnerRuntime(taskId); } catch { return undefined; }
}

/**
 * Check for collisions with the current task and any recovery ancestor. Each
 * task is asked of the runner its run was placed on, when recorded; otherwise
 * of the runtime the agent selects. A selected runtime of `null` means the
 * caller cannot infer the launch runtime and must use persisted execution
 * evidence instead, so such tasks are not probed.
 */
export async function inspectPRCommentContainerCollision(
    taskIds: string[],
    getRuntime: ResolveCollisionRuntime = async () => (await import('@propr/core')).getAgentRuntime(),
    getRecordedRuntime: (taskId: string) => Promise<ProviderAgentRuntime | undefined> = recordedTaskRuntime,
): Promise<PRCommentContainerCollision | null> {
    const uniqueTaskIds = [...new Set(taskIds)];
    const firstTaskId = uniqueTaskIds[0];
    if (!firstTaskId) return null;
    let selected: Promise<{ runtime: ProviderAgentRuntime | null } | 'failed'> | undefined;
    const selectedRuntime = () => selected ??= getRuntime().then(runtime => ({ runtime }), () => 'failed' as const);
    let unavailable: PRCommentContainerCollision | null = null;
    for (const taskId of uniqueTaskIds) {
        let runtime: ProviderAgentRuntime | null | undefined = await getRecordedRuntime(taskId);
        if (!runtime) {
            const resolved = await selectedRuntime();
            if (resolved === 'failed') return { taskId: firstTaskId, inspection: { liveness: 'unavailable', container: null }, source: 'runtime' };
            runtime = resolved.runtime;
        }
        // A caller that cannot infer the launch runtime must use persisted execution evidence instead.
        if (!runtime) continue;
        if (runtime.kind === 'docker') {
            const collision = await inspectDockerTaskCollision([taskId]);
            if (collision) return collision;
            continue;
        }
        const collision = await inspectRemoteTaskCollision(runtime, [taskId]);
        if (collision?.inspection.liveness === 'running') return collision;
        unavailable ??= collision;
    }
    return unavailable;
}

async function inspectDockerTaskCollision(uniqueTaskIds: string[]): Promise<PRCommentContainerCollision | null> {
    for (const taskId of uniqueTaskIds) {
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
    remoteLivenessUnavailableAttempts?: number;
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
    if (automaticCiBatchHandle(job, '', '')) {
        // A replacement loses the exact collector identity and could run an
        // original CI input twice. A real worker delays in place; otherwise
        // fail the attempt before restoring comments or adding another job.
        throw new Error('Automatic CI recovery requires the original active queue delivery');
    }
    // The replacement carries its own command comment; only the rest returns to the shared list.
    const own = keepOwnCommandComment(job.data, pickedUpComments);
    await restorePendingComments(own.restore, {
        repoOwner: job.data.repoOwner,
        repoName: job.data.repoName,
        pullRequestNumber: job.data.pullRequestNumber,
        redisClient,
    });

    const recoveryData = { ...job.data, ...(own.comments ? { comments: own.comments } : {}) };
    // These private references authorize only the already persisted job ID.
    // Generic replacements are never another owner of the CI overlay.
    delete recoveryData.automaticCiCooldown;
    delete recoveryData.prProcessingLockToken;
    delete recoveryData.prLockWaitAttempts;
    delete recoveryData.predecessorWaitAttempts;
    const remoteLivenessUnavailableAttempts = params.remoteLivenessUnavailableAttempts ?? job.data.remoteLivenessUnavailableAttempts;
    if (remoteLivenessUnavailableAttempts) recoveryData.remoteLivenessUnavailableAttempts = remoteLivenessUnavailableAttempts;
    else delete recoveryData.remoteLivenessUnavailableAttempts;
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
    correlatedLogger.info({ taskId, replacementTaskId, delay, reason, restoredCommentCount: own.restore.length }, 'Scheduled PR comment recovery job');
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
    // The waiting job keeps its own command comment; only the rest returns to the shared list.
    const own = keepOwnCommandComment(job.data, pickedUpComments);
    await restorePendingComments(own.restore, {
        repoOwner: job.data.repoOwner,
        repoName: job.data.repoName,
        pullRequestNumber: job.data.pullRequestNumber,
        redisClient,
    });
    const attempt = job.data[options.attemptsField] ?? 0;
    const delay = options.delayFor(attempt);
    await job.updateData({ ...job.data, ...(own.comments ? { comments: own.comments } : {}), [options.attemptsField]: attempt + 1 });
    await job.moveToDelayed(Date.now() + delay, job.token);
    correlatedLogger.info({ taskId, delay, attempt: attempt + 1, reason: options.reason, restoredCommentCount: own.restore.length }, options.message);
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

async function deferLivePRComment(input: {
    params: PreExecutionRecoveryParams & { keepQueueIdentity?: boolean };
    collision: NonNullable<Awaited<ReturnType<typeof inspectPRCommentContainerCollision>>>;
    collisionAncestorTaskIds: string[];
    remoteLivenessUnavailableAttempts: number;
}): Promise<NonNullable<PreExecutionRecoveryDecision['result']>> {
    const { params, collision, collisionAncestorTaskIds, remoteLivenessUnavailableAttempts } = input;
    const { job, taskId, correlatedLogger } = params;
    correlatedLogger.warn({
        taskId,
        collisionTaskId: collision.taskId,
        liveness: collision.inspection.liveness,
        inspectionSource: collision.source,
        runtime: collision.runtime,
        remoteLivenessUnavailableAttempts: remoteLivenessUnavailableAttempts || undefined,
        containerId: collision.inspection.container?.id,
        containerName: collision.inspection.container?.name,
    }, 'Agent execution for this task may already be running. Rescheduling without starting another attempt.');
    if (params.keepQueueIdentity) {
        // A successful restart must retain the exact holder. Keep the
        // existing provider/liveness checks, but wait in place.
        if (!job.token) throw new Error('Automatic CI collision wait requires the active queue token');
        await job.updateData({ ...job.data, remoteLivenessUnavailableAttempts });
        await job.moveToDelayed(Date.now() + 60_000, job.token);
        throw new DelayedError();
    }
    const replacementTaskId = await schedulePRCommentRecovery({
        ...params,
        delay: 60000,
        reason: 'agent_container_already_running',
        containerCollisionTaskId: job.data.containerCollisionTaskId ?? collision.taskId,
        containerCollisionTaskIds: [...new Set([...collisionAncestorTaskIds, collision.taskId])],
        remoteLivenessUnavailableAttempts,
    });
    return { status: 'rescheduled', reason: 'agent_container_already_running', replacementTaskId };
}

const MAX_REMOTE_LIVENESS_DEFERRALS = 3;

/** Resolves terminal ownership and container liveness before an agent starts. */
export async function evaluatePRCommentPreExecutionRecovery(
    params: PreExecutionRecoveryParams & { getRuntime?: ResolveCollisionRuntime; keepQueueIdentity?: boolean },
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
    const remoteLivenessUnavailable = collision?.runtime !== undefined && collision.inspection.liveness === 'unavailable';
    const previousUnavailableAttempts = job.data.remoteLivenessUnavailableAttempts ?? 0;
    if (collision && remoteLivenessUnavailable && previousUnavailableAttempts >= MAX_REMOTE_LIVENESS_DEFERRALS) {
        correlatedLogger.warn({
            taskId,
            collisionTaskId: collision.taskId,
            runtime: collision.runtime,
            remoteLivenessUnavailableAttempts: previousUnavailableAttempts,
        }, 'Remote agent liveness is still unavailable after three deferrals. Continuing follow-up recovery.');
    } else if (collision) {
        const result = await deferLivePRComment({
            params, collision, collisionAncestorTaskIds,
            remoteLivenessUnavailableAttempts: remoteLivenessUnavailable ? previousUnavailableAttempts + 1 : 0,
        });
        return { preexistingState, result };
    }

    if (!collision && previousUnavailableAttempts > 0) {
        const updatedData = { ...job.data };
        delete updatedData.remoteLivenessUnavailableAttempts;
        try {
            await job.updateData(updatedData);
        } catch (error) {
            await restorePendingComments(params.pickedUpComments, { ...job.data, redisClient: params.redisClient });
            throw error;
        }
    }

    if (collisionCancellation) {
        if (params.keepQueueIdentity) return {
            preexistingState, result: { status: 'cancelled', reason: 'automatic_ci_legacy_collision_cancellation' },
        };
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
