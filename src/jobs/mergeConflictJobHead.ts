import type { Logger } from 'pino';
import { getAuthenticatedOctokit, retryConfigs, withRetry } from '@propr/core';
import type { MergeConflictJobData } from '@propr/core';
import { verifiedTargetBaseSha, type PullRequestVerificationBase } from './mergeConflictHelpers.js';
import { resolvePullRequestGitTarget, type PullRequestGitTarget } from './prGitOperations.js';
import type { Contribution } from './prContinuation.js';

export type LivePullRequest = Contribution & {
    head: Contribution['head'] & { sha: string };
    base: PullRequestVerificationBase;
    state?: string;
    labels?: unknown;
};

/**
 * Resolves the repository that actually owns the PR head. Merge work must run in, and
 * push to, that repository: a fork's branch is not the base repository's same-named
 * branch. The live head SHA is returned so the prepared worktree can be verified
 * against the branch GitHub reports for this PR.
 */
export async function resolveMergeJobHead(options: {
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    headBranch: string;
    headSha: string;
    correlationId: string;
    correlatedLogger: Logger;
}): Promise<{ target: PullRequestGitTarget; headSha: string; prData: LivePullRequest }> {
    const { octokit, pullRequestNumber, repoOwner, repoName, headBranch, headSha, correlationId, correlatedLogger } = options;
    const prResponse = await withRetry(
        () => octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner: repoOwner, repo: repoName, pull_number: pullRequestNumber,
        }),
        { ...retryConfigs.githubApi, correlationId },
        'get_pull_request_for_merge',
    ) as { data: LivePullRequest };
    const prData = prResponse.data;
    const target = resolvePullRequestGitTarget(prData.head, { repoOwner, repoName });
    if (target.branchName !== headBranch || prData.head.sha !== headSha) {
        // The queued snapshot may be stale; the live head decides what gets merged.
        correlatedLogger.info({
            pullRequestNumber, queuedHeadBranch: headBranch, queuedHeadSha: headSha,
            headBranch: target.branchName, headSha: prData.head.sha,
        }, 'Merge job head moved since the job was queued; using the live pull request head');
    }
    if (target.isFork) {
        correlatedLogger.info({
            pullRequestNumber, headRepository: `${target.repoOwner}/${target.repoName}`, headBranch: target.branchName,
        }, 'Merge job head lives in a fork; operating on the fork repository');
    }
    return { target, headSha: prData.head.sha, prData };
}

/** Never take over a retargeted, relabeled, or updated PR on a queued Dot command. */
async function verifyManualDotMergeJob(
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
    data: MergeConflictJobData,
    correlatedLogger: Logger,
    observedHead?: Awaited<ReturnType<typeof resolveMergeJobHead>>,
) {
    const { pullRequestNumber, repoOwner, repoName, headBranch, headSha, baseBranch, baseSha, correlationId, manualDotRoute } = data;
    if (!manualDotRoute || data.triggerSource !== 'comment') throw new Error('Only a manual /merge may select a Dot route on the pull request.');
    const { target, prData } = observedHead ?? await resolveMergeJobHead({
        octokit, pullRequestNumber, repoOwner, repoName, headBranch, headSha, correlationId, correlatedLogger,
    });
    if (prData.state !== 'open' || target.isFork || target.branchName !== headBranch || prData.head.sha !== headSha
        || verifiedTargetBaseSha(prData.base, baseBranch, `${repoOwner}/${repoName}`) !== baseSha) {
        throw new Error('Dot /merge requires the original open, same-repository pull request at the requested head and base; verify the branch and request /merge again.');
    }
    const { normalizeLabelNames, revalidateManualDotMergeRoute } = await import('@propr/core');
    return revalidateManualDotMergeRoute(normalizeLabelNames(prData.labels), manualDotRoute);
}

/** A manual Dot request is pinned before admission and rechecked before using or pushing its checkout. */
export async function prepareManualDotMergeJob(data: MergeConflictJobData, correlatedLogger: Logger) {
    if (!data.manualDotRoute) return undefined;
    const octokit = await withRetry(() => getAuthenticatedOctokit(), { ...retryConfigs.githubApi, correlationId: data.correlationId }, 'get_authenticated_octokit');
    const verify = async (head?: Awaited<ReturnType<typeof resolveMergeJobHead>>) => verifyManualDotMergeJob(octokit, data, correlatedLogger, head);
    return { octokit, selection: await verify(), verify };
}

/** A pre-upgrade delivery or a newly relabeled PR does not have a trusted admission pin. */
export async function refuseUnpinnedManualDotMerge(labels: unknown) {
    const { normalizeLabelNames, resolveManualDotMergeRoute } = await import('@propr/core');
    if (await resolveManualDotMergeRoute(normalizeLabelNames(labels))) {
        throw new Error('This /merge was not queued with the selected Dot account; request /merge again.');
    }
}
