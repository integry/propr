import { fetchWithObjectRecovery, RepositoryRepairRequiredError } from './objectRecovery.js';
import { RepositoryPreparationBusyError, withRepositoryPreparation } from './repositoryPreparation.js';
import { repositoryStorageLifecycle } from '../storage/lifecycle.js';
import { SimpleGit } from 'simple-git';
import fs from 'fs-extra';
import path from 'path';
import logger from '../utils/logger.js';
import { setupAuthenticatedRemote } from './repoBranching.js';
import { createHooklessGit } from './hooklessGit.js';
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

async function fetchSpecificBranch(git: SimpleGit, repo: string, branch: string, authToken: string): Promise<void> {
    logger.info({ repo, branch }, 'Fetching latest changes for specific branch...');
    const source = `refs/heads/${branch}`;
    await git.raw(['check-ref-format', source]);
    // The branch may have been fetched once without a persistent mapping.
    // Fetching a bare branch name would leave its remote-tracking ref stale.
    await fetchWithObjectRecovery(git, () => git.fetch(['origin', `+${source}:refs/remotes/origin/${branch}`, '--prune']), branch, authToken);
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
