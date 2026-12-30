import { reviewProcessorReceipt } from '@propr/shared';
import type { Logger } from 'pino';
import type { ExecuteReviewParams, ReviewResult } from './prCommentReviewJob.js';
import { dotReviewCanPublish, publishWhileDotReviewOwned, type DotReviewRun } from './dotReviewOwnership.js';
import { recordReviewMetrics } from './reviewResultMetrics.js';
import { buildReviewCompletionCommentBody } from './reviewCompletionComment.js';
import { settleReviewTask } from './reviewTaskOutcome.js';
import { persistReviewScores, type ReviewScoreContext } from './reviewScorePersistence.js';
import { publishReviewOutcomeStatus } from './proprReviewVerdict.js';
import { resolveUltrafixHistoryMeta } from './ultrafixJobHelpers.js';
import { buildWorkEvidenceMarker, filterRealComments } from '../shared/workEvidenceMarker.js';

async function updateReviewCompletionComment(
    state: ExecuteReviewParams['state'], reviewResults: ReviewResult[],
    options: { repoOwner: string; repoName: string; taskUrl: string; correlatedLogger: Logger; providerAttempts?: ReviewResult[] }
): Promise<void> {
    const { repoOwner, repoName, taskUrl, correlatedLogger } = options;
    if (!state.startingWorkComment) return;

    // Evidence keeps its provider-outcome meaning; only the visible count excludes error reviews.
    const attempts = options.providerAttempts ?? reviewResults;
    const providerFailures = attempts.filter(result => !result.analysisResult.success).length;

    try {
        const completedEvidence = buildWorkEvidenceMarker(
            attempts.length > 0 && providerFailures === attempts.length ? 'failed' : 'completed',
            filterRealComments(state.unprocessedComments).map(comment => comment.id),
        );

        await state.octokit!.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
            owner: repoOwner, repo: repoName, comment_id: state.startingWorkComment.data.id,
            body: buildReviewCompletionCommentBody(reviewResults, { authorsText: state.authorsText, taskUrl, evidence: completedEvidence }),
        });
    } catch (updateError) {
        correlatedLogger.warn({ error: (updateError as Error).message }, 'Failed to update starting review comment');
    }
}

export async function publishOwnedReviewReceipt(input: {
    params: ExecuteReviewParams; dotReviewRun?: DotReviewRun; taskUrl: string; reviewResults: ReviewResult[]; actualAttempts?: ReviewResult[]; scoreContext: ReviewScoreContext;
}): ReturnType<typeof settleReviewTask> {
    const { params: { job, state, stateManager, redisClient, context, taskId }, dotReviewRun, taskUrl, reviewResults, scoreContext } = input;
    const { repoOwner, repoName, pullRequestNumber, correlationId, correlatedLogger } = context;
    const unconfirmed = () => ({ result: reviewProcessorReceipt({ status: 'review_settlement_unconfirmed', reason: 'Could not confirm PR review ownership', pullRequestNumber }) });
    const acknowledged = await publishWhileDotReviewOwned(dotReviewRun, [
        () => recordReviewMetrics(input.actualAttempts ?? reviewResults, { pullRequestNumber, repoOwner, repoName, correlationId, taskId }),
        () => updateReviewCompletionComment(state, reviewResults, { repoOwner, repoName, taskUrl, correlatedLogger, providerAttempts: input.actualAttempts }),
    ]);
    if (!acknowledged) return unconfirmed();

    const ultrafixHistoryMeta = await resolveUltrafixHistoryMeta(job, { repoOwner, repoName, pullRequestNumber }, redisClient);
    const completeScoreContext = { ...scoreContext, ultrafix: ultrafixHistoryMeta };
    const scored = await publishWhileDotReviewOwned(dotReviewRun, [
        () => persistReviewScores(reviewResults, completeScoreContext, correlatedLogger),
        () => publishReviewOutcomeStatus({ owner: repoOwner, repo: repoName, pullRequestNumber, results: reviewResults, context: completeScoreContext, redis: redisClient }, { logger: correlatedLogger }),
    ]);
    if (!scored) return unconfirmed();

    const { result, settlement } = await settleReviewTask({ taskId, stateManager, pullRequestNumber, reviewResults, ultrafixHistoryMeta, reviewedHead: scoreContext.headSha,
        canSettle: () => dotReviewCanPublish(dotReviewRun),
    });
    return settlement && await dotReviewCanPublish(dotReviewRun) ? { result, settlement } : { result };
}
