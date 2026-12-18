import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import {
    ensureGitRepository, TaskStates,
    type getAuthenticatedOctokit, type WorkerStateManager, type WorktreeInfo,
    type ClaudeCodeResponse, type CommentJobData, type UnprocessedComment, type JobResult, type ResolvedRepositoryWorkflow,
} from '@propr/core';
import type { PRJobContext } from './prCommentReviewJob.js';
import { createPRCommentTaskStateIfMissing } from './prCommentCollisionRecovery.js';
import { handlePostExecution, type PublicationCompletion } from './prCommentPostExecution.js';
import { restorePendingComments } from './prPendingComments.js';
import { stopOriginalPRReviewCycle } from './prContinuationReview.js';
import { handleUltrafixContinuation } from './ultrafixJobHelpers.js';
import { PullRequestPublication } from './prPublication.js';
import { findPRContinuation, savePublicationCheckpoint, type ContinuationRecord, type Contribution } from './prContinuation.js';
import { sanitizeErrorMessage } from './errorSanitizer.js';
import type { FollowupHandoffRecord } from './followupHandoffStore.js';

const TERMINAL_STATES: ReadonlySet<string> = new Set([TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED]);

/** Thrown by the publish guard when the originating task was cancelled after recovery began. */
class RecoveryCancelledError extends Error {
    constructor(readonly originatingTaskId: string) {
        super('Publication recovery stopped: the originating task was cancelled');
    }
}

export interface ProcessingState {
    publication?: PullRequestPublication;
    /** Validated model after reading current labels; absent before selection. */
    effectiveFollowupModel?: string | null;
    /** Internal coalesced cohort route, never stored as generic comment inputs. */
    automaticCiRoute?: NonNullable<CommentJobData['automaticCiCooldown']>['route'];
    /** Policy resolved for this execution, retained if admission is refused. */
    repositoryWorkflow?: ResolvedRepositoryWorkflow;
    /** PR base branch the policy above was read from, including when it has no workflow. */
    repositoryWorkflowBaseBranch?: string;
    /** Durable publication handoff recorded before the agent launched, for restart recovery. */
    followupHandoff?: FollowupHandoffRecord | null;
    /** Set once a checkpoint observed the handoff move on without this writer. */
    followupHandoffOwnershipLost?: boolean;
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>> | null;
    localRepoPath: string | undefined;
    worktreeInfo: WorktreeInfo | undefined;
    /** Set when a reviewer read the worktree: the job's cleanup always removes it. */
    disposableWorktree?: boolean;
    claudeResult: ClaudeCodeResponse | null;
    authorsText: string;
    unprocessedComments: UnprocessedComment[];
    startingWorkComment: { data: { id: number; html_url: string } } | null;
}

export interface ExecuteProcessingParams {
    job: Job<CommentJobData>;
    context: PRJobContext;
    llm: string | null | undefined;
    taskId: string;
    stateManager: WorkerStateManager;
    state: ProcessingState;
    lockKey: string;
    lockToken: string;
}

async function isOriginatingTaskCancelled(stateManager: WorkerStateManager, taskId: string): Promise<boolean> {
    return (await stateManager.getTaskState(taskId))?.state === TaskStates.CANCELLED;
}

/** Retire both inputs so no later request restores work the originating user cancelled. */
async function retireCancelledCheckpoint(context: PRJobContext, record: ContinuationRecord, taskId: string): Promise<void> {
    await savePublicationCheckpoint(record, null, null);
    context.correlatedLogger.info({ taskId }, 'Retired cancelled publication checkpoint');
}

/** Reads the saved checkpoint and retires a cancelled one. No Git or GitHub work happens here. */
async function loadPendingPublication(
    { context, stateManager }: Pick<ExecuteProcessingParams, 'context' | 'stateManager'>,
): Promise<{ record: ContinuationRecord; completion?: PublicationCompletion } | undefined> {
    const record = await findPRContinuation(context);
    if (!record?.publication_bundle && !record?.publication_completion) return;
    const completion = record.publication_completion
        ? JSON.parse(record.publication_completion) as PublicationCompletion : undefined;
    if (completion && await isOriginatingTaskCancelled(stateManager, completion.taskId)) {
        // Retire before any reconciliation or preparation.
        await retireCancelledCheckpoint(context, record, completion.taskId);
        return;
    }
    return { record, completion };
}

async function preparePendingPublication(
    { state, context, stateManager }: Pick<ExecuteProcessingParams, 'state' | 'context' | 'stateManager'>,
    record: ContinuationRecord, originatingTaskId: string | undefined,
): Promise<PullRequestPublication> {
    const octokit = state.octokit!;
    // Completion alone uses the retained destination and task metadata, even after
    // the continuation is merged and its branch is deleted.
    const source = record.publication_bundle ? (await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: context.repoOwner, repo: context.repoName, pull_number: context.pullRequestNumber,
    })).data as Contribution : {
        head: { ref: record.branch_name, sha: record.source_sha, repo: { full_name: record.repository } },
        base: { ref: record.base_branch }, title: record.source_title,
        body: record.source_body, user: { login: record.source_author },
    };
    const publication = state.publication = new PullRequestPublication(octokit, context, source as Contribution);
    publication.continuation = record;
    await publication.reconcilePublication();
    if (publication.continuation.publication_bundle) {
        await ensureGitRepository(context.correlatedLogger);
        // Worktree preparation is slow enough for the originating task to be cancelled
        // meanwhile; check once more right before the saved commits are pushed.
        const beforePublish = async () => {
            if (originatingTaskId && await isOriginatingTaskCancelled(stateManager, originatingTaskId)) throw new RecoveryCancelledError(originatingTaskId);
        };
        const prepared = await publication.prepare(`pr-${context.pullRequestNumber}-publication-${Date.now()}`, { beforePublish });
        state.localRepoPath = prepared.localRepoPath;
        state.worktreeInfo = prepared.worktreeInfo;
    } else {
        await publication.announce();
    }
    return publication;
}

/**
 * The job's error handler only finalizes the triggering task. When it recovers another
 * task's completion, that task was moved back to PROCESSING and nothing else closes its
 * attempt, so it is finalized here before the error reaches the job.
 */
async function finalizeOriginatingTask({ stateManager, context, taskId }: ExecuteProcessingParams, originatingTaskId: string, error: Error): Promise<void> {
    try {
        const current = await stateManager.getTaskState(originatingTaskId);
        if (!current || TERMINAL_STATES.has(current.state)) {
            context.correlatedLogger.info({ taskId: originatingTaskId, currentState: current?.state ?? null }, 'Originating task already final after recovery failure, skipping state update');
            return;
        }
        // Cancelling the recovering request does not cancel the originating task: a
        // CANCELLED originating task retires its checkpoint on the next attempt, while
        // FAILED keeps the published work recoverable by a later request.
        const cancelled = error.message?.includes('aborted by user');
        await stateManager.updateTaskState(originatingTaskId, TaskStates.FAILED, {
            reason: cancelled ? 'Publication recovery was cancelled by user' : 'Publication recovery failed',
            error: { message: sanitizeErrorMessage(error.message) },
            historyMetadata: { recoveredByTaskId: taskId },
        });
        context.correlatedLogger.info({ taskId: originatingTaskId, recoveredByTaskId: taskId }, 'Marked originating task as failed after recovery failure');
    } catch (finalizeError) {
        context.correlatedLogger.error({ taskId: originatingTaskId, error: (finalizeError as Error).message }, 'Failed to finalize originating task after recovery failure');
    }
}

type PendingPublicationRecoveryParams = ExecuteProcessingParams & {
    /** A verified empty-input worker still has a separate durable claim to check. */
    onUnrelatedCompletionWithDeferredInputs?: () => void;
};

/** Recover under the shared PR lease, before comment filtering or review routing can skip completion. */
export async function recoverPendingPublication(params: PendingPublicationRecoveryParams, redisClient: Redis): Promise<JobResult | undefined> {
    const pending = await loadPendingPublication(params);
    if (!pending) return;
    const originatingTaskId = pending.completion?.taskId;
    try {
        return await completePendingPublication(params, redisClient, pending);
    } catch (error) {
        if (originatingTaskId && originatingTaskId !== params.taskId) await finalizeOriginatingTask(params, originatingTaskId, error as Error);
        throw error;
    }
}

/**
 * Source lookup, reconciliation, continuation creation and Git publication can all
 * fail during recovery. The job's error handler must already know the originating
 * comment, and the same task's retry must no longer sit in its earlier FAILED state,
 * or that comment never receives the recovery failure. Returns false when the
 * originating task was cancelled since the checkpoint was loaded: nothing of it may
 * be published, so the checkpoint is retired instead.
 */
async function resumeOriginatingTask(
    { state, context, job, stateManager }: ExecuteProcessingParams, record: ContinuationRecord, saved: PublicationCompletion,
): Promise<boolean> {
    const originalState = await stateManager.getTaskState(saved.taskId);
    if (originalState?.state === TaskStates.CANCELLED) {
        await retireCancelledCheckpoint(context, record, saved.taskId);
        return false;
    }
    Object.assign(state, {
        authorsText: saved.authorsText, unprocessedComments: saved.unprocessedComments,
        startingWorkComment: saved.startingWorkComment,
    });
    await createPRCommentTaskStateIfMissing({
        job: { ...job, id: saved.taskId, data: saved.jobData } as Job<CommentJobData>, taskId: saved.taskId,
        stateManager, preexistingState: originalState,
        modelName: saved.llm ?? null, correlatedLogger: context.correlatedLogger,
    });
    if (originalState?.state === TaskStates.FAILED) await stateManager.updateTaskState(saved.taskId, TaskStates.PROCESSING, {
        reason: 'Retrying publication completion for the originating task', isRetry: true,
    });
    return true;
}

async function completePendingPublication(
    params: PendingPublicationRecoveryParams, redisClient: Redis, pending: NonNullable<Awaited<ReturnType<typeof loadPendingPublication>>>,
): Promise<JobResult | undefined> {
    const { state, context, taskId, job, stateManager, lockKey, lockToken } = params;
    const octokit = state.octokit!;
    const saved = pending.completion;
    if (saved && !(await resumeOriginatingTask(params, pending.record, saved))) return;
    let publication: PullRequestPublication;
    try {
        publication = await preparePendingPublication(params, pending.record, saved?.taskId);
    } catch (error) {
        if (!(error instanceof RecoveryCancelledError)) throw error;
        // prepare() already discarded its worktree. The request continues as a fresh
        // one, so it must not inherit the cancelled task's comment, authors or session.
        await retireCancelledCheckpoint(context, state.publication?.continuation ?? pending.record, error.originatingTaskId);
        Object.assign(state, { publication: undefined, authorsText: '', unprocessedComments: [], startingWorkComment: null });
        return;
    }
    // Publication can update the saved commit hash; read the completion again.
    const completion = publication.pendingCompletion;
    if (!completion) return; // Legacy bundles can be published but have no completion inputs.
    state.claudeResult = completion.claudeResult;
    const originalJob = { ...job, id: completion.taskId, data: completion.jobData } as Job<CommentJobData>;
    const originalContext = { ...context, ...completion.jobData, publication };
    const result = await handlePostExecution({
        state, job: originalJob, taskId: completion.taskId, stateManager, context: originalContext,
        unprocessedReviewComments: completion.unprocessedReviewComments, llm: completion.llm,
        redisClient, prProcessingLockKey: lockKey, prProcessingLockToken: lockToken,
        recoveredCompletion: completion,
    }, completion.taskUrl);
    const stopped = await stopOriginalPRReviewCycle({
        ref: originalContext, continuation: publication.continuation, commandMode: originalJob.data.commandMode,
        ultrafix: Boolean(originalJob.data.ultrafixMeta), redis: redisClient, octokit,
    });
    if (!stopped) await handleUltrafixContinuation('fix', {
        job: originalJob, stateManager, taskId: completion.taskId, redisClient,
        repoOwner: originalContext.repoOwner, repoName: originalContext.repoName,
        pullRequestNumber: originalContext.pullRequestNumber, correlatedLogger: context.correlatedLogger,
        correlationId: originalContext.correlationId, declinedFindings: result.declinedFindings,
        unresolvedFindings: result.unresolvedFindings, publishedFixCommit: result.commitHash, blocked: result.blocked,
    });
    const completedIds = new Set(completion.instructionCommentIds);
    context.commentsToProcess = context.commentsToProcess.filter(comment => !completedIds.has(comment.id));
    if (taskId === completion.taskId && context.commentsToProcess.length > 0) {
        // Newly claimed comments need their own task after this retry completes.
        // cleanupJob schedules them from the pending list.
        await restorePendingComments(context.commentsToProcess, { ...context, redisClient });
        context.commentsToProcess = [];
    }
    if (taskId !== completion.taskId && (await stateManager.getTaskState(taskId))?.state === TaskStates.FAILED) {
        await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, {
            reason: 'Retrying request after publication recovery', isRetry: true,
        });
    }
    if (context.commentsToProcess.length === 0) {
        if (taskId !== completion.taskId && params.onUnrelatedCompletionWithDeferredInputs) {
            await publication.finishCompletion();
            params.onUnrelatedCompletionWithDeferredInputs();
            return;
        }
        if (taskId !== completion.taskId) await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
            reason: 'Recovered publication and completion of the originating task', commitHash: result.commitHash,
            historyMetadata: {
                recoveryOfTaskId: completion.taskId,
                notificationRecap: 'Recovered and published the pending follow-up result.',
            },
        });
        await publication.finishCompletion();
        return { status: result.partial ? 'partial' : 'complete', commit: result.commitHash,
            pullRequestNumber: context.pullRequestNumber, claudeResult: { success: completion.claudeResult.success } };
    }
    await publication.finishCompletion();
    // A new request continues on the recovered HEAD with only its remaining instructions.
    state.claudeResult = null;
    state.startingWorkComment = null;
    state.unprocessedComments = [];
    state.authorsText = '';
}
