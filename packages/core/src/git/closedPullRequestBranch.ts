import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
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
    const headers = { 'cache-control': 'no-cache' };
    const { data: pr } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        ...repo, pull_number: candidate.number, request, headers,
    });
    if (pr.state !== 'closed' || pr.closed_at !== candidate.closedAt || pr.head.sha !== candidate.sha
        || pr.head.ref !== candidate.ref || pr.head.repo?.full_name.toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase()) return false;
    const { data: refs, headers: responseHeaders } = await octokit.request('GET /repos/{owner}/{repo}/git/matching-refs/{ref}', {
        ...repo, ref: `heads/${candidate.ref}`, request, headers,
    });
    return !responseHeaders?.link && Array.isArray(refs)
        && refs.every(entry => typeof entry?.ref === 'string' && entry.ref !== `refs/heads/${candidate.ref}`);
}

async function isThisManagedClone(git: SimpleGit, clone: string, branch: ClosedPullRequestBranch): Promise<boolean> {
    if (!await isRegisteredRepositoryCache(clone, branch.owner, branch.repoName)) return false;
    if ((await git.raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() !== path.join(clone, '.git')) return false;
    // A graft or incomplete ancestry can invalidate the recoverability proof.
    for (const name of ['info/grafts', 'shallow']) {
        if (await lstat(path.join(clone, '.git', name)).then(() => true, error => {
            if (error.code === 'ENOENT') return false;
            throw error;
        })) return false;
    }
    const origin = (await git.raw(['config', '--local', '--no-includes', '--get-all', 'remote.origin.url'])).trim();
    assertGitHubRepositoryUrl(origin, branch.owner, branch.repoName);
    return true;
}

async function hasCheckedOutBranch(git: SimpleGit, ref: string): Promise<boolean> {
    return (await git.raw(['worktree', 'list', '--porcelain'])).split('\n').includes(`branch ${ref}`);
}

const MAX_REFLOG_BYTES = 64 * 1024;
const MAX_REFLOG_ENTRIES = 128;
const NULL_OID = '0'.repeat(40);

async function readFileReflog(clone: string, branchRef: string): Promise<Buffer | undefined> {
    const file = path.join(clone, '.git', 'logs', branchRef);
    if (await realpath(file) !== file) return;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_REFLOG_BYTES) return;
        const snapshot = Buffer.alloc(stat.size + 1);
        let size = 0;
        do {
            const { bytesRead } = await handle.read(snapshot, size, snapshot.length - size, size);
            if (!bytesRead) break;
            size += bytesRead;
        } while (size < snapshot.length);
        if (size === stat.size) return snapshot.subarray(0, size);
    } finally {
        await handle.close();
    }
}

/** Git's reflog walk exposes the new ID only, not the oldest surviving old ID. */
function parseFileReflog(snapshot: Buffer, currentTip: string, closedAt: string): string[] | undefined {
    const lines = snapshot.toString('utf8').split('\n');
    if (lines.pop() !== '' || !lines.length || lines.length > MAX_REFLOG_ENTRIES) return;
    const tips = new Set<string>();
    let latestSeconds = NaN;
    let latestTip: string | undefined;
    for (const line of lines) {
        const entry = /^([0-9a-f]{40}) ([0-9a-f]{40}) [^\t\0]+ (\d+) [+-]\d{4}\t/.exec(line);
        if (!entry || entry[2] === NULL_OID) return;
        if (entry[1] !== NULL_OID) tips.add(entry[1]);
        tips.add(entry[2]);
        latestTip = entry[2];
        latestSeconds = Number(entry[3]);
    }
    // A branch recreated/reset to the same SHA after this close must survive a redelivery.
    if (latestTip !== currentTip || !Number.isSafeInteger(latestSeconds) || latestSeconds >= Date.parse(closedAt) / 1000) return;
    return [...tips];
}

async function anchorClosedBranch(git: SimpleGit, { number, sha }: ClosedPullRequestBranch): Promise<void> {
    // The verified final SHA reaches every protected tip. Retain it independently
    // before removing the branch, even if the close/ref observation was stale.
    // This is a closure checkpoint, not a private-work salvage ref. Storage
    // must prove all its objects published before reclaiming this clone.
    const checkpointRef = `refs/propr/closed-pr-checkpoints/${number}/${sha.toLowerCase()}`;
    const existing = (await git.raw(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', checkpointRef])).trim();
    if (existing === `${checkpointRef} ${sha.toLowerCase()}`) return;
    await git.raw(['update-ref', '--no-deref', checkpointRef, sha, NULL_OID]);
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
    // Raw file reflog format has both old and new IDs. Unknown ref backends
    // (or a Git too old to identify its backend) are deliberately retained.
    if ((await git.raw(['rev-parse', '--show-ref-format'])).trim() !== 'files') return;
    const snapshot = await readFileReflog(clone, branchRef);
    const tips = snapshot && parseFileReflog(snapshot, local, branch.closedAt);
    if (!snapshot || !tips || (await git.raw(['rev-list', '--count', ...tips, '--not', branch.sha])).trim() !== '0') return;
    if (!await stillClosedAndGone(branch) || !await isThisManagedClone(git, clone, branch)
        || await hasCheckedOutBranch(git, branchRef)) return;
    await anchorClosedBranch(git, branch);
    // Check the whole snapshot; expiry/rewrite can keep the latest selector unchanged.
    const currentReflog = await readFileReflog(clone, branchRef);
    if (!currentReflog?.equals(snapshot)) return;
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
            const git = createHooklessGit(clone, { localOnly: true });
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
