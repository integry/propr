import { randomUUID } from 'node:crypto';
import { reviewProcessorReceipt } from '@propr/shared';
import { TaskStates, taskStateExpectation, type TaskStateData, type WorkerStateManager } from '@propr/core';
import type { JobResult, ReviewResult } from './prCommentReviewJob.js';
import { isPostedReview } from './reviewCompletionComment.js';
import { reviewFailureDetail } from './reviewCommentFormatter.js';
import { buildReviewNotificationRecap, buildReviewNotificationSummary } from './notificationRecap.js';
import { ownsReviewTaskSettlement, REVIEW_SETTLEMENT_ID, type ReviewTaskSettlement } from './reviewTaskSettlement.js';

const PANEL_FAILURE_DETAILS: Record<NonNullable<ReviewResult['panelFailure']>, string> = {
    missing: 'Assigned reviewer returned no result',
    duplicate: 'Assigned reviewer returned duplicate results',
    invalid_publication: 'Assigned reviewer has missing or duplicate publication evidence',
    unavailable: 'Required panel reviewer was unavailable',
    unpublishable: 'The review output could not be published.',
};

const TERMINAL_STATES = new Set<TaskStateData['state']>([TaskStates.CANCELLED, TaskStates.COMPLETED, TaskStates.FAILED]);

function observedReviewJobResult(current: TaskStateData | null, pullRequestNumber: number): JobResult {
    switch (current?.state) {
        case TaskStates.CANCELLED: return { status: 'cancelled', reason: current.terminalReason };
        case TaskStates.COMPLETED: return { status: 'complete', reason: 'Review task was already completed', pullRequestNumber };
        case TaskStates.FAILED: return { status: 'failed', reason: 'Review task was already failed', pullRequestNumber };
        default: return { status: 'review_settlement_unconfirmed', reason: 'Could not confirm the review task state', pullRequestNumber };
    }
}

function buildReviewHistory(reviewResults: readonly ReviewResult[]) {
    const failures: string[] = [];
    const reviewHistory = reviewResults.map(result => {
        const { assignment: { agentAlias, model, label }, commentId, commentUrl } = result;
        const success = isPostedReview(result);
        const error = success ? undefined : (result.panelFailure ? PANEL_FAILURE_DETAILS[result.panelFailure] : undefined)
            ?? reviewFailureDetail(result.error)
            ?? reviewFailureDetail(result.analysisResult.error)
            ?? (result.analysisResult.success ? 'The review output could not be published.' : 'The provider call failed without an error message.');
        if (error) failures.push(`${agentAlias}:${model} failed: ${error}`);
        return { model, label, success, commentId, commentUrl, error };
    });
    return { failures, reviewHistory };
}

function summarizeReviewOutcome(total: number, failures: string[]) {
    const reviewsFailed = failures.length;
    const reviewsPosted = total - reviewsFailed;
    const allFailed = reviewsPosted === 0 && reviewsFailed > 0;
    const reason = reviewsFailed > 0
        ? `${reviewsPosted} of ${total} reviews posted; ${failures.join('; ')}`
        : reviewsPosted === 0 ? 'No review results were recorded' : 'Review processing completed successfully';
    return { reviewsFailed, reviewsPosted, allFailed, reason };
}

/** Task state and notifications describe published work; provider evidence uses the original results. */
export async function settleReviewTask(params: {
    taskId: string;
    stateManager: Pick<WorkerStateManager, 'getTaskState' | 'updateTaskStateIfCurrentDetailed'>;
    pullRequestNumber: number;
    reviewResults: readonly ReviewResult[];
    ultrafixHistoryMeta?: Record<string, unknown>;
    reviewedHead?: string | null;
    canSettle?: () => Promise<boolean>;
}): Promise<{ result: JobResult; settlement?: ReviewTaskSettlement }> {
    const { taskId, stateManager, pullRequestNumber, reviewResults, ultrafixHistoryMeta } = params;
    const current = await stateManager.getTaskState(taskId);
    if (!current || TERMINAL_STATES.has(current.state)) {
        return { result: reviewProcessorReceipt(observedReviewJobResult(current, pullRequestNumber)) };
    }
    const { failures, reviewHistory } = buildReviewHistory(reviewResults);
    const { reviewsFailed, reviewsPosted, allFailed, reason } = summarizeReviewOutcome(reviewResults.length, failures);
    const settlement: ReviewTaskSettlement = { state: allFailed ? TaskStates.FAILED : TaskStates.COMPLETED, id: randomUUID() };
    const notificationResults = reviewResults.map((result, index) => ({
        ...result, analysisResult: { ...result.analysisResult, success: reviewHistory[index].success },
    }));
    if (params.canSettle && !await params.canSettle()) {
        return { result: reviewProcessorReceipt(observedReviewJobResult(current, pullRequestNumber)) };
    }
    const updated = await stateManager.updateTaskStateIfCurrentDetailed(taskId, taskStateExpectation(current), settlement.state, {
        reason,
        ...(allFailed && { error: { message: reason } }),
        historyMetadata: {
            commandMode: 'review',
            ...(params.reviewedHead ? { reviewedHead: params.reviewedHead } : {}),
            reviewResults: reviewHistory,
            notificationRecap: buildReviewNotificationRecap(notificationResults),
            notificationSummary: buildReviewNotificationSummary(notificationResults),
            ...ultrafixHistoryMeta,
            [REVIEW_SETTLEMENT_ID]: settlement.id,
        },
    });
    if (!updated || !ownsReviewTaskSettlement(updated.state, settlement)) {
        const observed = updated?.state ?? await stateManager.getTaskState(taskId);
        return { result: reviewProcessorReceipt(observedReviewJobResult(observed, pullRequestNumber)) };
    }
    const result: JobResult = reviewProcessorReceipt({ status: allFailed ? 'failed' : 'complete', ...(allFailed && { reason }), pullRequestNumber, reviewsPosted, reviewsFailed });
    if (!updated.publication?.historyPersisted || !updated.publication.eventPublished) {
        const detail = 'Review state was saved, but history or notification publication was incomplete';
        return { result: { ...result, reason: result.reason ? `${result.reason}; ${detail}` : detail } };
    }
    // Only the writer that published this exact terminal transition may continue Ultrafix.
    return { result, settlement };
}
