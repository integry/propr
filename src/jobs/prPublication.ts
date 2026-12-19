import { cleanupWorktree, createHooklessGit, createWorktreePushSalvageOperations, getAuthenticatedOctokit, getRepoUrl, logger, salvageFailedPush } from '@propr/core';
import type { PushSalvageEvent } from '@propr/core';
import { createPullRequestHeadWorktree, isRebaseConflictPushError, pushPullRequestHeadBranch } from './prGitOperations.js';
import { AutomaticCiHeadChanged, matchesAutomaticCiHead } from './prAutomaticCiHeadChanged.js';
import type { PublicationCompletion } from './prCommentPostExecution.js';
import { DotMergeOwnershipUnverifiedError, DotMergePublicationRefusedError, DotMergePublicationStoppedError } from './dotMergePublicationError.js';
import { FollowupHandoffOwnershipLostError } from './prCommentHandoffOwnership.js';
import { isGeneratedContinuationBranch, resolvePullRequestGitTarget } from './prGitTarget.js';
import {
    announceContinuation, continuationStatus, continuationTarget, ensurePRContinuation, findPRContinuation,
    isEmptyPullRequestError, reserveContinuation, savePublicationCheckpoint,
    type ContinuationRecord, type Contribution, type PublishContinuationHead, type PullRequestReference,
} from './prContinuation.js';
import { checkPullRequestHeadWritable, createPublicationBundle, restorePublicationBundle, isPublicationPermissionDenied, pushContinuationHead } from './prPublicationGit.js';

/** Runs before a saved checkpoint is pushed; reject to keep it unpublished. */
export type PublishGuard = () => Promise<void>;

export { DotMergePublicationRefusedError } from './dotMergePublicationError.js';

/** Identifies the task whose commits a failed final push must not lose. */
export interface PublicationSalvage {
    taskId: string;
    onEvent?: (event: PushSalvageEvent) => Promise<void>;
}

/** One publication session spans preflight, agent execution and the final push.
 * Discussion/comment identity stays with the request; only the mutable Git target changes.
 */
export class PullRequestPublication {
    continuation?: ContinuationRecord;
    /** Continuation commit the worktree started from or last published. Everything
     * reachable from it is already on the destination branch, so checkpoints exclude it.
     * Unset for a contributor-branch worktree: after final-push adoption only the
     * captured SHA is known to exist upstream.
     */
    private publishedHead?: string;
    private automaticCiHead?: string;
    private automaticCiOwnsRun?: PublishGuard;

    constructor(
        private readonly octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
        private readonly ref: PullRequestReference,
        private readonly source: Contribution,
    ) {}

    get pendingCompletion(): PublicationCompletion | undefined {
        return this.continuation?.publication_completion
            ? JSON.parse(this.continuation.publication_completion) as PublicationCompletion : undefined;
    }

    async finishCompletion() {
        if (this.continuation) await savePublicationCheckpoint(this.continuation, null, null);
    }

    get target() { return this.continuation ? continuationTarget(this.continuation) : resolvePullRequestGitTarget(this.source.head, this.ref); }
    get baseRef() { return this.source.base.ref; }
    get headSha() { return this.publishedHead ?? this.source.head.sha; }
    get originalHeadSha(): string {
        const sha = this.source.head.sha;
        if (!sha || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)) throw new DotMergePublicationRefusedError();
        return sha;
    }
    get isOriginalSameRepository() {
        if (this.continuation) return false;
        const source = resolvePullRequestGitTarget(this.source.head, this.ref);
        // GitHub may expose the continuation before its PR number is saved
        // locally. Do not recover or query it as part of Dot eligibility.
        return !source.isFork && !isGeneratedContinuationBranch(source.branchName);
    }
    get status() { return continuationStatus(this.continuation); }

    pinAutomaticCiHead(head: string, ownsRun: PublishGuard) {
        if (head !== this.source.head.sha || this.target.isFork || this.continuation) throw new AutomaticCiHeadChanged();
        this.automaticCiHead = head;
        this.automaticCiOwnsRun = ownsRun;
    }

    async assertAutomaticCiHead() {
        if (!this.automaticCiHead) return;
        const { repoOwner, repoName, pullRequestNumber } = this.ref;
        const { data: pr } = await this.octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner: repoOwner, repo: repoName, pull_number: pullRequestNumber,
        });
        if (!matchesAutomaticCiHead(pr, {
            repoOwner, repoName, headSha: this.automaticCiHead, headRef: this.source.head.ref, baseRef: this.source.base.ref,
        })) throw new AutomaticCiHeadChanged();
        await this.automaticCiOwnsRun?.();
    }

    private async adopt(publishHead?: PublishContinuationHead) {
        this.continuation = await ensurePRContinuation(this.octokit, this.ref, this.source, publishHead);
    }

    /** Before implementation there is no HEAD that could make the continuation PR
     * non-empty. When the base already contains the captured SHA, GitHub rejects the
     * PR; keep the reservation and its branch as the destination and let push() create
     * the PR once implementation has a checkpointed HEAD.
     */
    private async adoptBeforeImplementation() {
        try {
            await this.adopt();
        } catch (error) {
            if (!isEmptyPullRequestError(error)) throw error;
            const reservation = await findPRContinuation(this.ref);
            if (!reservation) throw error;
            this.continuation = reservation;
        }
    }

    async announce() {
        if (!this.continuation?.continuation_pr) return;
        try {
            await announceContinuation(this.octokit, this.continuation);
        } catch (error) {
            // comment_id remains unset so delivery can be retried independently.
            logger.warn({ error: (error as Error).message, sourcePR: this.continuation.source_pr }, 'Continuation announcement pending retry');
        }
    }

    /** Restores the checkpoint into the worktree and publishes it. Idempotent: a
     * branch that already contains the commits merges and pushes as up to date.
     * Worktree preparation takes time; the guard runs right before the restore and
     * push so a task cancelled meanwhile is never published.
     */
    private async publishCheckpoint(worktreePath: string, token: string, beforePublish?: PublishGuard) {
        await beforePublish?.();
        await restorePublicationBundle(worktreePath, this.continuation!.publication_bundle!);
        const result = await pushContinuationHead(worktreePath, this.target, token);
        this.publishedHead = result.commitHash;
        return result;
    }

    private async recover(worktreePath: string, token: string, beforePublish?: PublishGuard) {
        if (this.continuation?.publication_bundle) {
            const result = await this.publishCheckpoint(worktreePath, token, beforePublish);
            await this.markPublished(result.commitHash);
        }
        await this.announce();
    }

    /** A push can succeed without its acknowledgement/checkpoint update. GitHub
     * retains the PR head even after merge and branch deletion; compare against
     * that commit before requiring an open PR or preparing a branch worktree.
     */
    async reconcilePublication(): Promise<void> {
        const record = this.continuation;
        if (!record?.publication_bundle) return;
        // createPublicationBundle stores HEAD in the bundle header. Restrict the
        // lookup to that header, never the binary pack or completion metadata.
        const header = Buffer.from(record.publication_bundle, 'base64').toString('latin1').split('\n\n', 1)[0];
        const checkpointHead = /^([a-f0-9]{40}) HEAD$/m.exec(header)?.[1];
        if (!checkpointHead) throw new Error('Publication checkpoint has no valid HEAD');
        const { repoOwner: owner, repoName: repo } = continuationTarget(record);
        const pr = record.continuation_pr
            ? (await this.octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: record.continuation_pr })).data
            : (await this.octokit.paginate('GET /repos/{owner}/{repo}/pulls', {
                owner, repo, head: `${owner}:${record.branch_name}`, state: 'all', per_page: 100,
            })).find(pr => pr.body?.includes(`<!-- propr-continuation:${record.source_pr}:${record.source_sha} -->`));
        if (!pr) return;
        if (pr.head.ref !== record.branch_name || pr.base.ref !== record.base_branch || pr.head.repo?.full_name.toLowerCase() !== record.repository) {
            throw new Error(`Continuation PR #${pr.number} has an unexpected Git target`);
        }
        if (!pr.head.sha || !/^[a-f0-9]{40}$/i.test(pr.head.sha)) throw new Error('Continuation PR has no valid head SHA');
        const comparison = await this.octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
            owner, repo, basehead: `${checkpointHead}...${pr.head.sha}`,
        }).then(response => response.data).catch(error => {
            // An unpublished checkpoint commit may not exist remotely yet.
            if ((error as { status?: number }).status === 404) return undefined;
            throw error;
        });
        if (!comparison) return;
        if (comparison.status !== 'ahead' && comparison.status !== 'identical') return;
        // Recover the mapping too when PR creation's acknowledgement was lost.
        this.continuation = await findPRContinuation({ repoOwner: owner, repoName: repo, pullRequestNumber: pr.number }, this.octokit);
        if (!this.continuation) throw new Error('Cannot resolve published continuation');
        await this.markPublished(pr.head.sha);
    }

    private async createWorktree(worktreeDirName: string, token: string) {
        const checkpointBaseline = this.continuation?.source_sha ?? (this.target.isFork ? this.source.head.sha : undefined);
        if (this.target.isFork && (!checkpointBaseline || !/^[a-f0-9]{40}$/i.test(checkpointBaseline))) throw new Error('Cannot prepare fork publication without its exact head SHA');
        const prepared = await createPullRequestHeadWorktree({ target: this.target, authToken: token, worktreeDirName, checkpointBaseline, exactAutomaticCiHead: this.automaticCiHead });
        // The worktree was just fetched from the continuation branch, so its HEAD is published.
        this.publishedHead = this.continuation ? (await createHooklessGit(prepared.worktreeInfo.worktreePath).revparse(['HEAD'])).trim() : undefined;
        return prepared;
    }

    /** `beforePublish` runs after the worktree exists and before a saved checkpoint is
     * restored and pushed. Its rejection discards the worktree and leaves the checkpoint.
     */
    async prepare(worktreeDirName: string, { beforePublish, originalDirectOnly }: {
        beforePublish?: PublishGuard; originalDirectOnly?: boolean;
    } = {}) {
        if (originalDirectOnly && !this.isOriginalSameRepository) throw new DotMergePublicationRefusedError();
        const { token } = await this.octokit.auth({ type: 'installation' }) as { token: string };
        let prepared: Awaited<ReturnType<typeof createPullRequestHeadWorktree>> | undefined;
        const discard = async () => {
            if (prepared) await cleanupWorktree(prepared.localRepoPath, prepared.worktreeInfo.worktreePath, prepared.worktreeInfo.branchName, { success: false });
            prepared = undefined;
        };
        try {
            // Resolve an existing mapping before checking permissions: once adopted,
            // later requests must not silently switch back to the contributor's branch.
            const existing = await findPRContinuation(this.ref);
            if (existing && this.automaticCiHead && (existing.continuation_pr !== this.ref.pullRequestNumber
                || existing.branch_name !== this.source.head.ref || existing.publication_bundle || existing.publication_completion)) {
                throw new AutomaticCiHeadChanged();
            }
            // The continuation itself may be the explicitly verified same-repository PR.
            // Use its exact checked-out branch without adopting or reopening the source PR.
            if (existing && !this.automaticCiHead) {
                if (originalDirectOnly) throw new DotMergePublicationRefusedError();
                this.continuation = existing;
                // A checkpoint without a PR means creation failed earlier. If the base now
                // contains the captured SHA, GitHub rejects the branch as empty; the saved
                // commits are published first. The checkpoint stays until both succeed.
                if (existing.publication_bundle) {
                    await this.adopt(async () => {
                        prepared = await this.createWorktree(worktreeDirName, token);
                        await this.publishCheckpoint(prepared.worktreeInfo.worktreePath, token, beforePublish);
                    });
                } else {
                    await this.adoptBeforeImplementation();
                }
            }
            prepared ??= await this.createWorktree(worktreeDirName, token);
            if (!this.target.isFork) {
                await this.recover(prepared.worktreeInfo.worktreePath, token, beforePublish);
                return prepared;
            }
        } catch (error) {
            await discard();
            throw error;
        }
        try {
            await checkPullRequestHeadWritable(prepared.worktreeInfo.worktreePath, this.target, token);
            return prepared;
        } catch (error) {
            await discard();
            if (!isPublicationPermissionDenied(error)) throw error;
            await this.adoptBeforeImplementation();
            await this.announce();
            return this.createWorktree(worktreeDirName, token);
        }
    }

    private async markPublished(commitHash: string) {
        const completion = this.pendingCompletion;
        if (completion?.commitResult) completion.commitResult.commitHash = commitHash;
        await savePublicationCheckpoint(this.continuation!, null, completion ? JSON.stringify(completion) : undefined);
    }

    /** Saves the actual Git objects before any fallible request, including the
     * credential refresh. Checkpoint continuation implementations too, including failed
     * remote pushes. Follow-ups on an existing continuation bundle only commits beyond
     * its published tip, never the whole history since the captured contribution.
     */
    private async checkpoint(worktreePath: string, completion?: PublicationCompletion) {
        const bundle = await createPublicationBundle(worktreePath, this.continuation!.source_sha, this.publishedHead ? [this.publishedHead] : []);
        await savePublicationCheckpoint(this.continuation!, bundle, completion ? JSON.stringify(completion) : undefined);
    }

    /** Never retries a stale Dot merge or publishes it to a continuation. */
    async pushPinnedDotMerge(worktreePath: string, expectedRemoteHead: string, mergeHead: string, beforePush?: PublishGuard) {
        if (!this.isOriginalSameRepository) throw new DotMergePublicationRefusedError();
        const target = this.target;
        try {
            const { token } = await this.octokit.auth({ type: 'installation' }) as { token: string };
            const { pushPinnedMergeHead } = await import('@propr/core');
            return await pushPinnedMergeHead(worktreePath, target.branchName, {
                expectedRemoteHead, mergeHead, authToken: token, beforePush,
                repoUrl: getRepoUrl({ repoOwner: target.repoOwner, repoName: target.repoName }),
            });
        } catch (error) {
            if (error instanceof FollowupHandoffOwnershipLostError) throw new DotMergeOwnershipUnverifiedError(error);
            throw new DotMergePublicationRefusedError();
        }
    }

    private async pushPinnedAutomaticCiFollowup(worktreePath: string, commitHash: string | undefined) {
        if (this.continuation || !this.automaticCiHead || !commitHash) throw new AutomaticCiHeadChanged();
        const target = this.target;
        const { token } = await this.octokit.auth({ type: 'installation' }) as { token: string };
        const { pushPinnedFollowupHead } = await import('@propr/core');
        // Disallow generic rebase, continuation and salvage pushes for a stale CI head.
        return pushPinnedFollowupHead(worktreePath, target.branchName, {
            expectedRemoteHead: this.automaticCiHead, mergeHead: commitHash, authToken: token,
            repoUrl: getRepoUrl({ repoOwner: target.repoOwner, repoName: target.repoName }),
            beforePush: () => this.assertAutomaticCiHead(),
        });
    }

    /** With `salvage`, a failed final push runs the salvage ladder (credential refresh,
     * rescue ref, bundle, retained worktree) and rethrows a PushFailedError. */
    async push(
        worktreePath: string,
        completion?: PublicationCompletion,
        options: {
            rebaseOnNonFastForward?: boolean;
            salvage?: PublicationSalvage;
            /** Merges a moved branch whose rebase conflicted and pushes; null falls back to salvage. */
            integrateConflicts?: (worktreePath: string) => Promise<{ commitHash?: string } | null>;
        } = {},
    ) {
        if (this.automaticCiHead) return this.pushPinnedAutomaticCiFollowup(worktreePath, completion?.commitResult?.commitHash);
        try {
            return await this.pushOnce(worktreePath, completion, options);
        } catch (error) {
            let failure = error;
            try {
                const integrated = await this.tryIntegrateConflicts(worktreePath, error, options.integrateConflicts);
                if (integrated) return integrated;
            } catch (integrationError) {
                if (integrationError instanceof DotMergePublicationStoppedError) throw integrationError.cause;
                if (!(integrationError instanceof DotMergePublicationRefusedError)) throw integrationError;
                failure = integrationError;
            }
            if (!options.salvage) throw failure;
            const target = this.target;
            return salvageFailedPush({
                taskId: options.salvage.taskId,
                repoOwner: target.repoOwner,
                repoName: target.repoName,
                branchName: target.branchName,
                worktreePath,
                error: failure,
                localOnly: failure instanceof DotMergePublicationRefusedError,
                onEvent: options.salvage.onEvent,
                operations: createWorktreePushSalvageOperations({
                    worktreePath,
                    taskId: options.salvage.taskId,
                    branchName: target.branchName,
                    repoUrl: getRepoUrl({ repoOwner: target.repoOwner, repoName: target.repoName }),
                    refreshToken: async () => (await this.octokit.auth({ type: 'installation', refresh: true }) as { token: string }).token,
                    // pushOnce reads the installation token again and gets the refreshed one.
                    retryPush: () => this.pushOnce(worktreePath, completion, options),
                }),
            });
        }
    }

    /** Only for a direct (non-continuation) push whose automatic rebase hit conflicts. */
    private async tryIntegrateConflicts(
        worktreePath: string,
        error: unknown,
        integrate: ((worktreePath: string) => Promise<{ commitHash?: string } | null>) | undefined,
    ) {
        if (!integrate || this.continuation || !isRebaseConflictPushError(error)) return null;
        try {
            const result = await integrate(worktreePath);
            return result ? { rebased: false, commitHash: result.commitHash } : null;
        } catch (integrationError) {
            if (integrationError instanceof DotMergePublicationStoppedError || integrationError instanceof DotMergePublicationRefusedError) throw integrationError;
            logger.warn({ worktreePath, error: (integrationError as Error).message }, 'Integrating the moved PR branch failed; falling back to push salvage');
            return null;
        }
    }

    private async pushOnce(
        worktreePath: string,
        completion: PublicationCompletion | undefined,
        options: { rebaseOnNonFastForward?: boolean },
    ) {
        // An adopted continuation already has committed work in the worktree; a rejected
        // token refresh must not lose it once the worktree is cleaned up.
        if (this.continuation) await this.checkpoint(worktreePath, completion);
        const { token } = await this.octokit.auth({ type: 'installation' }) as { token: string };
        if (!this.continuation) {
            try {
                return await pushPullRequestHeadBranch({
                    worktreePath,
                    target: this.target,
                    authToken: token,
                    rebaseOnNonFastForward: options.rebaseOnNonFastForward,
                });
            } catch (error) {
                if (!this.target.isFork || !isPublicationPermissionDenied(error)) throw error;
                this.continuation = await findPRContinuation(this.ref) || await reserveContinuation(this.ref, this.source);
            }
            await this.checkpoint(worktreePath, completion);
        }
        // A reservation without a PR comes from final-push adoption or from a preflight
        // where the base already contained the captured SHA. This HEAD is published to
        // the reserved branch first when GitHub would otherwise reject the PR as empty.
        if (!this.continuation!.continuation_pr) await this.adopt(target => pushContinuationHead(worktreePath, target, token));
        // Publish the existing HEAD directly. No checkout, reset, cherry-pick or agent rerun.
        const result = await pushContinuationHead(worktreePath, this.target, token);
        await this.markPublished(result.commitHash);
        await this.announce();
        return result;
    }
}
