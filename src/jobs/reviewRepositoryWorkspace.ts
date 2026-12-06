import { randomUUID } from 'node:crypto';
import { cleanupWorktree, createHooklessGit, ensureGitRepository } from '@propr/core';
import type { WorktreeInfo } from '@propr/core';
import type { ReviewRepositoryAccessMode } from '@propr/shared';
import type { Logger } from 'pino';
import { createPullRequestHeadWorktree, DISPOSABLE_CHECKOUT_CLEANUP } from './prGitOperations.js';
import type { PullRequestGitTarget } from './prGitTarget.js';

/** A checkout of the reviewed head a reviewer reads through a read-only mount. */
export interface ReviewRepositoryWorkspace {
    path: string;
    /** Removes the checkout when this review created it; never throws. */
    release(): Promise<void>;
}

export type AcquireReviewRepositoryWorkspace = () => Promise<ReviewRepositoryWorkspace>;

export interface ReviewRepositoryWorkspaceOptions {
    /**
     * The job's worktree, set by the context scout when it ran. Git checks a
     * branch out only once, so while it exists reviewers read it instead of
     * creating a second checkout of the same branch. Reusing it marks it
     * `disposableWorktree`, so the job's cleanup removes it whatever the job
     * outcome or retention strategy, as it would the reviewer's own checkout.
     */
    state: { localRepoPath: string | undefined; worktreeInfo: WorktreeInfo | undefined; disposableWorktree?: boolean };
    /**
     * Repository and branch that own the reviewed head (the contributor's fork
     * for a fork PR). Resolved only when a checkout is created, so a deleted or
     * unavailable head repository fails acquisition (and the reviewer falls back
     * to the diff) rather than review context construction.
     */
    resolveTarget: () => PullRequestGitTarget;
    githubToken: string;
    /** The reviewed head; the checkout is detached at exactly this commit. */
    headSha: string;
    pullRequestNumber: number;
    correlatedLogger: Logger;
}

/** Detach the checkout at the reviewed head when the branch has moved past it since. */
async function pinToReviewedHead(worktreePath: string, headSha: string): Promise<void> {
    const git = createHooklessGit(worktreePath);
    const current = (await git.raw(['rev-parse', 'HEAD'])).trim();
    if (current.toLowerCase() === headSha.toLowerCase()) return;
    await git.raw(['checkout', '--detach', headSha]);
}

/**
 * Prepares the read-only repository checkout a reviewer gets with
 * `pr_review_repository_access`, through the same helper the context scout
 * uses. The checkout is only ever mounted read-only into the reviewer's
 * container: the reviewer cannot change it, the pull request branch, or a
 * worktree of another job.
 */
export function createReviewRepositoryWorkspaceAcquirer(options: ReviewRepositoryWorkspaceOptions): AcquireReviewRepositoryWorkspace {
    return async () => {
        const { state, headSha, correlatedLogger } = options;
        if (state.localRepoPath && state.worktreeInfo) {
            // Marked before pinning, which may already have moved the checkout.
            state.disposableWorktree = true;
            await pinToReviewedHead(state.worktreeInfo.worktreePath, headSha);
            return { path: state.worktreeInfo.worktreePath, release: async () => undefined };
        }

        const target = options.resolveTarget();
        await ensureGitRepository(correlatedLogger);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
        const prepared = await createPullRequestHeadWorktree({
            target,
            authToken: options.githubToken,
            // Reviewers of one job run in turn; the suffix keeps their checkouts apart anyway.
            worktreeDirName: `pr-${options.pullRequestNumber}-review-repository-${timestamp}-${randomUUID().slice(0, 8)}`,
            requiredHeadSha: headSha,
            // Nothing in a reviewer's checkout is worth keeping, even when its head check fails.
            removeOnFailure: true,
        });
        const { localRepoPath, worktreeInfo } = prepared;
        let released = false;
        const release = async (): Promise<void> => {
            if (released) return;
            released = true;
            try {
                // Always removed, whatever the review outcome or retention strategy: nothing in it is worth keeping.
                await cleanupWorktree(localRepoPath, worktreeInfo.worktreePath, worktreeInfo.branchName, { ...DISPOSABLE_CHECKOUT_CLEANUP });
            } catch (error) {
                correlatedLogger.warn({ worktreePath: worktreeInfo.worktreePath, error: (error as Error).message },
                    'Failed to remove the review repository worktree');
            }
        };
        try {
            await pinToReviewedHead(worktreeInfo.worktreePath, headSha);
        } catch (error) {
            await release();
            throw error;
        }
        return { path: worktreeInfo.worktreePath, release };
    };
}

/**
 * The review context fields for `pr_review_repository_access`. The checkout is
 * prepared lazily per reviewer, so with `off`, or `partial` and a complete
 * prompt, nothing is checked out.
 */
export function reviewRepositoryAccessContext(
    mode: ReviewRepositoryAccessMode,
    options: Omit<ReviewRepositoryWorkspaceOptions, 'headSha'> & { headSha: string | undefined },
): { reviewRepositoryAccess: ReviewRepositoryAccessMode; acquireRepositoryWorkspace?: AcquireReviewRepositoryWorkspace } {
    const { headSha } = options;
    if (mode === 'off' || !headSha) return { reviewRepositoryAccess: mode };
    return { reviewRepositoryAccess: mode, acquireRepositoryWorkspace: createReviewRepositoryWorkspaceAcquirer({ ...options, headSha }) };
}
