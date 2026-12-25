import { fetchWithObjectRecovery, GIT_SHALLOW_CLONE_DEPTH, RepositoryRepairRequiredError } from './objectRecovery.js';
import { RepositoryPreparationBusyError, withRepositoryPreparation } from './repositoryPreparation.js';
import { repositoryStorageLifecycle } from '../storage/lifecycle.js';
import { SimpleGit } from 'simple-git';
import fs from 'fs-extra';
import path from 'path';
import logger from '../utils/logger.js';
import { setupAuthenticatedRemote } from './repoBranching.js';
import { createHooklessGit } from './hooklessGit.js';
import { serializeSharedConfigWrite, withGitLockRetry } from './configLock.js';
import { resolveRepositoryClonePath } from './repositoryPaths.js';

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
    const currentBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
    if (!currentBranch || currentBranch.trim() === 'HEAD') return false;

    const branchName = currentBranch.trim();
    try {
        const remoteHash = await git.revparse([`origin/${branchName}`]);
        await git.reset(['--hard', `origin/${branchName}`]);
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
    const refspec = `+${source}:refs/remotes/origin/${branch}`;
    const tracking = `refs/remotes/origin/${branch}`;
    const existing = (await git.raw(['show-ref', '--verify', '--hash', tracking]).catch(() => '')).trim();
    const shallow = !existing && (await git.raw(['rev-parse', '--is-shallow-repository'])).trim() === 'true';
    const depth = shallow && GIT_SHALLOW_CLONE_DEPTH ? [`--depth=${GIT_SHALLOW_CLONE_DEPTH}`] : [];
    await fetchWithObjectRecovery(git, () => git.fetch(['origin', '--prune', ...depth, refspec]), branch, authToken);
    // Fetching a ref not listed in a single-branch clone's configuration may
    // otherwise leave later fetches unable to refresh that tracked branch.
    const hasMapping = async () => (await git.getConfig('remote.origin.fetch')).values.some(value =>
        [refspec.slice(1), 'refs/heads/*:refs/remotes/origin/*'].includes(value.replace(/^\+/, '')));
    if (await hasMapping()) return;
    await serializeSharedConfigWrite(git, () => withGitLockRetry('updating remote tracking branch', async () => {
        if (!await hasMapping()) {
            await git.addConfig('remote.origin.fetch', refspec, true);
        }
    }));
}

/** Refresh origin/HEAD only from the remote's advertised symbolic HEAD. */
async function refreshDefaultHead(git: SimpleGit, authToken: string): Promise<void> {
    const listing = await git.raw(['ls-remote', '--symref', 'origin', 'HEAD']);
    const target = /^ref: refs\/heads\/([^\s]+)\tHEAD$/m.exec(listing);
    const advertised = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\tHEAD$/m.exec(listing);
    if (!target || !advertised) throw new Error('Remote default branch is not advertised; configure an existing explicit indexing branch');
    const branch = target[1];
    if (branch === 'HEAD') throw new Error('Remote default branch is invalid');
    await git.raw(['check-ref-format', `refs/heads/${branch}`]);
    const tracking = `refs/remotes/origin/${branch}`;
    const local = (await git.raw(['show-ref', '--verify', '--hash', tracking]).catch(() => '')).trim();
    // HEAD may be outside the original shallow clone's tracked branch, or
    // may have moved to another default branch since a previous scan.
    if (local !== advertised[1]) await fetchTrackingBranch(git, branch, authToken);
    await git.raw(['symbolic-ref', 'refs/remotes/origin/HEAD', tracking]);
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
    await fetchWithObjectRecovery(git, () => git.fetch(['origin', '--prune']), undefined, authToken);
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
