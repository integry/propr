import { formatTaskTerminalReason, isReviewProcessorReceipt } from '@propr/shared';
import {
    TaskStates,
    taskStateExpectation,
    type JobResult,
    type TaskStatePublicationResult,
    type TaskState,
    type TaskStateExpectation,
    type UpdateMetadata,
    type WorkerStateManager,
} from '@propr/core';
import { sanitizeErrorMessage } from './errorSanitizer.js';
import { isFollowupHandoffOwnershipLossReceipt } from './prCommentHandoffReceipt.js';

const MAX_FINALIZATION_RETRY_DELAY_MS = 1_000;
const TERMINAL_STATES = new Set<TaskState>([
    TaskStates.COMPLETED,
    TaskStates.FAILED,
    TaskStates.CANCELLED,
]);

type TaskStateStore = Pick<
    WorkerStateManager,
    'getTaskState' | 'updateTaskStateIfCurrentDetailed'
>;

export type PRCommentTaskFinalizationOutcome =
    | 'finalized'
    | 'partial_publication'
    | 'already_terminal'
    | 'owned_by_review_processor'
    | 'owned_by_followup_handoff'
    | 'retry_pending'
    | 'retry_scheduled'
    | 'state_changed'
    | 'task_missing';

export interface PRCommentTaskFinalizationResult {
    outcome: PRCommentTaskFinalizationOutcome;
    stateChanged: boolean;
    publication?: TaskStatePublicationResult;
}

export interface PRCommentTaskFinalizationOptions {
    expectation?: TaskStateExpectation;
    signal?: AbortSignal;
}

interface FinalTransition {
    state: TaskState;
    metadata: UpdateMetadata;
}

function sanitizedProcessorText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim()
        ? sanitizeErrorMessage(value)
        : undefined;
}

function publicationSucceeded(publication: TaskStatePublicationResult): boolean {
    return publication.historyPersisted && publication.eventPublished;
}

function completedResultRecap(status: string | undefined, reason: string | undefined): string {
    if (reason === 'review_moved_to_continuation') {
        return 'Review processing moved to the continuation pull request.';
    }
    if (reason === 'ultrafix_waiting_for_exact_head_checks') {
        return 'Review deferred until the continuation pull request passes its exact-head checks.';
    }
    if (reason === 'pull_request_merged') return 'Skipped the pull request follow-up because the pull request was already merged.';
    if (reason === 'pull_request_closed') return 'Skipped the pull request follow-up because the pull request was closed.';
    if (status === 'partial') return 'Published the partial pull request follow-up result.';
    if (status === 'skipped') return 'Skipped the pull request follow-up because no further work was needed.';
    return 'Completed the pull request follow-up.';
}

async function waitForFinalizationRetry(attempt: number): Promise<void> {
    const delayMs = Math.min(10 * (2 ** attempt), MAX_FINALIZATION_RETRY_DELAY_MS);
    await new Promise(resolve => setTimeout(resolve, delayMs));
}

function completedTransition(result: JobResult | undefined): FinalTransition {
    const status = result?.status;
    const safeStatus = sanitizedProcessorText(status);
    const reason = result ? sanitizedProcessorText(result.reason) : undefined;
    const historyMetadata = {
        finalizedBy: 'bullmq_completed',
        jobResultStatus: safeStatus ?? null,
        jobResultReason: reason ?? null,
        notificationRecap: completedResultRecap(safeStatus, reason),
    };

    switch (status) {
        case 'complete':
        case 'completed':
        case 'partial':
        case 'skipped':
            return {
                state: TaskStates.COMPLETED,
                metadata: {
                    reason: status === 'skipped'
                        ? sanitizeErrorMessage(`PR comment job skipped${reason ? `: ${reason}` : ''}`)
                        : 'PR comment job completed',
                    historyMetadata,
                },
            };
        case 'cancelled':
            return {
                state: TaskStates.CANCELLED,
                metadata: {
                    reason: formatTaskTerminalReason(reason ?? ''),
                    historyMetadata: { ...historyMetadata, cancellationReason: reason },
                },
            };
        case 'requeued':
        case 'rescheduled':
            return {
                state: TaskStates.CANCELLED,
                metadata: {
                    reason: sanitizeErrorMessage(`PR comment job ${status}${reason ? `: ${reason}` : ''}`),
                    historyMetadata,
                },
            };
        case 'failed':
            return failedTransition(reason ?? 'PR comment job returned a failed result', 'bullmq_completed');
        default: {
            const diagnostic = status
                ? `Unexpected PR comment job result status: ${safeStatus ?? '[invalid]'}`
                : 'PR comment job completed without a result status';
            return failedTransition(diagnostic, 'bullmq_completed');
        }
    }
}

function failedTransition(errorMessage: string, finalizedBy: string): FinalTransition {
    const message = sanitizeErrorMessage(errorMessage);
    return {
        state: TaskStates.FAILED,
        metadata: {
            reason: 'PR comment job failed',
            error: { message, category: 'worker' },
            historyMetadata: { finalizedBy, error: message },
        },
    };
}

async function applyFinalTransition(
    taskId: string,
    transition: FinalTransition,
    stateManager: TaskStateStore,
    options: PRCommentTaskFinalizationOptions = {},
): Promise<PRCommentTaskFinalizationResult> {
    for (let attempt = 0; ; attempt++) {
        options.signal?.throwIfAborted();
        const current = await stateManager.getTaskState(taskId);
        options.signal?.throwIfAborted();
        if (!current) return { outcome: 'task_missing', stateChanged: false };
        if (TERMINAL_STATES.has(current.state)) {
            return { outcome: 'already_terminal', stateChanged: false };
        }
        const updated = await stateManager.updateTaskStateIfCurrentDetailed(
            taskId,
            options.expectation ?? taskStateExpectation(current),
            transition.state,
            transition.metadata,
        );
        if (updated) {
            return {
                outcome: publicationSucceeded(updated.publication)
                    ? 'finalized'
                    : 'partial_publication',
                stateChanged: true,
                publication: updated.publication,
            };
        }
        if (options.expectation) {
            return { outcome: 'state_changed', stateChanged: false };
        }
        await waitForFinalizationRetry(attempt);
    }
}

export async function finalizeCompletedPRCommentTask(
    taskId: string,
    result: JobResult | undefined,
    stateManager: TaskStateStore,
    options?: PRCommentTaskFinalizationOptions,
): Promise<PRCommentTaskFinalizationResult> {
    if (isReviewProcessorReceipt(result)) {
        return { outcome: 'owned_by_review_processor', stateChanged: false };
    }
    // This worker did not own the result or the task anymore. The successor
    // is the only writer permitted to finalize it, even when BullMQ reports
    // that the relinquishing delivery completed normally.
    if (isFollowupHandoffOwnershipLossReceipt(result)) {
        return { outcome: 'owned_by_followup_handoff', stateChanged: false };
    }
    return applyFinalTransition(taskId, completedTransition(result), stateManager, options);
}

export async function finalizeFailedPRCommentTask(
    taskId: string,
    error: Error,
    stateManager: TaskStateStore,
    options?: PRCommentTaskFinalizationOptions,
): Promise<PRCommentTaskFinalizationResult> {
    return applyFinalTransition(
        taskId,
        failedTransition(error.message, 'bullmq_failed'),
        stateManager,
        options,
    );
}
