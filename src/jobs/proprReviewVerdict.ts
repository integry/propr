/**
 * The verdict of a posted review for the `ProPR review` status, and its
 * publication after the review (see proprReviewStatus.ts).
 */
import type { Redis } from 'ioredis';
import { effectiveReviewScore, type EffectiveReviewScore } from './reviewCommentFormatter.js';
import { jobReachedGoal, positiveInteger } from './reviewGoalRule.js';
import type { ReviewScoreContext } from './reviewScorePersistence.js';
import {
    buildLoopInProgressStatus, core, INFORMATION_NOTE, LOOP_VERDICT_TTL_SECONDS, loopEndPublication, loopVerdictKey,
    parseStoredLoopVerdict, publishReviewStatus, publishReviewStatusWithId,
    type ReviewStatusDeps, type ReviewStatusPublishOutcome, type ReviewStatusVerdict, type StoredLoopVerdict,
} from './proprReviewStatus.js';

interface ScoredResult {
    analysisResult: { success: boolean; response: string };
    commentId?: number;
    commentUrl?: string;
    isPartial?: boolean;
    subReviewCoverage?: { covered: number };
}

const coverageNotes = (results: readonly ScoredResult[]) => results.some(r => r.subReviewCoverage?.covered)
    ? ['**Coverage:** sub_pr_reviews (passing reviews of merged issue heads).'] : [];

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * The review's verdict for the status, by the rules the score history and the
 * Ultrafix loop use (`jobReachedGoal`): the job's score is its lowest
 * reviewer's, a blocker from any reviewer fails it, and every reviewer must
 * have posted a complete scored review. A partial review (only part of the
 * diff, or a partial epic review) never succeeds. Null when no review scored.
 */
export function buildReviewStatusVerdict(
    results: readonly ScoredResult[],
    context: Pick<ReviewScoreContext, 'hasCurrentCheckFailure' | 'changedFilePaths' | 'epic'>,
    goal: number,
): ReviewStatusVerdict | null {
    const reviews: Array<EffectiveReviewScore | null> = results.map(result => result.analysisResult.success
        ? effectiveReviewScore(result.analysisResult.response, {
            hasCurrentCheckFailure: context.hasCurrentCheckFailure,
            changedFilePaths: context.changedFilePaths,
        })
        : null);
    const scored = results.flatMap((result, index) => reviews[index] ? [{ result, review: reviews[index]! }] : []);
    if (scored.length === 0) return null;
    // The job's verdict is its weakest review: lowest score, then most blockers.
    const weakest = [...scored].sort((left, right) =>
        left.review.score - right.review.score || right.review.blockerCount - left.review.blockerCount)[0];
    const score = weakest.review.score;
    const blockers = Math.max(...scored.map(entry => entry.review.blockerCount));
    const partial = results.some(result => result.isPartial) || context.epic?.partial === true;
    const incomplete = scored.length < results.length;
    const reached = !partial && jobReachedGoal(results, reviews, goal);
    const detailsUrl = weakest.result.commentUrl ?? results.find(result => result.commentUrl)?.commentUrl;

    const reasons: string[] = [];
    if (partial) {
        reasons.push(context.epic?.partial
            ? `The review was partial: only ${context.epic.mergedCount} of ${context.epic.totalCount} plan issues are merged, so it cannot pass.`
            : 'The review was partial: it covered only part of the change, so it cannot pass.');
    }
    if (incomplete) reasons.push('Not every reviewer posted a scored review.');
    if (blockers > 0) reasons.push(`${plural(blockers, 'merge blocker')} must be resolved.`);
    if (score < goal) reasons.push(`The score is below the goal of ${goal}.`);

    const title = reached
        ? `Score ${score}/10 reached the goal of ${goal}`
        : partial
            ? `Partial review: score ${score}/10, goal ${goal}, ${plural(blockers, 'blocker')}`
            : `Score ${score}/10, goal ${goal}, ${plural(blockers, 'blocker')}`;
    const summary = [
        `**Score:** ${score}/10`,
        `**Goal:** ${goal}`,
        `**Merge blockers:** ${blockers}`,
        ...(partial ? ['**Partial review:** yes'] : []),
        ...coverageNotes(results),
        '',
        ...(reached ? ['The review reached the goal.'] : reasons),
        ...(detailsUrl ? ['', `Review comment: ${detailsUrl}`] : []),
        '',
        INFORMATION_NOTE,
    ].join('\n');
    return { state: reached ? 'success' : 'failure', title, summary, ...(detailsUrl ? { detailsUrl } : {}) };
}

export interface ReviewOutcomeInput {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    results: readonly ScoredResult[];
    context: ReviewScoreContext;
    /** Keeps an Ultrafix loop's final verdict until the loop ends. */
    redis?: Pick<Redis, 'set' | 'get' | 'del'>;
}

/**
 * Publish the status for a posted review (see the module comment). In an
 * Ultrafix loop the reviewed head shows the loop as in progress and the final
 * verdict waits for {@link publishUltrafixLoopEndStatus}.
 */
export async function publishReviewOutcomeStatus(input: ReviewOutcomeInput, deps: ReviewStatusDeps = {}): Promise<ReviewStatusPublishOutcome | 'skipped'> {
    const { owner, repo, pullRequestNumber, results, context, redis } = input;
    const headSha = context.headSha;
    if (!headSha) return 'skipped';
    try {
        if (!await (deps.isEnabled ?? (await core()).loadReviewStatusCheckEnabled)()) return 'disabled';
        const loopGoal = context.ultrafix ? positiveInteger(context.ultrafix.ultrafixGoal) : null;
        const goal = loopGoal ?? await (deps.loadGoal ?? (await core()).loadUltrafixRatingGoal)();
        const verdict = buildReviewStatusVerdict(results, context, goal);
        if (!verdict) return 'skipped';
        const enabled = { ...deps, isEnabled: async () => true };
        if (context.ultrafix && redis) {
            const key = loopVerdictKey(owner, repo, pullRequestNumber);
            const previous = parseStoredLoopVerdict(await redis.get(key));
            const stored: StoredLoopVerdict = { ...verdict, headSha };
            await redis.set(key, JSON.stringify(stored), 'EX', LOOP_VERDICT_TTL_SECONDS);
            const cycle = positiveInteger(context.ultrafix.ultrafixCycle);
            const published = await publishReviewStatusWithId({ owner, repo, headSha, ...buildLoopInProgressStatus(verdict, cycle) }, enabled);
            if (published.checkRunId !== undefined) {
                // The loop's end completes this run; keep its id so any process can update it.
                await redis.set(key, JSON.stringify({ ...stored, checkRunId: published.checkRunId }), 'EX', LOOP_VERDICT_TTL_SECONDS);
            }
            if (previous && previous.headSha !== headSha) {
                // The loop moved to a new commit: the earlier reviewed commit keeps its own review's
                // result instead of staying in progress.
                await publishReviewStatus(loopEndPublication(owner, repo, previous, true), enabled);
            }
            return published.outcome;
        }
        return await publishReviewStatus({ owner, repo, headSha, ...verdict }, enabled);
    } catch (error) {
        deps.logger?.warn?.({ repository: `${owner}/${repo}`, pullRequestNumber, error: (error as Error).message }, 'Failed to publish the ProPR review status');
        return 'failed';
    }
}

