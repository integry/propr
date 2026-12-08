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

/** The model the queued job was enqueued with by /use or /switch, if any, with the comment that asked for it. */
function queuedJobModelOverride(jobData: CommentJobData): ModelOverrideRequest | undefined {
    const model = jobData.llmOverride
        || ((jobData.commandMode === 'use' || jobData.commandMode === 'switch') && jobData.commandCommentId !== undefined
            ? jobData.requestedModels?.[0] ?? jobData.llm ?? undefined
            : undefined);
    return model ? { model, commentId: jobData.commandCommentId } : undefined;
}

/** A /use or /switch model and the comment that asked for it. */
export interface ModelOverrideRequest {
    model: string;
    /** The requesting comment; absent only for a job that does not record it. */
    commentId?: number;
}

/**
 * The model the surviving requests ask for. A request whose comment was deleted
 * or already processed no longer chooses the model for the comments that remain.
 */
export function selectSurvivingModelOverride(requests: ModelOverrideRequest[], survivingComments: Pick<UnprocessedComment, 'id'>[]): string | undefined {
    const survivingIds = new Set(survivingComments.map(comment => comment.id));
    return requests.find(request => request.commentId === undefined || survivingIds.has(request.commentId))?.model;
}

export interface ModelOverridePartition {
    /** Comments this run handles: every one of them asks for the same model (or none). */
    commentsToProcess: UnprocessedComment[];
    /** Comments that ask for a different /use or /switch model, left for a later run. */
    deferredComments: UnprocessedComment[];
    /** The model this run's comments asked for, if any. */
    modelOverride?: string;
    /** Every request for modelOverride in this run, in priority order, each with its comment. */
    modelOverrideRequests: ModelOverrideRequest[];
}

function requestsFor(model: string | undefined, queued: ModelOverrideRequest | undefined, comments: UnprocessedComment[]): ModelOverrideRequest[] {
    if (!model) return [];
    return [
        ...(queued?.model === model ? [queued] : []),
        ...comments.filter(comment => comment.llmOverride === model).map(comment => ({ model, commentId: comment.id })),
    ];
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
    const queued = queuedJobModelOverride(jobData);
    let modelOverride = queued?.model;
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
    if (splitIndex < 0) return { commentsToProcess, deferredComments: [], modelOverride, modelOverrideRequests: requestsFor(modelOverride, queued, commentsToProcess) };
    const kept = commentsToProcess.slice(0, splitIndex);
    const rest = commentsToProcess.slice(splitIndex);
    // The job's own comments stay with it even if they trail a deferred one.
    const processed = [...kept, ...rest.filter(comment => !pickedUpIds.has(comment.id))];
    return {
        commentsToProcess: processed,
        deferredComments: rest.filter(comment => pickedUpIds.has(comment.id)),
        modelOverride,
        modelOverrideRequests: requestsFor(modelOverride, queued, processed),
    };
}
