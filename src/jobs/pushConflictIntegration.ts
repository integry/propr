import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { createHooklessGit, performConflictResolution } from '@propr/core';
import type { WorkerStateManager, WorktreeInfo } from '@propr/core';
import { AI_COMMIT_AUTHOR } from './commitAuthor.js';
import { createAgentConflictResolver, defaultMergeAgentIsDot } from './mergeConflictAgentRunner.js';
import { DotMergeAlreadyPublishedError, DotMergePublicationRefusedError, DotMergePublicationStoppedError } from './dotMergePublicationError.js';
import type { PullRequestPublication, PublishGuard } from './prPublication.js';

export { isRebaseConflictPushError } from './prGitOperations.js';

export interface PushConflictIntegrationOptions {
    publication: PullRequestPublication;
    worktreeInfo: WorktreeInfo;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    getGithubToken: () => Promise<string>;
    stateManager: WorkerStateManager;
    taskId: string;
    correlationId: string;
    correlatedLogger: Logger;
    redisClient: Redis;
    /**
     * Records the merge commit for recovery. Dot records it only after the
     * exact pinned push: ordinary recovery cannot publish an unpushed Dot merge.
     */
    checkpointCommit?: (commitHash: string) => Promise<void>;
    /** Read-only handoff check immediately before a Dot follow-up sends. */
    beforePinnedPush?: PublishGuard;
}

/**
 * Integrates commits pushed to the PR branch while a follow-up ran, instead of
 * failing the follow-up and rerunning its whole implementation: the remote
 * branch is merged into the finished work, the agent resolves the conflicts
 * (markers are verified), and the merge is pushed without rebasing. Returns
 * null when the conflicts could not be resolved; the local merge is then
 * aborted and the caller falls back to push salvage with the original HEAD.
 * If the push fails after the merge is committed, it throws with HEAD and the
 * handoff checkpoint at the merge SHA: salvage preserves that merge, including
 * both histories, rather than resetting to the original follow-up commit.
 */
export async function integrateRemoteAndPush(options: PushConflictIntegrationOptions, worktreePath: string): Promise<{ commitHash?: string } | null> {
    const { publication, pullRequestNumber, correlatedLogger } = options;
    const branchName = publication.target.branchName;
    const remoteBranch = `origin/${branchName}`;
    correlatedLogger.info({ pullRequestNumber, branchName }, 'Push conflicted with commits pushed while the follow-up ran; merging them in and resolving conflicts with the agent');
    // Capture known Dot policy before Git can write a merge commit, even if
    // status or another operation fails before the resolver is reached.
    let dot: boolean | undefined;
    try { dot = await defaultMergeAgentIsDot(correlatedLogger); }
    catch { /* Unknown selection keeps the ordinary failure path. */ }
    const fail = (error: unknown): never => {
        if (error instanceof DotMergePublicationStoppedError) throw error;
        if (dot) throw new DotMergePublicationRefusedError();
        throw error;
    };
    if (dot && !publication.isOriginalSameRepository) throw new DotMergePublicationRefusedError();
    const { githubToken, git, expectedHeadSha } = await (async () => {
        const githubToken = await options.getGithubToken();
        const git = createHooklessGit(worktreePath);
        return { githubToken, git, expectedHeadSha: (await git.revparse(['HEAD'])).trim() };
    })().catch(fail);
    let resolver: Awaited<ReturnType<typeof createAgentConflictResolver>> | undefined;
    let pinnedDestination: string | undefined;
    const outcome = await performConflictResolution({
        worktreePath,
        expectedHeadSha,
        // The head's own remote branch: the commits that made the push non-fast-forward.
        baseBranch: branchName,
        branchName,
        // The fetch of the moved branch runs with the installation token, like the merge-conflict job's.
        merge: { authToken: githubToken },
        onMerged: async context => {
            const hasConflicts = context.conflictedFiles.length > 0;
            if (!hasConflicts && dot === undefined) throw new DotMergePublicationRefusedError();
            if (hasConflicts) {
                resolver = await createAgentConflictResolver({
                    dotSameRepository: publication.isOriginalSameRepository, worktreeInfo: options.worktreeInfo, pullRequestNumber,
                    repoOwner: options.repoOwner, repoName: options.repoName, baseBranch: remoteBranch, headBranch: branchName, githubToken,
                    stateManager: options.stateManager, taskId: options.taskId, correlationId: options.correlationId,
                    correlatedLogger, redisClient: options.redisClient,
                });
                dot ||= resolver.dot;
            }
            if (!dot) return;
            if (!publication.isOriginalSameRepository) throw new DotMergePublicationRefusedError();
            // Refuse to reintroduce the original PR head if it was withdrawn.
            const original = publication.originalHeadSha;
            const mergeBase = await git.raw(['--no-replace-objects', 'merge-base', original, context.baseCommit]);
            if (mergeBase.trim() !== original) throw new DotMergePublicationRefusedError();
            pinnedDestination = context.baseCommit;
            resolver?.prepareConflicts(context);
        },
        resolveConflicts: context => {
            if (!resolver) throw new Error('Missing resolver for push conflicts');
            return resolver.resolveConflicts(context);
        },
        author: AI_COMMIT_AUTHOR,
        commitMessage: ({ conflictedFiles }) => [
            `Merge ${remoteBranch} into ${branchName}`,
            '',
            `Integrates commits pushed to #${pullRequestNumber} while this follow-up ran.`,
            ...(conflictedFiles.length ? ['', 'Resolved conflicts in:', ...conflictedFiles.map(file => `- ${file}`)] : []),
        ].join('\n'),
        // A rebase would replay the commits and drop the merge that proves the remote was incorporated.
        push: async ({ worktreePath: path, headSha }) => {
            if (dot) {
                if (!pinnedDestination) throw new DotMergePublicationRefusedError();
                const pushed = await publication.pushPinnedDotMerge(path, pinnedDestination, headSha, options.beforePinnedPush);
                try { await options.checkpointCommit?.(headSha); }
                catch (error) { throw new DotMergeAlreadyPublishedError(error); }
                return pushed;
            }
            await options.checkpointCommit?.(headSha);
            return publication.push(path, undefined, { rebaseOnNonFastForward: false });
        },
    }).catch(fail);
    if (outcome.status === 'head_moved' || (dot && outcome.status !== 'resolved' && outcome.status !== 'clean')) throw new DotMergePublicationRefusedError();
    if (outcome.status === 'resolved' || outcome.status === 'clean') {
        correlatedLogger.info({ pullRequestNumber, branchName, commitHash: outcome.headSha, conflictedFiles: outcome.conflictedFiles },
            'Integrated the moved PR branch and pushed the follow-up');
        return { commitHash: outcome.headSha };
    }
    correlatedLogger.warn({ pullRequestNumber, branchName, status: outcome.status }, 'Could not integrate the moved PR branch; falling back to push salvage');
    return null;
}
