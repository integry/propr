import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
// Values load on demand: only a job that claimed pending comments needs the queue.
import type { CommentJobData, issueQueue, UnprocessedComment } from '@propr/core';
import { applyPendingCommentCommandContext, pickUpPendingCommentsWithClaim, restorePendingComments } from './prPendingComments.js';

/**
 * Which pending comments a PR comment job may claim.
 *
 * A command a comment requested (/review, /fix, /validate, /ultrafix, /preview) belongs to the job queued for it.
 * Batching lets a job that has not started yet adopt newer commands ("latest command wins"), but two
 * cases must never merge another command into a batch:
 * - a comment whose command already has a live job (active, waiting, delayed, or interrupted and
 *   waiting for its retry), keyed by comment ID: that job processes it, so no other batch takes it;
 * - a command job resuming an interrupted attempt (a stalled or failed attempt's retry, or the
 *   replacement queued while the interrupted attempt's agent was still running): it runs as the
 *   same command. Pending comments carrying a command of their own go back to the list, with a
 *   job behind them, and run after it on their own.
 */

const EXCLUSIVE_COMMAND_MODES = new Set<CommentJobData['commandMode']>(['review', 'fix', 'validate', 'ultrafix', 'preview']);

/** The job runs a command a comment requested, not plain follow-up text. */
export function ownsExclusiveCommand(data: Pick<CommentJobData, 'commandMode' | 'ultrafixMeta'>): boolean {
    return EXCLUSIVE_COMMAND_MODES.has(data.commandMode) || !!data.ultrafixMeta;
}

/** A pending comment that asks for a command or a model of its own, rather than adding follow-up text. */
export function carriesCommand(comment: UnprocessedComment): boolean {
    return (!!comment.commandMode && comment.commandMode !== 'default') || comment.llmOverride !== undefined;
}

/** This attempt resumes an earlier, interrupted one of the same job or task. */
export function resumesInterruptedAttempt(job: Pick<Job<CommentJobData>, 'data'> & { stalledCounter?: number; attemptsMade?: number }): boolean {
    return (job.stalledCounter ?? 0) > 0 || (job.attemptsMade ?? 0) > 0
        || !!job.data.containerCollisionTaskId || (job.data.containerCollisionTaskIds?.length ?? 0) > 0;
}

/** The comment IDs a command job carries in its own data. */
export function commandJobCommentIds(data: CommentJobData): number[] {
    if (!ownsExclusiveCommand(data)) return [];
    return [data.commandCommentId, data.commentId, ...(data.comments ?? []).map(comment => comment.id)]
        .filter((id): id is number => typeof id === 'number');
}

type QueueReader = Pick<typeof issueQueue, 'getActive' | 'getWaiting' | 'getDelayed'>;

/** Comment IDs owned by live command jobs for this PR other than `job`. Undefined when the queue cannot be read. */
async function commentIdsOwnedByOtherCommandJobs(job: Job<CommentJobData>, queue: QueueReader): Promise<Set<number> | undefined> {
    let jobs: Job<CommentJobData>[];
    try {
        jobs = (await Promise.all([queue.getActive(), queue.getWaiting(), queue.getDelayed()])).flat() as Job<CommentJobData>[];
    } catch {
        return undefined;
    }
    const { repoOwner, repoName, pullRequestNumber } = job.data;
    return new Set(jobs
        .filter(other => other && other.id !== job.id && other.name === 'processPullRequestComment'
            && other.data?.repoOwner === repoOwner && other.data?.repoName === repoName && other.data?.pullRequestNumber === pullRequestNumber)
        .flatMap(other => commandJobCommentIds(other.data)));
}

export interface CommandOwnershipOptions {
    redisClient: Redis;
    correlatedLogger: Logger;
    queue?: QueueReader;
    /** Makes sure a job will claim comments handed back to the pending list. */
    ensureDrain?: (redisClient: Redis, data: CommentJobData, logger: Logger) => Promise<unknown>;
}

async function ensureDrainFor(redisClient: Redis, data: CommentJobData, correlatedLogger: Logger) {
    const { ensurePendingCommentDrain, getPendingPrCommentsKey, pendingCommentsRetainedUntil } = await import('@propr/core');
    const key = getPendingPrCommentsKey(data.repoOwner, data.repoName, data.pullRequestNumber);
    const pendingRetainedUntil = await pendingCommentsRetainedUntil(redisClient, key);
    await ensurePendingCommentDrain({ owner: data.repoOwner, repo: data.repoName, prNumber: data.pullRequestNumber, pendingRetainedUntil }, correlatedLogger as never);
}

/**
 * Applies the ownership rules above to a claimed batch, before its command context is resolved.
 * Comments another command job owns are dropped (that job has them); a resumed command job hands
 * other commands back to the pending list. The returned lists replace the claim's.
 */
export async function settlePendingCommandOwnership(
    job: Job<CommentJobData>,
    claim: { commentsToProcess: UnprocessedComment[]; pickedUpComments: UnprocessedComment[] },
    options: CommandOwnershipOptions,
): Promise<{ commentsToProcess: UnprocessedComment[]; pickedUpComments: UnprocessedComment[] }> {
    const { pickedUpComments } = claim;
    if (pickedUpComments.length === 0) return claim;
    const { redisClient, correlatedLogger } = options;
    const pickedIds = new Set(pickedUpComments.map(comment => comment.id));

    const ownedElsewhere = await commentIdsOwnedByOtherCommandJobs(job, options.queue ?? (await import('@propr/core')).issueQueue);
    if (!ownedElsewhere) correlatedLogger.warn({ pullRequestNumber: job.data.pullRequestNumber }, 'Could not read the queue to find comments other command jobs own; claiming the batch as is');
    const owned = pickedUpComments.filter(comment => ownedElsewhere?.has(comment.id));

    const keepsOwnCommand = ownsExclusiveCommand(job.data) && resumesInterruptedAttempt(job);
    const handedBack = keepsOwnCommand
        ? pickedUpComments.filter(comment => !ownedElsewhere?.has(comment.id) && carriesCommand(comment) && comment.id !== job.data.commandCommentId)
        : [];

    const excluded = new Set([...owned, ...handedBack].map(comment => comment.id));
    if (excluded.size === 0) return claim;
    if (owned.length > 0) {
        correlatedLogger.info({ pullRequestNumber: job.data.pullRequestNumber, commentIds: owned.map(comment => comment.id) },
            'Left pending comments to the command jobs that own them');
    }
    if (handedBack.length > 0) {
        await restorePendingComments(handedBack, { ...job.data, redisClient });
        correlatedLogger.info({ pullRequestNumber: job.data.pullRequestNumber, commandMode: job.data.commandMode, commentIds: handedBack.map(comment => comment.id) },
            'Resuming an interrupted command as the same command; newer command comments run on their own afterwards');
        try { await (options.ensureDrain ?? ensureDrainFor)(redisClient, job.data, correlatedLogger); }
        catch (error) {
            // This job's cleanup also looks at the pending list once it ends.
            correlatedLogger.warn({ error: (error as Error).message }, 'Could not queue a job for the command comments handed back');
        }
    }
    return {
        commentsToProcess: claim.commentsToProcess.filter(comment => !(pickedIds.has(comment.id) && excluded.has(comment.id))),
        pickedUpComments: pickedUpComments.filter(comment => !excluded.has(comment.id)),
    };
}

/**
 * Before a job waits or is replaced: its own command comment, if it claimed it from the pending
 * list, stays in its data instead of returning to the list, where another batch could take it.
 */
export function keepOwnCommandComment(data: CommentJobData, pickedUpComments: UnprocessedComment[]): { comments: UnprocessedComment[] | undefined; restore: UnprocessedComment[] } {
    const own = ownsExclusiveCommand(data) && data.commandCommentId !== undefined
        ? pickedUpComments.find(comment => comment.id === data.commandCommentId)
        : undefined;
    if (!own) return { comments: data.comments, restore: pickedUpComments };
    // A single-comment job keeps its own comment when it becomes a batch.
    const comments = data.comments ?? (data.commentId === undefined ? [] : [{ id: data.commentId, body: data.commentBody ?? '', author: data.commentAuthor ?? '', type: 'issue' as const }]);
    return {
        comments: comments.some(comment => comment.id === own.id) ? comments : [...comments, own],
        restore: pickedUpComments.filter(comment => comment !== own),
    };
}

type ClaimedBatch = { commentsToProcess: UnprocessedComment[]; pickedUpComments: UnprocessedComment[] };

/**
 * A PR comment job's batch: its own comments plus the pending ones it may claim under the rules
 * above, with the batch's command context applied to `job.data`. `prepare` may reshape the
 * settled batch (for example, deferring comments for another model) before that context is applied.
 */
export async function claimPRCommentBatch<T extends ClaimedBatch = ClaimedBatch>(
    job: Job<CommentJobData>,
    initialComments: UnprocessedComment[],
    options: CommandOwnershipOptions,
    prepare?: (batch: ClaimedBatch) => Promise<T>,
): Promise<T> {
    const { repoOwner, repoName, pullRequestNumber } = job.data;
    const { redisClient, correlatedLogger } = options;
    // A plugin command runs alone: its instruction and library additions are its own, never other comments'.
    // So does a preview: it commits nothing, so follow-up text it absorbed would be lost.
    const settled = job.data.pluginCommand || job.data.commandMode === 'preview'
        ? { commentsToProcess: initialComments, pickedUpComments: [] as UnprocessedComment[] }
        : await settlePendingCommandOwnership(job,
            await pickUpPendingCommentsWithClaim(initialComments, { repoOwner, repoName, pullRequestNumber, correlatedLogger, redisClient }), options);
    const batch = prepare ? await prepare(settled) : settled as T;
    applyPendingCommentCommandContext(job.data, batch.commentsToProcess, correlatedLogger);
    return batch;
}
