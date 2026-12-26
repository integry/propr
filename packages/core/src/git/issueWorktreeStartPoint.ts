import type { SimpleGit } from 'simple-git';
import logger from '../utils/logger.js';
import { ensureCommitHistory, fetchWithObjectRecovery, RepositoryRepairRequiredError } from './objectRecovery.js';
import { configureGitRemoteAuthentication } from './repoBranching.js';

/**
 * Hooks, instructions and validation were read from `startRevision`. Starting anywhere
 * else would apply that policy to code it was not read from, so a base that moved away
 * from it (force-push, a branch that appeared after the policy fell back to the default
 * branch) stops preparation; a retry reads the policy again from the current base.
 */
export async function resolveIssueStartPoint(
    git: SimpleGit, issueId: number | string, baseBranch: string, startRevision: { branch: string; revision: string } | null | undefined,
): Promise<string> {
    const branchHead = `origin/${baseBranch}`;
    if (!startRevision) return branchHead;
    const unusable = (reason: string) => new Error(`Cannot start issue ${issueId} from repository workflow revision ${startRevision.revision} `
        + `(read from '${startRevision.branch}'): ${reason}. The base branch changed after the workflow policy was read.`);
    if (startRevision.branch !== baseBranch) throw unusable(`the worktree base branch is '${baseBranch}'`);
    if (!/^[0-9a-f]{40,64}$/i.test(startRevision.revision)) throw unusable('it is not a commit id');
    // `merge-base --is-ancestor` reports "no" only through its exit code, which
    // simple-git does not reject without stderr; compare the merge base instead.
    let onBranch = false;
    try {
        // Pin the fetched head without walking it: the policy commit is the one
        // checked out, and its closure is verified before the branch is created.
        const fetched = (await git.raw(['rev-parse', '--verify', '--end-of-options', branchHead])).trim();
        const provesAncestry = async () => {
            const commit = (await git.revparse([`${startRevision.revision}^{commit}`])).trim();
            return (await git.raw(['merge-base', commit, fetched])).trim() === commit;
        };
        try {
            onBranch = await provesAncestry();
        } catch (error) {
            // Only commits missing from the branch history prevent the proof.
            if (!await ensureCommitHistory(git, fetched, `refs/remotes/${branchHead}`)) throw error;
            onBranch = await provesAncestry();
        }
    } catch (error) {
        if (error instanceof RepositoryRepairRequiredError) throw error;
        logger.warn({ baseBranch, startRevision: startRevision.revision, error: (error as Error).message }, 'Requested start revision could not be resolved');
    }
    if (!onBranch) throw unusable(`it is not on the fetched '${baseBranch}' branch`);
    return startRevision.revision;
}

/**
 * Fetches a previously pushed work branch so a replacement attempt continues it.
 * Returns its remote-tracking start point, or null when it cannot be used.
 */
export async function fetchReusableBranch(git: SimpleGit, branch: string): Promise<string | null> {
    try {
        await git.raw(['check-ref-format', '--branch', branch]);
        await configureGitRemoteAuthentication(git);
        await fetchWithObjectRecovery(git, () => git.raw(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]), branch);
        logger.info({ branch }, 'Continuing the pushed work branch of the replaced attempt');
        return `origin/${branch}`;
    } catch (error) {
        if (error instanceof RepositoryRepairRequiredError) throw error;
        logger.warn({ branch, error: (error as Error).message }, 'Pushed work branch of the replaced attempt is unavailable; starting a fresh branch');
        return null;
    }
}
