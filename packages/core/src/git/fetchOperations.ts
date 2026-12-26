import { fetchWithObjectRecovery, GIT_SHALLOW_CLONE_DEPTH, RepositoryRepairRequiredError } from './objectRecovery.js';
import { RepositoryPreparationBusyError, withRepositoryPreparation } from './repositoryPreparation.js';
import { repositoryStorageLifecycle } from '../storage/lifecycle.js';
import { SimpleGit } from 'simple-git';
import fs from 'fs-extra';
import path from 'path';
import logger from '../utils/logger.js';
import { setupAuthenticatedRemote } from './repoBranching.js';
import { createHooklessGit } from './hooklessGit.js';
import { resolveRepositoryClonePath } from './repositoryPaths.js';
import { isGitLockContentionError } from './configLock.js';

const CLONES_BASE_PATH = process.env.GIT_CLONES_BASE_PATH || "/tmp/git-processor/clones";

function getRepoPath(owner: string, repoName: string): string {
    return resolveRepositoryClonePath(CLONES_BASE_PATH, owner, repoName);
}

export interface FetchLatestChangesOptions {
    owner: string;
    repoName: string;
    authToken: string;
    branch?: string;
}

export interface FetchLatestChangesResult {
    success: boolean;
    repoPath: string;
    error?: string;
}

async function resetCurrentBranchToRemote(git: SimpleGit, owner: string, repoName: string): Promise<boolean> {
    const ref = (await git.raw(['symbolic-ref', 'HEAD']).catch(() => '')).replace(/\r?\n$/, '');
    if (!ref.startsWith('refs/heads/') || ref.includes('\uFFFD')) return false;

    const branchName = ref.slice('refs/heads/'.length);
    if (branchName === 'HEAD') return false;
    const tracking = `refs/remotes/origin/${branchName}`;
    try {
        const remoteHash = await git.raw(['show-ref', '--verify', '--hash', tracking]);
        await git.reset(['--hard', tracking]);
        const newHead = await git.revparse(['HEAD']);
        logger.info({ repo: `${owner}/${repoName}`, branch: branchName, commitHash: newHead.trim(), remoteHash: remoteHash.trim() }, 'Reset local branch to match remote');
        return true;
    } catch {
        logger.debug({ repo: `${owner}/${repoName}`, branch: branchName }, 'No remote tracking branch found, skipping reset');
        return false;
    }
}

/** Exact remote branch fetch, including a branch outside a shallow clone's original refspec. */
async function fetchTrackingBranch(git: SimpleGit, branch: string, authToken: string): Promise<void> {
    const source = `refs/heads/${branch}`;
    await git.raw(['check-ref-format', source]);
    // A one-off requested or advertised branch must not become a permanent
    // fetch obligation: a later deletion would break ordinary fetches.
    const refspec = `+${source}:refs/remotes/origin/${branch}`;
    const tracking = `refs/remotes/origin/${branch}`;
    const existing = (await git.raw(['show-ref', '--verify', '--hash', tracking]).catch(() => '')).trim();
    const shallow = !existing && (await git.raw(['rev-parse', '--is-shallow-repository'])).trim() === 'true';
    const depth = shallow && GIT_SHALLOW_CLONE_DEPTH ? [`--depth=${GIT_SHALLOW_CLONE_DEPTH}`] : [];
    await fetchWithObjectRecovery(git, () => git.fetch(['origin', '--prune', ...depth, refspec]), branch, authToken);
}

/** Refresh origin/HEAD only from the remote's advertised symbolic HEAD. */
async function refreshDefaultHead(git: SimpleGit, authToken: string, forceFetch = false): Promise<string> {
    const listing = await git.raw(['ls-remote', '--symref', 'origin', 'HEAD']);
    // Git uses TAB-delimited fields and LF/CRLF records. Unicode whitespace is
    // legal within a ref name, including at the end; never trim those fields.
    const heads = listing.split(/\r?\n/).map(line => line.split('\t')).filter(fields => fields.length === 2 && fields[1] === 'HEAD');
    const targets = heads.filter(([value]) => value.startsWith('ref: refs/heads/'));
    const hashes = heads.filter(([value]) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value));
    if (heads.length !== 2 || targets.length !== 1 || hashes.length !== 1) throw new Error('Remote default branch is not advertised; configure an existing explicit indexing branch');
    const branch = targets[0][0].slice('ref: refs/heads/'.length);
    // simple-git decoded stdout as UTF-8. A replacement character could be a
    // different invalid byte in the advertised ref, so fail closed rather than
    // select a Unicode branch that happens to match the lossy decoding.
    if (branch === 'HEAD' || branch.includes('\uFFFD')) throw new Error('Remote default branch is invalid');
    await git.raw(['check-ref-format', `refs/heads/${branch}`]);
    const tracking = `refs/remotes/origin/${branch}`;
    const local = (await git.raw(['show-ref', '--verify', '--hash', tracking]).catch(() => '')).trim();
    // HEAD may be outside the original shallow clone's tracked branch, or
    // may have moved to another default branch since a previous scan.
    if (forceFetch || local !== hashes[0][0]) await fetchTrackingBranch(git, branch, authToken);
    await git.raw(['symbolic-ref', 'refs/remotes/origin/HEAD', tracking]);
    return branch;
}

/** A deleted, literal initial shallow-clone refspec must not prevent a default
 * refresh. Other errors (including interrupted object repairs) still propagate.
 * Do not change the stored refspec or treat the old cached branch as current. */
export async function fetchDefaultAfterMissingConfiguredBranch(git: SimpleGit, error: unknown, authToken: string): Promise<string> {
    if (error instanceof RepositoryRepairRequiredError || error instanceof RepositoryPreparationBusyError || isGitLockContentionError(error)) throw error;
    // Confirm an exact configured head is absent on the remote. Do not rely on
    // localized Git diagnostics, change refspecs, or mask an ordinary failure
    // when the configured heads still exist.
    const config = await git.raw(['config', '--get-all', 'remote.origin.fetch']).catch(() => '');
    const sources = config.split(/\r?\n/).flatMap(mapping => {
        const [source, destination, extra] = mapping.replace(/^\+/, '').split(':');
        if (extra !== undefined || !source.startsWith('refs/heads/') || source.includes('*') || source.includes('\uFFFD')) return [];
        return destination === `refs/remotes/origin/${source.slice('refs/heads/'.length)}` ? [source] : [];
    });
    if (!sources.length) throw error;
    const listing = await git.raw(['ls-remote', '--heads', 'origin', ...sources]).catch(() => undefined);
    if (listing === undefined) throw error;
    const present = new Set(listing.split(/\r?\n/).map(line => line.split('\t')[1]));
    if (sources.every(source => present.has(source))) throw error;
    return refreshDefaultHead(git, authToken, true);
}

async function fetchSpecificBranch(git: SimpleGit, repo: string, branch: string, authToken: string): Promise<void> {
    logger.info({ repo, branch }, 'Fetching latest changes for specific branch...');
    await fetchTrackingBranch(git, branch, authToken);
    try {
        await git.checkout(branch);
        await git.reset(['--hard', `origin/${branch}`]);
        const newHead = await git.revparse(['HEAD']);
        logger.info({ repo, branch, commitHash: newHead.trim() }, 'Reset local branch to match remote');
    } catch (resetError) {
        logger.warn({ repo, branch, error: (resetError as Error).message }, 'Could not reset local branch to remote, continuing with fetched refs');
    }
}

async function fetchAllBranches(git: SimpleGit, owner: string, repoName: string, authToken: string): Promise<void> {
    logger.info({ repo: `${owner}/${repoName}` }, 'Fetching latest changes from origin...');
    try {
        await fetchWithObjectRecovery(git, () => git.fetch(['origin', '--prune']), undefined, authToken);
    } catch (error) {
        await fetchDefaultAfterMissingConfiguredBranch(git, error, authToken);
        // The configured branch was deleted; do not reset its local checkout to
        // a stale cached tracking ref. The exact advertised default is ready.
        return;
    }
    await refreshDefaultHead(git, authToken);
    try {
        await resetCurrentBranchToRemote(git, owner, repoName);
    } catch (resetError) {
        logger.warn({ repo: `${owner}/${repoName}`, error: (resetError as Error).message }, 'Could not reset local branch to remote, continuing with fetched refs');
    }
}

/**
 * Fetch latest changes from the remote repository for a specific branch.
 * This function should be called before indexing to ensure the local copy is up-to-date.
 */
export async function fetchLatestChanges(options: FetchLatestChangesOptions): Promise<FetchLatestChangesResult> {
    return repositoryStorageLifecycle.use(() => fetchLatestChangesInternal(options));
}

async function fetchLatestChangesInternal(options: FetchLatestChangesOptions): Promise<FetchLatestChangesResult> {
    const { owner, repoName, authToken, branch } = options;
    const localRepoPath = getRepoPath(owner, repoName);

    try {
        if (!await fs.pathExists(path.join(localRepoPath, ".git"))) {
            logger.warn({ repo: `${owner}/${repoName}`, path: localRepoPath }, 'Repository does not exist locally, cannot fetch.');
            return { success: false, repoPath: localRepoPath, error: 'Repository not cloned yet' };
        }

        const git: SimpleGit = createHooklessGit(localRepoPath);
        return await withRepositoryPreparation(git, async () => {
            if (!await git.checkIsRepo()) {
                logger.warn({ repo: `${owner}/${repoName}`, path: localRepoPath }, 'Directory exists but is not a valid git repository');
                return { success: false, repoPath: localRepoPath, error: 'Not a valid git repository' };
            }

            const repoUrl = `https://github.com/${owner}/${repoName}.git`;
            await setupAuthenticatedRemote(git, repoUrl, authToken);

            if (branch && branch !== 'HEAD') {
                await fetchSpecificBranch(git, `${owner}/${repoName}`, branch, authToken);
            } else {
                await fetchAllBranches(git, owner, repoName, authToken);
            }

            logger.info({ repo: `${owner}/${repoName}`, branch: branch || 'all', path: localRepoPath }, 'Successfully fetched latest changes');
            return { success: true, repoPath: localRepoPath };
        });
    } catch (error) {
        // Neither outcome prepared the checkout: callers must not index it as if a
        // fetch had merely warned. Contention stays retryable; repair is terminal.
        if (error instanceof RepositoryRepairRequiredError || error instanceof RepositoryPreparationBusyError) throw error;
        const errorMessage = (error as Error).message;
        logger.warn({ repo: `${owner}/${repoName}`, branch, error: errorMessage }, 'Failed to fetch latest changes');
        return { success: false, repoPath: localRepoPath, error: errorMessage };
    }
}
