/**
 * Finalizing a completed epic once the Ultrafix loop on its epic pull request ends, by the
 * plan's `epicOnComplete` policy (`packages/core/src/services/taskPlanning/epicPRFinalization.ts`).
 */
import type { Logger } from 'pino';
import type { EpicFinalizationResult, UltrafixOutcome } from '@propr/shared';
import {
    epicFinalizationResult,
    epicPlanOnComplete,
    getAuthenticatedOctokit,
    isEpicBranch,
    recordEpicPRFinalization,
    resolveEpicPullRequestPlan,
    retryConfigs,
    safeAddLabel,
    withRetry,
} from '@propr/core';
import { AUTO_MERGE_LABEL, armAutoMergeAfterUltrafix, type UltrafixPullRequest } from './ultrafixLoopGithub.js';

/**
 * Finalizes a completed epic once the Ultrafix loop on its epic PR ended, by the plan's
 * `epicOnComplete` policy. Under `merge`, a loop that reached its goal adds the `auto-merge`
 * label to the epic PR and runs the usual auto-merge evaluation, so every existing gate (checks
 * on the current head, the epic being complete, the Ultrafix result, the repository's auto-merge
 * policy) still decides the merge, and ProPR's direct merge is the fallback. Under `review`, or
 * for any other loop end, nothing is merged and a notification is sent. One `epic_queue` /
 * `finalized` event is recorded per loop end.
 *
 * Returns the result, or null when the PR is not an epic PR whose plan has policy `review` or
 * `merge`. Never throws.
 */
export async function finalizeEpicPullRequest(
    pr: UltrafixPullRequest & { outcome: UltrafixOutcome; score: number | null; goal: number | null; workEpoch: number },
    correlatedLogger: Logger,
): Promise<EpicFinalizationResult | null> {
    const { owner, repo, pullRequestNumber, outcome } = pr;
    const repository = `${owner}/${repo}`;
    try {
        const octokit = await withRetry(
            () => getAuthenticatedOctokit(),
            { ...retryConfigs.githubApi },
            'get_authenticated_octokit_epic_finalization',
        );
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner, repo, pull_number: pullRequestNumber,
        });
        const headBranch = (data as { head?: { ref?: string } }).head?.ref;
        if (!headBranch || !isEpicBranch(headBranch)) return null;
        const plan = await resolveEpicPullRequestPlan(repository, { number: pullRequestNumber, headBranch });
        if (!plan) return null;
        let result = epicFinalizationResult(epicPlanOnComplete(plan), outcome);
        if (!result) return null;

        let detail: string | undefined;
        if (result === 'merged') {
            const labeled = await safeAddLabel(
                { octokit, owner, repo, issueNumber: pullRequestNumber, logger: correlatedLogger },
                AUTO_MERGE_LABEL,
            );
            if (labeled) {
                correlatedLogger.info({ pullRequestNumber, draftId: plan.draftId }, 'Epic PR reached its Ultrafix goal; handed to auto-merge');
                // The label stays: a failed evaluation now is retried by the next check event on the PR.
                await armAutoMergeAfterUltrafix(pr, undefined, correlatedLogger).catch((err: Error) => correlatedLogger.warn(
                    { error: err.message, pullRequestNumber }, 'Failed to evaluate auto-merge for the epic PR after ultrafix success'));
            } else {
                result = 'needs_attention';
                detail = `ProPR could not add the \`${AUTO_MERGE_LABEL}\` label; add it to merge the epic pull request.`;
            }
        }
        await recordEpicPRFinalization({
            repository, prNumber: pullRequestNumber, plan, result, outcome,
            score: pr.score, goal: pr.goal, workEpoch: pr.workEpoch, ...(detail ? { detail } : {}),
        }, { log: correlatedLogger });
        return result;
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message, pullRequestNumber, outcome }, 'Failed to finalize the epic pull request after Ultrafix');
        return null;
    }
}
