import { GitHubRateLimitError, type IssuePublicationCheckpoint, type JobResult } from '@propr/core';
import { isDefinitiveCreateRejection, isTransientCreateTransport, IssuePublicationCreateUncertain } from './issuePublicationCreateError.js';

type GitHub = { request: <T = unknown>(route: string, args: Record<string, unknown>) => Promise<T> };
type Pull = {
    number: number; html_url: string; title: string; state: string; body: string | null;
    head: { ref: string; sha: string; repo: { full_name: string } | null };
    base: { ref: string; repo: { full_name: string } | null };
    labels?: Array<{ name?: string | null } | string>;
};

export class IssuePublicationWithdrawal extends Error {
    constructor(readonly result: JobResult) {
        super('Implementation publication was withdrawn');
    }
}

export class BoundPublicationScopeMismatch extends Error {
    constructor() { super('Pending publication returned a pull request outside its bound scope'); }
}

function matchesPublicationScope(saved: IssuePublicationCheckpoint, pull: Pull): boolean {
    const repository = saved.repository.toLowerCase();
    return Number.isSafeInteger(pull.number) && pull.number > 0
        && pull.head?.ref === saved.branch && pull.head.repo?.full_name.toLowerCase() === repository
        && pull.base?.ref === saved.baseBranch && pull.base.repo?.full_name.toLowerCase() === repository;
}

function requireOpenPublicationPullRequest(pull: Pull): Pull {
    if (pull.state !== 'open') throw new IssuePublicationWithdrawal({ status: 'cancelled', reason: 'cancelled_pr_closed' });
    return pull;
}

export function selectPublicationPullRequest(saved: IssuePublicationCheckpoint, pull: Pull): Pull {
    if (!matchesPublicationScope(saved, pull) || pull.head.sha !== saved.commit.commitHash || !pull.body?.includes(saved.request.marker)) {
        throw new Error('Pending publication no longer matches the original pull request and commit');
    }
    return requireOpenPublicationPullRequest(pull);
}

export async function lookupPendingPullRequest(
    octokit: GitHub, saved: IssuePublicationCheckpoint, target: { owner: string; repo: string },
): Promise<Pull | null> {
    const { data, headers } = await octokit.request<{ data: Pull[]; headers?: { link?: string } }>('GET /repos/{owner}/{repo}/pulls', {
        ...target, state: 'all', head: `${target.owner}:${saved.branch}`, per_page: 100,
    });
    if (headers?.link?.includes('rel="next"')) throw new Error('Pending publication has ambiguous pull request history');
    const byMarker = data.filter(pr => pr.body?.includes(saved.request.marker));
    if (byMarker.length > 1) throw new Error('Pending publication matches multiple pull requests');
    if (byMarker.length === 1) return selectPublicationPullRequest(saved, byMarker[0]);
    if (data.some(pr => pr.state === 'open' && pr.head?.ref === saved.branch)) {
        throw new Error('Pending publication would duplicate an existing pull request');
    }
    return null;
}

/** An interrupted POST may already have landed. Reconcile only; do not resend here. */
export async function reconcileUnboundCreateFailure(
    octokit: GitHub, saved: IssuePublicationCheckpoint, target: { owner: string; repo: string },
    { error, recoverTransient }: { error: unknown; recoverTransient: boolean },
): Promise<Pull> {
    const uncertain = recoverTransient && isTransientCreateTransport(error);
    try {
        const found = await lookupPendingPullRequest(octokit, saved, target);
        if (found) return found;
    } catch (readError) {
        if (readError instanceof GitHubRateLimitError || isTransientCreateTransport(readError)) {
            if (uncertain) throw new IssuePublicationCreateUncertain(readError instanceof GitHubRateLimitError ? readError.retryAt : undefined);
            // A transient read cannot turn a definitive HTTP validation/auth rejection into a retryable create.
            if (recoverTransient && isDefinitiveCreateRejection(error)) throw error;
        }
        throw readError;
    }
    if (uncertain) throw new IssuePublicationCreateUncertain();
    throw error;
}

/** Reconcile first: a create response may have been lost. The private checkpoint
 * must match a ProPR publication marker and the exact same repo, base, head and
 * commit. Never adopt or retarget another writer's PR. */
export async function replayPendingPullRequest(
    octokit: GitHub, saved: IssuePublicationCheckpoint, options: {
        owner: string; repo: string; beforeWrite: () => Promise<void>; prepareBase: () => Promise<void>;
        retryCreate?: { reserve: () => Promise<void>; assertActive: () => Promise<void>; onCooldown: () => void };
    },
): Promise<Pull> {
    const { owner, repo, beforeWrite, prepareBase } = options;
    const target = { owner, repo };
    if (saved.pullRequestNumber) {
        const { data } = await octokit.request<{ data: Pull }>('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            ...target, pull_number: saved.pullRequestNumber,
        });
        // The worker already verified the creation receipt. A follow-up commit
        // or a PR-body edit does not invalidate its bound identity.
        if (data.number !== saved.pullRequestNumber || !matchesPublicationScope(saved, data)) {
            throw new BoundPublicationScopeMismatch();
        }
        return requireOpenPublicationPullRequest(data);
    }
    const existing = await lookupPendingPullRequest(octokit, saved, target);
    if (existing) return existing;
    if (saved.unboundCreateRecovery === 'lookup_only') {
        throw new Error('GitHub did not confirm the pull request after the bounded publication retry');
    }
    const ensureExactBranch = async () => {
        const branch = await octokit.request<{ data: { object: { sha: string } } }>('GET /repos/{owner}/{repo}/git/ref/{ref}', {
            ...target, ref: `heads/${saved.branch}`,
        });
        if (branch.data.object.sha !== saved.commit.commitHash) {
            throw new Error('Pending publication branch no longer points at the completed implementation commit');
        }
    };
    await ensureExactBranch();
    await beforeWrite();
    await prepareBase();
    await beforeWrite();
    const mustReserve = saved.unboundCreateRecovery === 'initial_unbound' || saved.unboundCreateRecovery === 'retry_once';
    const retry = mustReserve ? options.retryCreate : undefined;
    if (mustReserve && !retry) throw new Error('Missing publication retry reservation');
    await retry?.reserve();
    let createAttempted = false;
    try {
        if (retry) await beforeWrite();
        await ensureExactBranch();
        // The last GitHub read can outlive a user Stop. Read local task state again before mutating.
        await retry?.assertActive();
        createAttempted = true;
        const { data } = await octokit.request<{ data: Pull }>('POST /repos/{owner}/{repo}/pulls', {
            ...target, title: saved.request.title, body: saved.request.body,
            head: saved.branch, base: saved.baseBranch, draft: false,
        });
        return selectPublicationPullRequest(saved, data);
    } catch (error) {
        if (error instanceof GitHubRateLimitError) {
            // A typed cooldown is a definitive refusal, unlike a rate-limited read after an ambiguous create.
            retry?.onCooldown();
            throw error;
        }
        if (!createAttempted || error instanceof IssuePublicationWithdrawal) throw error;
        return reconcileUnboundCreateFailure(octokit, saved, target, { error, recoverTransient: !!retry });
    }
}
