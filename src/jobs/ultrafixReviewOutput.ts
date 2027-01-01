import { getAuthenticatedOctokit, withRetry, retryConfigs } from '@propr/core';
import type { UltrafixContinuationParams } from './ultrafixLoopContinuation.js';
import { reviewedHeadStillCurrent } from './ultrafixReviewedHead.js';
import { fetchAllComments } from './prCommentJobUtils.js';
import { getPendingReviewState, type ReviewOutputStatus } from './reviewCommentGatherer.js';
import type { ReviewFindingCategory } from './reviewFindingCategory.js';
import { recordReviewFindings } from './ultrafixOrchestrationService.js';
import { countValidationCandidates, type UltrafixValidationCandidates } from './ultrafixValidationStep.js';
import type { UltrafixStallFields } from './ultrafixStall.js';
import { disputedFindings as findDisputedFindings, priorDeclineReader, mustImplementFindings, type UltrafixDisputedFinding } from './ultrafixFindingDisputes.js';

export interface CollectedReviewOutput {
    latestScore: number | null;
    reviewStatus: ReviewOutputStatus;
    isPartial: boolean;
    unresolvedReviewComments?: number[];
    /** Category of every remaining blocker in the current result set. */
    findingCategories: ReviewFindingCategory[];
    /** Findings of this review raised a third time after a decline. */
    disputedFindings?: UltrafixDisputedFinding[];
    /** Score history and stall count after this review was recorded. */
    stall?: UltrafixStallFields;
    /** The review's selected findings a validation before the fix could check. */
    validationCandidates?: UltrafixValidationCandidates;
}

function invalidReview(): CollectedReviewOutput {
    return { latestScore: null, reviewStatus: 'invalid', isPartial: false, findingCategories: [] };
}

async function recordCurrentFindings(input: {
    params: UltrafixContinuationParams;
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    allComments: Awaited<ReturnType<typeof fetchAllComments>>;
    pendingState: Awaited<ReturnType<typeof getPendingReviewState>>;
}) {
    const { params, octokit, allComments, pendingState } = input;
    const { owner, repo, pullRequestNumber, redisClient } = params;
    let disputedFindings: UltrafixDisputedFinding[] = [];
    let stall: UltrafixStallFields | undefined;
    let validationCandidates: UltrafixValidationCandidates | undefined;
    const findingCategories = pendingState.reviewStatus === 'valid_with_blockers'
        ? pendingState.unprocessedComments.flatMap(comment => comment.actionableFindings.map(finding => finding.category))
        : [];
    if (pendingState.reviewStatus !== 'invalid') {
        const priorDecline = await priorDeclineReader(params, allComments, pendingState.unprocessedComments);
        const findings = pendingState.unprocessedComments.flatMap(comment =>
            comment.actionableFindings.map(finding => ({
                id: finding.id,
                sourceCommentId: comment.id,
                title: finding.title,
                ...(finding.reraises && { reraises: finding.reraises }),
                // A current review comment's author is the authenticated ProPR identity whose declines count.
                ...(finding.reraises && { priorDecline: priorDecline(comment.author, finding.reraises) }),
                position: [finding.title, finding.violatedRequirement].filter(Boolean).join(': '),
            })),
        );
        if (!await reviewedHeadStillCurrent(params, octokit)) return null;
        const recorded = await recordReviewFindings(redisClient, {
            owner,
            repo,
            pr: pullRequestNumber,
            workEpoch: params.ultrafixMeta?.workEpoch ?? 0,
            score: pendingState.latestScore,
            findings,
            review: { blockers: findingCategories.length, isPartial: pendingState.isPartial },
            canRecord: () => reviewedHeadStillCurrent(params, octokit),
        });
        if (recorded) {
            stall = { scoreHistory: recorded.scoreHistory, stalledReviews: recorded.stalledReviews, stallBestScore: recorded.stallBestScore };
        }
        if (pendingState.reviewStatus === 'valid_with_blockers') {
            disputedFindings = findDisputedFindings(recorded?.findingLifecycle, findings);
            validationCandidates = countValidationCandidates(pendingState.unprocessedComments, mustImplementFindings(recorded?.findingLifecycle));
        }
    }
    return { findingCategories, stall, disputedFindings, validationCandidates };
}

export async function collectReviewOutput(
    params: UltrafixContinuationParams,
    goal: number,
): Promise<CollectedReviewOutput> {
    if (params.completedAction !== 'review') {
        return { latestScore: null, reviewStatus: 'invalid', isPartial: false, findingCategories: [] };
    }
    const { owner, repo, pullRequestNumber, redisClient, correlatedLogger, correlationId } = params;
    try {
        const octokit = await withRetry(
            () => getAuthenticatedOctokit(),
            { ...retryConfigs.githubApi, correlationId },
            'get_authenticated_octokit_ultrafix_score',
        );
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        const allComments = await fetchAllComments(octokit, owner, repo, pullRequestNumber);
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        const pendingState = await getPendingReviewState(allComments, {
            repoOwner: owner, repoName: repo, pullRequestNumber, redisClient, correlatedLogger,
            currentReviewCommentIds: params.currentReviewCommentIds ?? [],
            currentReviewResultCount: params.currentReviewResultCount ?? 0,
            currentReviewPanelComplete: params.currentReviewPanelComplete,
        });
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        // Keep the worker's assigned-roster proof authoritative even if a
        // comment parser reports a clean score. Known blockers still take precedence.
        if (pendingState.reviewStatus === 'valid_clean' && params.currentReviewPanelComplete === false) return invalidReview();
        const recorded = await recordCurrentFindings({ params, octokit, allComments, pendingState });
        if (!recorded) return invalidReview();
        const { findingCategories, stall, disputedFindings, validationCandidates } = recorded;
        if (!await reviewedHeadStillCurrent(params, octokit)) return invalidReview();
        correlatedLogger.info(
            {
                pullRequestNumber,
                latestScore: pendingState.latestScore,
                reviewStatus: pendingState.reviewStatus,
                isPartial: pendingState.isPartial,
                findingCategories,
                stalledReviews: stall?.stalledReviews,
                goal,
            },
            'Ultrafix loop: parsed latest review output',
        );
        return {
            latestScore: pendingState.latestScore,
            reviewStatus: pendingState.reviewStatus,
            isPartial: pendingState.isPartial,
            findingCategories,
            unresolvedReviewComments: pendingState.unprocessedComments.filter(comment => comment.actionableFindings.length > 0).map(comment => comment.id),
            ...(disputedFindings.length > 0 && { disputedFindings }),
            ...(stall && { stall }),
            ...(validationCandidates && { validationCandidates }),
        };
    } catch (err) {
        correlatedLogger.warn(
            { error: (err as Error).message, pullRequestNumber },
            'Ultrafix loop: failed to parse review output, scheduling a review retry',
        );
        return { latestScore: null, reviewStatus: 'invalid', isPartial: false, findingCategories: [] };
    }
}
