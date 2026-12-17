import { TaskStates, type WorkerStateManager } from '@propr/core';
import type { JobResult, ReviewResult } from './prCommentReviewJob.js';
import { isPostedReview } from './reviewCompletionComment.js';
import { sanitizedReviewFailureDetail } from './reviewCommentFormatter.js';
import { buildReviewNotificationRecap, buildReviewNotificationSummary } from './notificationRecap.js';

/** Task state and notifications describe published work; provider evidence uses the original results. */
export async function settleReviewTask(params: {
    taskId: string;
    stateManager: Pick<WorkerStateManager, 'updateTaskState'>;
    pullRequestNumber: number;
    reviewResults: readonly ReviewResult[];
    ultrafixHistoryMeta?: Record<string, unknown>;
}): Promise<{ result: JobResult; terminalState: typeof TaskStates.COMPLETED | typeof TaskStates.FAILED }> {
    const { taskId, stateManager, pullRequestNumber, reviewResults, ultrafixHistoryMeta } = params;
    const failures: string[] = [];
    const reviewHistory = reviewResults.map(result => {
        const { assignment: { agentAlias, model, label }, commentId, commentUrl } = result;
        const success = isPostedReview(result);
        const error = success ? undefined : sanitizedReviewFailureDetail(result.error)
            ?? sanitizedReviewFailureDetail(result.analysisResult.error)
            ?? (result.analysisResult.success ? 'The review output could not be published.' : 'The provider call failed without an error message.');
        if (error) failures.push(`${agentAlias}:${model} failed: ${error}`);
        return { model, label, success, commentId, commentUrl, error };
    });
    const reviewsFailed = failures.length;
    const reviewsPosted = reviewResults.length - reviewsFailed;
    const allFailed = reviewsPosted === 0 && reviewsFailed > 0;
    const terminalState = allFailed ? TaskStates.FAILED : TaskStates.COMPLETED;
    const reason = reviewsFailed > 0
        ? `${reviewsPosted} of ${reviewResults.length} reviews posted; ${failures.join('; ')}`
        : reviewsPosted === 0 ? 'No review results were recorded' : 'Review processing completed successfully';
    const notificationResults = reviewResults.map((result, index) => ({
        ...result, analysisResult: { ...result.analysisResult, success: reviewHistory[index].success },
    }));
    const updated = await stateManager.updateTaskState(taskId, terminalState, {
        reason,
        ...(allFailed && { error: { message: reason } }),
        historyMetadata: {
            commandMode: 'review',
            reviewResults: reviewHistory,
            notificationRecap: buildReviewNotificationRecap(notificationResults),
            notificationSummary: buildReviewNotificationSummary(notificationResults),
            ...ultrafixHistoryMeta,
        },
    });
    const result = updated?.state === TaskStates.CANCELLED
        ? { status: 'cancelled', reason: updated.terminalReason }
        : { status: allFailed ? 'failed' : 'complete', ...(allFailed && { reason }), pullRequestNumber, reviewsPosted, reviewsFailed };
    return { result, terminalState };
}
