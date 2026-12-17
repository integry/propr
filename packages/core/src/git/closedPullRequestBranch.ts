import path from 'node:path';
import type { SimpleGit } from 'simple-git';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { repositoryStorageLifecycle } from '../storage/lifecycle.js';
import { isRegisteredRepositoryCache } from '../storage/registry.js';
import logger from '../utils/logger.js';
import { createHooklessGit } from './hooklessGit.js';
import { redactAuthenticatedGitUrl } from './repoBranching.js';
import { assertGitHubRepositoryUrl, resolveRepositoryClonePath } from './repositoryPaths.js';
import { withRepositoryPreparation } from './repositoryPreparation.js';
import { backUpSupersededTip, readLocalBranchTip } from './worktreeCreation.js';

export interface ClosedPullRequestBranch {
    owner: string;
    repoName: string;
    ref: string;
    sha: string;
    number: number;
    closedAt: string;
}

/** A successful exact-ref query distinguishes missing from a permissions or transport failure. */
async function isStillClosedAndRefGone(candidate: ClosedPullRequestBranch): Promise<boolean> {
    const octokit = await getAuthenticatedOctokit();
    const repo = { owner: candidate.owner, repo: candidate.repoName };
    const request = { signal: AbortSignal.timeout(10_000) };
    const { data: pr } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        ...repo, pull_number: candidate.number, request,
    });
    if (pr.state !== 'closed' || pr.closed_at !== candidate.closedAt || pr.head.sha !== candidate.sha
        || pr.head.ref !== candidate.ref || pr.head.repo?.full_name.toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase()) return false;
    const { data: refs, headers } = await octokit.request('GET /repos/{owner}/{repo}/git/matching-refs/{ref}', {
        ...repo, ref: `heads/${candidate.ref}`, request,
    });
    return !headers?.link && Array.isArray(refs)
        && refs.every(entry => typeof entry?.ref === 'string' && entry.ref !== `refs/heads/${candidate.ref}`);
}

async function isThisManagedClone(git: SimpleGit, clone: string, branch: ClosedPullRequestBranch): Promise<boolean> {
    if (!await isRegisteredRepositoryCache(clone, branch.owner, branch.repoName)) return false;
    if ((await git.raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() !== path.join(clone, '.git')) return false;
    const origin = (await git.raw(['config', '--local', '--no-includes', '--get-all', 'remote.origin.url'])).trim();
    assertGitHubRepositoryUrl(origin, branch.owner, branch.repoName);
    return true;
}

async function hasCheckedOutBranch(git: SimpleGit, ref: string): Promise<boolean> {
    return (await git.raw(['worktree', 'list', '--porcelain'])).split('\n').includes(`branch ${ref}`);
}

async function deleteRefIfRecoverable(git: SimpleGit, clone: string, branch: ClosedPullRequestBranch, stillClosedAndGone: typeof isStillClosedAndRefGone): Promise<void> {
    const branchRef = `refs/heads/${branch.ref}`;
    await git.raw(['check-ref-format', branchRef]);
    const local = await readLocalBranchTip(git, branch.ref);
    if (!local) return;
    const checkedOut = await hasCheckedOutBranch(git, branchRef);
    // Do not fetch through a clone's configured remote in a background deletion path.
    if (!(await git.raw(['rev-parse', '--verify', '--quiet', `${branch.sha}^{commit}`])).trim()) return;
    const localOnly = (await git.raw(['rev-list', '--count', local, '--not', branch.sha])).trim();
    if (localOnly !== '0') {
        const backupRef = await backUpSupersededTip(git, branch.ref, local);
        logger.warn({ branchName: branch.ref, backupRef }, 'Keeping closed PR branch with local-only commits');
        return;
    }
    if (checkedOut) return;
    // A branch recreated/reset to the same SHA after this close must survive a redelivery.
    const latest = (await git.raw(['reflog', 'show', '-1', '--date=unix', '--format=%gd', branchRef])).trim();
    const latestSeconds = Number(/@\{(\d+)\}$/.exec(latest)?.[1]);
    if (!Number.isFinite(latestSeconds) || latestSeconds >= Date.parse(branch.closedAt) / 1000) return;
    // update-ref also removes the branch's reflog; do not drop older local-only tips.
    const reflog = (await git.raw(['reflog', 'show', '-n', '129', '--format=%H', branchRef])).trim().split('\n').filter(Boolean);
    if (!reflog.length || reflog.length > 128 || reflog.some(sha => !/^[0-9a-f]{40}$/i.test(sha))) return;
    const tips = [...new Set(reflog)];
    if ((await git.raw(['rev-list', '--count', ...tips, '--not', branch.sha])).trim() !== '0') return;
    if (!await stillClosedAndGone(branch) || !await isThisManagedClone(git, clone, branch)
        || await hasCheckedOutBranch(git, branchRef)) return;
    const currentReflog = (await git.raw(['reflog', 'show', '-1', '--date=unix', '--format=%gd', branchRef])).trim();
    if (currentReflog !== latest) return;
    await git.raw(['update-ref', '--no-deref', '-d', branchRef, local]);
}

export async function cleanupClosedPullRequestBranch(
    branch: ClosedPullRequestBranch,
    { stillClosedAndGone = isStillClosedAndRefGone }: { stillClosedAndGone?: typeof isStillClosedAndRefGone } = {},
): Promise<void> {
    try {
        if (!/^[0-9a-f]{40}$/i.test(branch.sha) || !Number.isSafeInteger(branch.number) || branch.number < 1
            || !Number.isFinite(Date.parse(branch.closedAt))) return;
        const clone = resolveRepositoryClonePath(process.env.GIT_CLONES_BASE_PATH || '/tmp/git-processor/clones', branch.owner, branch.repoName);
        await repositoryStorageLifecycle.use(async () => {
            if (!await isRegisteredRepositoryCache(clone, branch.owner, branch.repoName)) return;
            const git = createHooklessGit(clone);
            if (!await isThisManagedClone(git, clone, branch)) return;
            await withRepositoryPreparation(git, async () => {
                if (!await isThisManagedClone(git, clone, branch)) return;
                await deleteRefIfRecoverable(git, clone, branch, stillClosedAndGone);
            });
        }, undefined, { recordUse: false });
    } catch (error) {
        logger.warn({ owner: branch.owner, repoName: branch.repoName, branchName: branch.ref, error: redactAuthenticatedGitUrl(String(error)) },
            'Could not prove safe local branch cleanup for a closed PR; retaining the branch');
    }
}
