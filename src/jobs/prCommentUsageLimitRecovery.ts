import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import { issueQueue, type CommentJobData, type UnprocessedComment } from '@propr/core';
import { prepareAutomaticCiRetry, type OfferAutomaticCiRegistration, type ProveAutomaticCiHead } from './prCommentAutomaticCiRetry.js';

function retryContainsComments(
    retryJob: Job<CommentJobData>,
    comments: UnprocessedComment[],
): boolean {
    const storedCommentIds = new Set(retryJob.data.comments?.map(comment => comment.id) ?? []);
    return comments.every(comment => storedCommentIds.has(comment.id));
}

async function isDurableRetryOwner(
    retryJob: Job<CommentJobData> | undefined,
    currentJob: Job<CommentJobData>,
    comments: UnprocessedComment[],
): Promise<boolean> {
    if (!retryJob) return false;
    if (retryJob.id !== undefined && String(retryJob.id) === String(currentJob.id)) return false;
    if (!retryContainsComments(retryJob, comments)) return false;
    if (typeof retryJob.getState !== 'function') return true;
    const state = await retryJob.getState();
    return state !== 'completed' && state !== 'failed' && state !== 'unknown';
}

function buildRetryFallbackJobId(
    baseJobId: string,
    job: Job<CommentJobData>,
    comments: UnprocessedComment[],
): string {
    const fingerprint = createHash('sha256')
        .update(JSON.stringify({
            sourceJobId: job.id ?? job.data.correlationId,
            commentIds: comments.map(comment => comment.id).sort((a, b) => a - b),
        }))
        .digest('hex')
        .slice(0, 16);
    return `${baseJobId}-${fingerprint}`;
}

interface RetryTiming {
    delay: number;
    effectiveModel?: string | null;
    offerRegistration?: OfferAutomaticCiRegistration;
    proveHead?: ProveAutomaticCiHead;
}

async function schedulePrimaryRetry(job: Job<CommentJobData>, data: CommentJobData, attemptJobId: string,
    { delay, effectiveModel, offerRegistration, proveHead }: RetryTiming): Promise<string | undefined> {
    const plannedWakeAt = Date.now() + delay;
    const overlay = typeof effectiveModel === 'string' && effectiveModel === data.llm && offerRegistration && proveHead
        ? await prepareAutomaticCiRetry(job, data, attemptJobId, { delay, proveHead }) : undefined;
    const initialData = overlay ? { ...data, automaticCiCooldown: overlay.marker } : data;
    const queued = await issueQueue.add(job.name, initialData, {
        jobId: attemptJobId,
        delay: overlay ? Math.max(0, plannedWakeAt - Date.now()) : delay,
    });
    const id = String(queued.id ?? attemptJobId);
    const persisted = await issueQueue.getJob(id) as Job<CommentJobData> | undefined;
    if (!await isDurableRetryOwner(persisted, job, data.comments ?? [])) return;
    if (overlay && id === attemptJobId) offerRegistration?.(overlay.register);
    return id;
}

function cleanRetryData(job: Job<CommentJobData>, comments: UnprocessedComment[]): CommentJobData {
    const retryJobData = { ...job.data };
    delete retryJobData.prProcessingLockToken;
    delete retryJobData.prLockWaitAttempts;
    delete retryJobData.predecessorWaitAttempts;
    // Any other queue ID starts a fresh ordinary retry, not a second owner of this collector.
    delete retryJobData.automaticCiCooldown;
    // The retry runs under a new task ID; it continues this attempt's spend cap budget.
    const costBudgetTaskIds = [...new Set([...(job.data.costBudgetTaskIds ?? []), ...(job.id !== undefined ? [String(job.id)] : [])])];
    return { ...retryJobData, comments, ...(costBudgetTaskIds.length ? { costBudgetTaskIds } : {}) };
}

/** Give a usage-limit claim a queued owner even when BullMQ returns a duplicate ID. */
export async function schedulePRCommentUsageLimitRetry(
    job: Job<CommentJobData>,
    comments: UnprocessedComment[],
    baseJobId: string,
    delayOrTiming: number | RetryTiming,
): Promise<string> {
    // Queue IDs also identify terminal worker state. Deduplicate within the
    // source attempt without inheriting cancellation from an earlier request or
    // a removed retry in the same request (which shares its correlation ID).
    const attempt = createHash('sha256')
        .update(JSON.stringify({ correlationId: job.data.correlationId, sourceJobId: job.id }))
        .digest('hex').slice(0, 16);
    const attemptJobId = `${baseJobId}-${attempt}`;
    const timing = typeof delayOrTiming === 'number' ? { delay: delayOrTiming } : delayOrTiming;
    const { delay } = timing;
    const retryData = cleanRetryData(job, comments);
    const primary = await schedulePrimaryRetry(job, retryData, attemptJobId, timing);
    if (primary) return primary;

    // A duplicate add may not persist the attempted payload. Give this claim a
    // distinct, stable owner rather than silently dropping data.
    const fallbackJobId = buildRetryFallbackJobId(attemptJobId, job, comments);
    const fallbackRetry = await issueQueue.add(job.name, retryData, {
        jobId: fallbackJobId,
        delay,
    }) as Job<CommentJobData>;
    const persistedFallbackRetry = await issueQueue.getJob(String(fallbackRetry.id ?? fallbackJobId)) as Job<CommentJobData> | undefined;
    if (await isDurableRetryOwner(persistedFallbackRetry, job, comments)) {
        return String(persistedFallbackRetry?.id ?? fallbackJobId);
    }
    // A BullMQ-retried source can outlive both earlier owners. Replace only a
    // verified terminal owner, while keeping live handoffs stable across attempts.
    let previous = persistedFallbackRetry;
    for (let generation = 0; generation <= (job.attemptsMade ?? 0); generation++) {
        if (!previous || !['completed', 'failed'].includes(await previous.getState())) break;
        const retryAttempt = createHash('sha256').update(JSON.stringify({ fallbackJobId, generation })).digest('hex').slice(0, 16);
        const replacementId = `${attemptJobId}-${retryAttempt}`;
        const replacement = await issueQueue.add(job.name, retryData, { jobId: replacementId, delay });
        const persisted = await issueQueue.getJob(String(replacement.id ?? replacementId)) as Job<CommentJobData> | undefined;
        if (await isDurableRetryOwner(persisted, job, comments)) return String(persisted?.id ?? replacementId);
        previous = persisted;
    }
    throw new Error(`Unable to persist usage-limit retry comments in job ${fallbackJobId}`);
}
