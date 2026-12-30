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
    recordEpicPRFinalizationWithRecovery,
    recordPendingEpicMergeHandoff,
    resolveEpicPullRequestPlan,
    retryConfigs,
    safeAddLabel,
    settleEpicMergeHandoff,
    withRetry,
    type EpicMergeLanding,
} from '@propr/core';
import { reviewedHeadStillCurrent } from './ultrafixReviewedHead.js';
import { AUTO_MERGE_LABEL, armAutoMergeAfterUltrafix, type AutoMergeHandoff, type UltrafixPullRequest } from './ultrafixLoopGithub.js';

/** Finalization of a `merge` epic PR whose merge was handed to auto-merge and has not happened yet. */
export const EPIC_MERGE_PENDING = 'merge_pending' as const;

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;

function refusalDetail(reason: string): string {
    return `The auto-merge gate did not merge the epic pull request (${reason}); see its comment on the pull request.`;
}

/** Whether GitHub reports the PR merged now; null when it could not be read. */
async function readMerged(octokit: Octokit, pr: { owner: string; repo: string; pullRequestNumber: number }, log: Logger): Promise<EpicMergeLanding | false | null> {
    const { owner, repo, pullRequestNumber: pullNumber } = pr;
    try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pullNumber });
        const pull = data as { merged?: boolean; merge_commit_sha?: unknown; merged_at?: unknown; base?: { ref?: unknown } };
        if (pull.merged !== true) return false;
        return {
            baseBranch: typeof pull.base?.ref === 'string' ? pull.base.ref : null,
            mergeSha: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : null,
            mergedAt: typeof pull.merged_at === 'string' ? pull.merged_at : null,
        };
    } catch (err) {
        log.warn({ error: (err as Error).message, pullRequestNumber: pullNumber }, 'Could not read the epic PR merge state after the auto-merge handoff');
        return null;
    }
}

/**
 * Finalizes a completed epic once the Ultrafix loop on its epic PR ended, by the plan's
 * `epicOnComplete` policy. Under `merge`, a loop that reached its goal adds the `auto-merge`
 * label to the epic PR and runs the usual auto-merge evaluation, so every existing gate (checks
 * on the current head, the epic being complete, the Ultrafix result, the repository's auto-merge
 * policy) still decides the merge, and ProPR's direct merge is the fallback. `merged` is recorded
 * only once GitHub reports the PR merged; a gate refusal records `needs_attention`, and a merge
 * still pending stays held until the PR merges or closes (`settleEpicMergeHandoff`). Under
 * `review`, or for any other loop end, nothing is merged and a notification is sent. One
 * `epic_queue` / `finalized` event is recorded per loop end; a write that fails is kept as a retry
 * obligation the daemon's finalization retry sweep records.
 *
 * Returns the result (`merge_pending` while the handoff waits), or null when the PR is not an
 * epic PR whose plan has policy `review` or `merge`. Never throws.
 */
export async function finalizeEpicPullRequest(
    pr: UltrafixPullRequest & { outcome: UltrafixOutcome; score: number | null; goal: number | null; workEpoch: number },
    correlatedLogger: Logger,
): Promise<EpicFinalizationResult | typeof EPIC_MERGE_PENDING | null> {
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
        if (pr.expectedHeadSha && data.head?.sha !== pr.expectedHeadSha) return null;
        const headBranch = (data as { head?: { ref?: string } }).head?.ref;
        if (!headBranch || !isEpicBranch(headBranch)) return null;
        const plan = await resolveEpicPullRequestPlan(repository, { number: pullRequestNumber, headBranch });
        if (!plan) return null;
        const result = epicFinalizationResult(epicPlanOnComplete(plan), outcome);
        if (!result) return null;
        if (!await reviewedHeadStillCurrent({ ...pr, reviewedHead: pr.expectedHeadSha, correlatedLogger }, octokit)) return null;

        if (result === 'merged') {
            return await handOffEpicMerge({ pr, octokit, repository, plan, log: correlatedLogger });
        }
        await recordEpicPRFinalizationWithRecovery({
            repository, prNumber: pullRequestNumber, plan, result, outcome,
            score: pr.score, goal: pr.goal, workEpoch: pr.workEpoch,
        }, { log: correlatedLogger });
        return result;
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message, pullRequestNumber, outcome }, 'Failed to finalize the epic pull request after Ultrafix');
        return null;
    }
}

/**
 * Hands a `merge` epic PR whose loop reached its goal to auto-merge, and records the finalization
 * only once its result is known.
 */
async function handOffEpicMerge(input: {
    pr: Parameters<typeof finalizeEpicPullRequest>[0]; octokit: Octokit; repository: string;
    plan: NonNullable<Awaited<ReturnType<typeof resolveEpicPullRequestPlan>>>; log: Logger;
}): Promise<EpicFinalizationResult | typeof EPIC_MERGE_PENDING> {
    const { pr, octokit, repository, plan, log } = input;
    const { owner, repo, pullRequestNumber, outcome } = pr;
    const target = { repository, prNumber: pullRequestNumber };
    const finalization = { ...target, plan, outcome, score: pr.score, goal: pr.goal, workEpoch: pr.workEpoch };
    const needsAttention = async (detail: string): Promise<'needs_attention'> => {
        await recordEpicPRFinalizationWithRecovery({ ...finalization, result: 'needs_attention', detail }, { log });
        return 'needs_attention';
    };
    // Held before the handoff, so a merge GitHub reports while it runs still finds it.
    try {
        await recordPendingEpicMergeHandoff(finalization);
    } catch (err) {
        log.warn({ error: (err as Error).message, pullRequestNumber }, 'Could not hold the epic merge handoff; not handing the epic PR to auto-merge');
        return needsAttention(`ProPR could not track the merge, so it did not request it; add the \`${AUTO_MERGE_LABEL}\` label to merge the epic pull request.`);
    }
    if (!await reviewedHeadStillCurrent({ ...pr, reviewedHead: pr.expectedHeadSha, correlatedLogger: log }, octokit)) {
        const detail = 'The epic head moved after the review; a fresh review is required.';
        return (await settleEpicMergeHandoff(target, { merged: false, detail }, { log }))?.result ?? needsAttention(detail);
    }
    const labeled = await safeAddLabel({ octokit, owner, repo, issueNumber: pullRequestNumber, logger: log }, AUTO_MERGE_LABEL);
    if (!labeled) {
        const detail = `ProPR could not add the \`${AUTO_MERGE_LABEL}\` label; add it to merge the epic pull request.`;
        return (await settleEpicMergeHandoff(target, { merged: false, detail }, { log }))?.result ?? needsAttention(detail);
    }
    log.info({ pullRequestNumber, draftId: plan.draftId }, 'Epic PR reached its Ultrafix goal; handed to auto-merge');
    // The label stays: a failed evaluation now is retried by the next check event on the PR.
    const handoff: AutoMergeHandoff = await armAutoMergeAfterUltrafix(pr, undefined, log).catch((err: Error) => {
        log.warn({ error: err.message, pullRequestNumber }, 'Failed to evaluate auto-merge for the epic PR after ultrafix success');
        return { kind: 'not_armed' as const, error: err.message };
    });
    if (handoff.kind === 'refused') {
        const detail = refusalDetail(handoff.reason);
        return (await settleEpicMergeHandoff(target, { merged: false, detail }, { log }))?.result ?? needsAttention(detail);
    }
    const merged = await readMerged(octokit, pr, log);
    if (merged) {
        if (await settleEpicMergeHandoff(target, { merged: true, landing: merged }, { log })) return 'merged';
        // Already settled by the merge webhook, or the hold could not be read: recording again is deduplicated.
        await recordEpicPRFinalizationWithRecovery({ ...finalization, result: 'merged' }, { log });
        return 'merged';
    }
    log.info({ pullRequestNumber, handoff: handoff.kind }, 'Epic PR merge is pending; finalization waits for the merge');
    return EPIC_MERGE_PENDING;
}
