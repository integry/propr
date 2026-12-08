import type { Logger } from 'pino';
import type { CommentJobData, UnprocessedComment } from '@propr/core';

interface CommentChronology {
    id: number;
    createdAt?: string;
    type?: UnprocessedComment['type'];
}

interface ModelOverride extends CommentChronology {
    commandMode?: UnprocessedComment['commandMode'];
    llmOverride?: string | null;
}

interface PendingCommandContext {
    queuedCommandChronology?: CommentChronology;
    latestCommandComment?: UnprocessedComment;
    latestPendingOverrideComment?: UnprocessedComment;
}

type CommentChronologyComparator = (left: CommentChronology, right: CommentChronology) => number;

function compareCommentTypes(left: CommentChronology['type'], right: CommentChronology['type']): number {
    if (left === right) return 0;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    return left === 'issue' ? -1 : 1;
}

function compareCommentChronology(left: CommentChronology, right: CommentChronology, useCreatedAt: boolean): number {
    if (useCreatedAt && left.createdAt !== undefined && right.createdAt !== undefined) {
        const createdAtOrder = left.createdAt.localeCompare(right.createdAt);
        if (createdAtOrder !== 0) return createdAtOrder;

        const typeOrder = compareCommentTypes(left.type, right.type);
        if (typeOrder !== 0) return typeOrder;
    }

    const idOrder = left.id - right.id;
    return idOrder !== 0 || useCreatedAt
        ? idOrder
        : compareCommentTypes(left.type, right.type);
}

function findLatestComment<T extends CommentChronology>(
    comments: T[],
    predicate: (comment: T) => boolean,
    compareChronology: CommentChronologyComparator,
): T | undefined {
    return comments.reduce<T | undefined>((latest, comment) => {
        if (!predicate(comment)) return latest;
        return !latest || compareChronology(comment, latest) > 0 ? comment : latest;
    }, undefined);
}

function getQueuedCommandChronologyCandidates(jobData: CommentJobData): CommentChronology[] {
    if (!jobData.commandMode || jobData.commandMode === 'default') return [];

    if (jobData.commandCommentId !== undefined) {
        const ownerComment = jobData.comments?.find(comment =>
            comment.id === jobData.commandCommentId
            && (jobData.commandCommentType === undefined || comment.type === jobData.commandCommentType));
        return [{
            id: jobData.commandCommentId,
            createdAt: jobData.commandCommentCreatedAt ?? ownerComment?.createdAt,
            type: jobData.commandCommentType ?? ownerComment?.type,
        }];
    }

    return jobData.comments
        ?? (jobData.commentId === undefined
            ? []
            : [{ id: jobData.commentId }]);
}

function resolvePendingCommandContext(jobData: CommentJobData, commentsToProcess: UnprocessedComment[]): PendingCommandContext {
    const queuedCommandCandidates = getQueuedCommandChronologyCandidates(jobData);
    const pendingChronologyRecords = commentsToProcess.filter(comment =>
        (!!comment.commandMode && comment.commandMode !== 'default')
        || comment.llmOverride !== undefined);
    const useCreatedAt = [...queuedCommandCandidates, ...pendingChronologyRecords]
        .every(comment => comment.createdAt !== undefined);
    const compareChronology: CommentChronologyComparator = (left, right) =>
        compareCommentChronology(left, right, useCreatedAt);
    const queuedCommandChronology = findLatestComment(
        queuedCommandCandidates,
        () => true,
        compareChronology,
    );
    const isNewerThanQueuedCommand = (comment: UnprocessedComment): boolean =>
        queuedCommandChronology === undefined
        || compareChronology(comment, queuedCommandChronology) > 0;
    const latestCommandComment = findLatestComment(
        commentsToProcess,
        comment => !!comment.commandMode
            && comment.commandMode !== 'default'
            && isNewerThanQueuedCommand(comment),
        compareChronology,
    );
    const latestPendingOverrideComment = findLatestComment(
        commentsToProcess,
        comment => comment.llmOverride !== undefined
            && isNewerThanQueuedCommand(comment),
        compareChronology,
    );
    return { queuedCommandChronology, latestCommandComment, latestPendingOverrideComment };
}

function getQueuedOverride(jobData: CommentJobData, queuedCommandChronology: CommentChronology | undefined): ModelOverride | undefined {
    return (
        queuedCommandChronology !== undefined
        && jobData.commandMode === 'use'
        && (jobData.requestedModels?.[0] ?? jobData.llm)
    ) ? {
        ...queuedCommandChronology,
        commandMode: 'use',
        llmOverride: jobData.requestedModels?.[0] ?? jobData.llm,
    } : undefined;
}

function applyCommandComment(jobData: CommentJobData, comment: UnprocessedComment): void {
    jobData.commandMeta = comment.commandMeta;
    jobData.commandMode = comment.commandMode;
    jobData.requestedModels = comment.requestedModels;
    jobData.commandInstructions = comment.commandInstructions;
    jobData.commandCommentId = comment.id;
    jobData.commandCommentCreatedAt = comment.createdAt;
    jobData.commandCommentType = comment.type;
    jobData.ultrafixMeta = comment.ultrafixMeta;
}

function applyModelOverride(jobData: CommentJobData, latestCommandComment: UnprocessedComment | undefined, latestOverrideComment: ModelOverride | undefined): void {
    if (latestOverrideComment?.llmOverride !== undefined) {
        jobData.llm = latestOverrideComment.llmOverride;
        // An explicit /use or /switch model beats the pull request's model label.
        if (latestOverrideComment.llmOverride) jobData.llmOverride = latestOverrideComment.llmOverride;
    }
    if (
        latestCommandComment?.commandMode === 'review'
        && !latestCommandComment.requestedModels?.length
        && latestOverrideComment?.commandMode === 'use'
        && latestOverrideComment.llmOverride
    ) {
        jobData.requestedModels = [latestOverrideComment.llmOverride];
    }
}

export function applyPendingCommentCommandContext(jobData: CommentJobData, commentsToProcess: UnprocessedComment[], correlatedLogger: Logger): void {
    const {
        queuedCommandChronology,
        latestCommandComment,
        latestPendingOverrideComment,
    } = resolvePendingCommandContext(jobData, commentsToProcess);

    if (!latestCommandComment && !latestPendingOverrideComment) return;

    const latestOverrideComment: ModelOverride | undefined = latestPendingOverrideComment
        ?? getQueuedOverride(jobData, queuedCommandChronology);
    if (latestCommandComment) applyCommandComment(jobData, latestCommandComment);
    applyModelOverride(jobData, latestCommandComment, latestOverrideComment);

    correlatedLogger.info({
        commandMode: jobData.commandMode,
        requestedModels: jobData.requestedModels,
        llmOverride: latestOverrideComment?.llmOverride,
        commandCommentId: latestCommandComment?.id,
        commandCommentCreatedAt: latestCommandComment?.createdAt,
        queuedCommandCommentId: queuedCommandChronology?.id,
        queuedCommandCommentCreatedAt: queuedCommandChronology?.createdAt,
        overrideCommentId: latestOverrideComment?.id,
    }, 'Applied command context from pending batched comment');
}

/** The model the queued job was enqueued with by /use or /switch, if any. */
function queuedJobModelOverride(jobData: CommentJobData): string | undefined {
    if (jobData.llmOverride) return jobData.llmOverride;
    if ((jobData.commandMode === 'use' || jobData.commandMode === 'switch') && jobData.commandCommentId !== undefined) {
        return jobData.requestedModels?.[0] ?? jobData.llm ?? undefined;
    }
    return undefined;
}

export interface ModelOverridePartition {
    /** Comments this run handles: every one of them asks for the same model (or none). */
    commentsToProcess: UnprocessedComment[];
    /** Comments that ask for a different /use or /switch model, left for a later run. */
    deferredComments: UnprocessedComment[];
    /** The model this run's comments asked for, if any. */
    modelOverride?: string;
}

/**
 * One agent run serves one model. When a batch holds comments that ask for
 * different /use or /switch models, the run keeps the first model asked for
 * (the queued command's, then the batch's in arrival order) and defers the
 * first comment asking for another model, with every comment after it, to a
 * later run, instead of running them all on a single model.
 */
export function partitionCommentsByModelOverride(
    jobData: CommentJobData,
    commentsToProcess: UnprocessedComment[],
    pickedUpComments: UnprocessedComment[],
): ModelOverridePartition {
    const pickedUpIds = new Set(pickedUpComments.map(comment => comment.id));
    let modelOverride = queuedJobModelOverride(jobData);
    let splitIndex = -1;
    for (let index = 0; index < commentsToProcess.length; index++) {
        const comment = commentsToProcess[index];
        const requested = comment.llmOverride || undefined;
        if (!requested) continue;
        if (modelOverride === undefined) {
            modelOverride = requested;
            continue;
        }
        // Only comments claimed from the pending list can be handed back to it.
        if (requested !== modelOverride && pickedUpIds.has(comment.id)) {
            splitIndex = index;
            break;
        }
    }
    if (splitIndex < 0) return { commentsToProcess, deferredComments: [], modelOverride };
    const kept = commentsToProcess.slice(0, splitIndex);
    const rest = commentsToProcess.slice(splitIndex);
    // The job's own comments stay with it even if they trail a deferred one.
    return {
        commentsToProcess: [...kept, ...rest.filter(comment => !pickedUpIds.has(comment.id))],
        deferredComments: rest.filter(comment => pickedUpIds.has(comment.id)),
        modelOverride,
    };
}
