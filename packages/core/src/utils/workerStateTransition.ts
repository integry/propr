import type { Redis } from 'ioredis';
import type {
    TaskTerminalReason,
    TaskState,
    TaskStateData,
    TaskStateExpectation,
    TaskStatePublicationResult,
    UpdateMetadata,
} from './workerStateManager.types.js';
import { db } from '../db/connection.js';
import { pullRequestNumberOfTask, requestPullRequestStatusSync } from '../services/pullRequestStatus/pullRequestStatusSignal.js';
import { getEventPublisher } from './eventPublisher.js';
import logger from './logger.js';
import { redactSecrets } from './secretRedaction.js';
import { runCostCapTerminalReason } from '../budget/runCostGuardContext.js';
import { isBookkeepingCancellation } from './workerStateManager.types.js';
import { appendTaskJournalEvent } from '../services/taskJournalEvents.js';

const COMPARE_AND_SET_TASK_STATE_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
end
redis.call('setex', KEYS[1], ARGV[2], ARGV[3])
return 1
`;

// Both keys live in the worker's existing standalone Redis instance. Do not
// fall back to an unfenced mutation if the Redis deployment refuses this CAS.
const LEASE_FENCED_TASK_STATE_SCRIPT = `
if redis.call('get', KEYS[2]) ~= ARGV[4] or redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
end
redis.call('setex', KEYS[1], ARGV[2], ARGV[3])
return 1
`;

export interface TaskStateTransition {
    state: TaskStateData;
    previousState: TaskState;
    reason: string;
    /** The previous state was a queue handoff, not a real cancellation. */
    previousWasBookkeeping?: boolean;
}

export function taskStateExpectation(task: TaskStateData): TaskStateExpectation {
    return {
        state: task.state,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        correlationId: task.correlationId,
        version: task.version,
    };
}

function matchesExpectation(task: TaskStateData, expectation: TaskStateExpectation): boolean {
    return task.state === expectation.state
        && task.createdAt === expectation.createdAt
        && task.updatedAt === expectation.updatedAt
        && task.correlationId === expectation.correlationId
        && (task.version ?? 0) === (expectation.version ?? 0);
}

function nextUpdatedAt(): string {
    return new Date().toISOString();
}

export function buildTaskStateMutation(
    current: TaskStateData,
    mutate: (state: TaskStateData, timestamp: string) => void,
): TaskStateData {
    const state = structuredClone(current);
    const timestamp = nextUpdatedAt();
    state.updatedAt = timestamp;
    state.version = (current.version ?? 0) + 1;
    mutate(state, timestamp);
    return state;
}

export interface TaskHistoryMetadataMarker {
    key: string;
    value: string;
}

export function buildTaskHistoryMetadataMutation(
    current: TaskStateData,
    historyState: TaskState,
    metadata: Record<string, unknown>,
    expectedLatestMarker?: TaskHistoryMetadataMarker,
): TaskStateData | 'missing_history' | null {
    if (expectedLatestMarker) {
        const latest = current.history.at(-1);
        if (current.state !== historyState || latest?.state !== historyState
            || latest.metadata?.[expectedLatestMarker.key] !== expectedLatestMarker.value) return null;
    }
    const index = current.history.findLastIndex(entry => entry.state === historyState);
    if (index < 0) return 'missing_history';
    return buildTaskStateMutation(current, next => {
        next.history[index].metadata = { ...next.history[index].metadata, ...metadata };
    });
}

function resolveTerminalReason(taskId: string, newState: TaskState, metadata: UpdateMetadata): TaskTerminalReason | undefined {
    // Jobs queued before the rename still report the legacy `user_cancelled`.
    const rawReason = metadata.historyMetadata?.cancellationReason;
    const cancellationReason = rawReason === 'user_cancelled' ? 'cancelled_by_user' : rawReason;
    const knownReasons = ['timed_out', 'cost_cap_exceeded', 'stalled', 'degenerate_output', 'blocked', 'cancelled_issue_closed', 'cancelled_label_removed', 'cancelled_pr_closed', 'cancelled_by_user', 'pr_merged', 'skipped_issue_processing', 'skipped_issue_done'];
    return metadata.terminalReason
        ?? (typeof cancellationReason === 'string' && knownReasons.includes(cancellationReason) ? cancellationReason as TaskTerminalReason : undefined)
        ?? (newState === 'cancelled' && /cancelled by user|user request/i.test(metadata.reason ?? '') ? 'cancelled_by_user' : undefined)
        // A run stopped at its spend cap ends that way whichever job path records the outcome.
        ?? runCostCapTerminalReason(taskId, newState);
}

export function buildTaskStateTransition(
    current: TaskStateData,
    newState: TaskState,
    metadata: UpdateMetadata,
): TaskStateTransition {
    const previousState = current.state;
    // Failure reasons quote agent output, which the API, MCP, CLI and comments show.
    const reason = redactSecrets(metadata.reason ?? `State changed from ${previousState}`);
    const state = buildTaskStateMutation(current, (next, timestamp) => {
        next.state = newState;
        next.terminalReason = resolveTerminalReason(current.taskId, newState, metadata);
        next.attempts = metadata.isRetry ? next.attempts + 1 : next.attempts;

        if (metadata.error) {
            next.lastError = {
                message: redactSecrets(metadata.error.message),
                category: metadata.error.category ?? 'unknown',
                timestamp,
            };
        }
        if (metadata.worktreeInfo) next.worktreeInfo = metadata.worktreeInfo;
        if (metadata.claudeResult) next.claudeResult = { ...metadata.claudeResult };
        if (metadata.prResult) next.prResult = metadata.prResult;
        next.history.push({
            state: newState,
            timestamp,
            reason,
            metadata: { ...metadata.historyMetadata, ...(next.terminalReason ? { terminalReason: next.terminalReason } : {}) },
        });
    });
    return { state, previousState, reason, previousWasBookkeeping: isBookkeepingCancellation(current) };
}

export async function compareAndSetTaskStateData(
    redis: Pick<InstanceType<typeof Redis>, 'eval'>,
    options: {
        key: string;
        stateExpiry: number;
        currentJson: string;
        state: TaskStateData;
        lease?: TaskStateExpectation['lease'];
    },
): Promise<boolean> {
    if (options.lease) {
        try {
            return Number(await redis.eval(LEASE_FENCED_TASK_STATE_SCRIPT, 2, options.key, options.lease.key,
                options.currentJson, options.stateExpiry, JSON.stringify(options.state), options.lease.token)) === 1;
        } catch {
            // Redis client errors can retain the command arguments (including
            // the private lease token). Do not expose them or retry unfenced.
            throw new Error('Redis could not verify the fenced task-state transition');
        }
    }
    const updated = await redis.eval(
        COMPARE_AND_SET_TASK_STATE_SCRIPT,
        1,
        options.key,
        options.currentJson,
        options.stateExpiry,
        JSON.stringify(options.state),
    );
    return Number(updated) === 1;
}

export async function compareAndSetTaskState(
    redis: Pick<InstanceType<typeof Redis>, 'get' | 'eval'>,
    options: {
        key: string;
        stateExpiry: number;
        expectation: TaskStateExpectation;
        newState: TaskState;
        metadata: UpdateMetadata;
    },
): Promise<TaskStateTransition | null> {
    const currentJson = await redis.get(options.key);
    if (!currentJson) return null;
    const current = JSON.parse(currentJson) as TaskStateData;
    if (!matchesExpectation(current, options.expectation)) return null;

    const transition = buildTaskStateTransition(current, options.newState, options.metadata);
    const updated = await compareAndSetTaskStateData(redis, {
        key: options.key,
        stateExpiry: options.stateExpiry,
        currentJson,
        state: transition.state,
        lease: options.expectation.lease,
    });
    return updated ? transition : null;
}

/** Journal a newly created task state as `queued`. Never throws: a failed append leaves the task untouched. */
export async function journalTaskStateCreation(state: TaskStateData): Promise<void> {
    await appendTaskJournalEvent({ state, previousState: null });
}

const TERMINAL_STATES = new Set<string>(['completed', 'failed', 'cancelled']);
const PULL_REQUEST_TASK_TYPES = new Set(['pr-comment', 'review', 'merge_conflict']);

/**
 * When a PR task finishes, the plan issue linked to that PR stops showing
 * refinement unless newer follow-up work for the PR is still queued or running.
 * Best effort: plan status must never block a task's own lifecycle.
 */
async function settlePlanRefinementAfterTask(taskId: string, transition: TaskStateTransition): Promise<void> {
    const { state, previousState } = transition;
    if (!TERMINAL_STATES.has(state.state) || previousState === state.state) return;
    const { issueRef } = state;
    const isPullRequestTask = PULL_REQUEST_TASK_TYPES.has(String(issueRef.type)) || /^pr-comments?-/.test(taskId);
    if (!isPullRequestTask || typeof issueRef.number !== 'number') return;
    try {
        const { settlePlanRefinementForPullRequest } = await import('../services/taskPlanning/planRefinementSettlement.js');
        await settlePlanRefinementForPullRequest(`${issueRef.repoOwner}/${issueRef.repoName}`, issueRef.number);
    } catch (error) {
        logger.warn({ taskId, error: (error as Error).message }, 'Failed to settle plan refinement after task finished');
    }
}

export async function publishTaskStateTransition(
    taskId: string,
    transition: TaskStateTransition,
    metadata: UpdateMetadata,
): Promise<TaskStatePublicationResult> {
    const { state, previousState, reason } = transition;
    const correlatedLogger = logger.withCorrelation(state.correlationId);
    correlatedLogger.info({
        taskId,
        issueNumber: state.issueRef.number,
        repository: `${state.issueRef.repoOwner}/${state.issueRef.repoName}`,
        previousState,
        newState: state.state,
        attempts: state.attempts,
    }, 'Task state updated');

    const publication: TaskStatePublicationResult = {
        historyPersisted: false,
        eventPublished: false,
        errors: [],
    };

    try {
        await db('task_history').insert({
            task_id: taskId,
            state: state.state,
            timestamp: state.updatedAt,
            reason,
            metadata: JSON.stringify({
                ...(metadata.historyMetadata ?? {}),
                ...(state.terminalReason ? { terminalReason: state.terminalReason } : {}),
                previousState,
                attempts: state.attempts,
                error: metadata.error,
                worktreeInfo: metadata.worktreeInfo,
                claudeResult: metadata.claudeResult,
                prResult: metadata.prResult,
                commitHash: metadata.commitHash,
            }),
        });
        publication.historyPersisted = true;
        correlatedLogger.debug({ taskId, newState: state.state }, 'Task state update persisted to database');
    } catch (error) {
        publication.errors.push(`history: ${(error as Error).message}`);
        correlatedLogger.error({
            error: (error as Error).message,
            taskId,
            version: state.version,
        }, 'Failed to persist task state update to database');
    }

    // Never throws; a failed append leaves the task's own outcome unchanged.
    await appendTaskJournalEvent(transition, metadata);

    try {
        publication.eventPublished = await getEventPublisher().publishTaskUpdate({
            taskId,
            state: state.state,
            previousState,
            repository: `${state.issueRef.repoOwner}/${state.issueRef.repoName}`,
            issueNumber: state.issueRef.number,
            timestamp: state.updatedAt,
            version: state.version,
            metadata: { attempts: state.attempts, reason: metadata.reason, ...(state.terminalReason ? { terminalReason: state.terminalReason } : {}) },
        });
        if (!publication.eventPublished) publication.errors.push('event: publisher returned false');
    } catch (error) {
        publication.errors.push(`event: ${(error as Error).message}`);
        correlatedLogger.error({
            error: (error as Error).message,
            taskId,
            version: state.version,
        }, 'Failed to publish task state update event');
    }

    await settlePlanRefinementAfterTask(taskId, transition);
    // Follow-up, review, conflict resolution and implementation start/end all
    // change the pull request status; the update runs outside this transition.
    const prResult = metadata.prResult ?? state.prResult;
    // Keep an already-published receipt visible without writing to a PR whose
    // current scope ProPR could not verify.
    if (!prResult?.publicationHold) {
        requestPullRequestStatusSync(`${state.issueRef.repoOwner}/${state.issueRef.repoName}`, pullRequestNumberOfTask(state.issueRef, prResult));
    }

    if (!publication.historyPersisted || !publication.eventPublished) {
        correlatedLogger.error({
            taskId,
            version: state.version,
            historyPersisted: publication.historyPersisted,
            eventPublished: publication.eventPublished,
            errors: publication.errors,
        }, 'Task state changed in Redis but publication was only partially successful');
    }
    return publication;
}
