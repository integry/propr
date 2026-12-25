import type { Job } from 'bullmq';
import {
    logger,
    type CommentJobData,
    type JobResult,
    type WorkerStateManager,
} from '@propr/core';
import type { MainJobData, MainWorker } from '../workerFactory.js';
import {
    finalizeCompletedPRCommentTask,
    finalizeFailedPRCommentTask,
    type PRCommentTaskFinalizationResult,
} from './prCommentTaskFinalizer.js';
import { scheduleAutomaticPRCommentRetry } from './prCommentAutomaticRetry.js';
import { PRCommentAdmissionError } from './prCommentModelAdmissionError.js';
import { postUnstartedPRCommentFailure } from './prCommentUnstartedFailure.js';

const FAILURE_STATE_ATTEMPTS = 3;

export interface PRCommentTaskStateFinalizers {
    close(): Promise<void>;
}

async function waitForFailureStateRetry(attempt: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 10 * (2 ** attempt)));
}

async function readFailedJobState(job: Job<MainJobData>): Promise<string> {
    for (let attempt = 0; attempt < FAILURE_STATE_ATTEMPTS; attempt++) {
        try {
            return await job.getState();
        } catch (error) {
            if (attempt === FAILURE_STATE_ATTEMPTS - 1) throw error;
            await waitForFailureStateRetry(attempt);
        }
    }
    return 'unknown';
}

export interface PRCommentTaskStateFinalizerOptions {
    /**
     * Runs once a job's attempts are exhausted, e.g. so a failed Ultrafix step's loop is not stranded.
     * `reportedOnPullRequest` suppresses the "could not start" comment (an Ultrafix loop waiting
     * for disk space posts its own single notice instead of one refusal per attempt).
     */
    onExhaustedFailure?: (job: Job<MainJobData>, error: Error) => Promise<{ reportedOnPullRequest?: boolean } | void>;
}

export function attachPRCommentTaskStateFinalizers(
    worker: MainWorker,
    stateManager: WorkerStateManager,
    options: PRCommentTaskStateFinalizerOptions = {},
): PRCommentTaskStateFinalizers {
    const pending = new Set<Promise<void>>();
    let closed = false;

    const track = (operation: Promise<PRCommentTaskFinalizationResult>, taskId: string): void => {
        const tracked = operation
            .then(result => {
                if (result.outcome === 'finalized') {
                    logger.info({ taskId }, 'Finalized PR comment task from BullMQ job state');
                } else if (result.outcome === 'partial_publication') {
                    logger.error({ taskId, publication: result.publication },
                        'Finalized PR comment task in Redis with incomplete publication');
                } else if (result.outcome === 'task_missing') {
                    logger.warn({ taskId }, 'Could not finalize PR comment task because its state is missing: the job never started');
                } else if (result.outcome === 'retry_scheduled') {
                    logger.info({ taskId }, 'PR comment task is waiting for its automatic retry');
                } else if (result.outcome === 'retry_pending') {
                    logger.debug({ taskId }, 'PR comment job failure is retryable; task was not finalized');
                } else if (result.outcome === 'owned_by_review_processor') {
                    logger.debug({ taskId }, 'Review processor owns finalization; completion receipt will not settle the task');
                } else if (result.outcome === 'owned_by_followup_handoff') {
                    logger.debug({ taskId }, 'Follow-up handoff owner must finalize the task; relinquished delivery will not settle it');
                } else {
                    logger.debug({ taskId }, 'PR comment task was already terminal during finalization');
                }
            })
            .catch(error => {
                logger.error({ taskId, error: (error as Error).message }, 'Failed to finalize PR comment task state');
            })
            .finally(() => pending.delete(tracked));
        pending.add(tracked);
    };

    const onCompleted = (job: Job<MainJobData>, result: JobResult): void => {
        if (job.name !== 'processPullRequestComment' || !job.id) return;
        track(finalizeCompletedPRCommentTask(job.id, result, stateManager), job.id);
    };

    const onFailed = (job: Job<MainJobData> | undefined, error: Error): void => {
        if (job?.name !== 'processPullRequestComment' || !job.id) return;
        const taskId = job.id;
        const finalizeIfExhausted = async (): Promise<PRCommentTaskFinalizationResult> => {
            const jobState = await readFailedJobState(job);
            if (jobState !== 'failed') {
                // BullMQ counted the attempt and queued its retry: the task waits for it, not finished.
                const retry = await scheduleAutomaticPRCommentRetry(job, jobState, stateManager);
                return retry === 'scheduled'
                    ? { outcome: 'retry_scheduled', stateChanged: true }
                    : { outcome: 'retry_pending', stateChanged: false };
            }
            let reportedOnPullRequest = false;
            try {
                reportedOnPullRequest = (await options.onExhaustedFailure?.(job, error))?.reportedOnPullRequest === true;
            } catch (hookError) {
                logger.warn({ taskId, error: (hookError as Error).message }, 'Failed to record follow-up for exhausted PR comment job');
            }
            const result = await finalizeFailedPRCommentTask(taskId, error, stateManager);
            // No task means the processor never ran (worktree admission refused the job, for
            // instance), so its own failure handling never told GitHub; this does.
            // Intake may have recorded the task before model admission rejected it: it still needs a receipt.
            const unstartedAdmissionFailed = error instanceof PRCommentAdmissionError && result.stateChanged;
            if ((result.outcome === 'task_missing' || unstartedAdmissionFailed) && !reportedOnPullRequest) {
                await postUnstartedPRCommentFailure(job as Job<CommentJobData>, error);
            }
            return result;
        };
        track(finalizeIfExhausted(), taskId);
    };

    worker.on('completed', onCompleted);
    worker.on('failed', onFailed);

    return {
        async close(): Promise<void> {
            if (closed) return;
            closed = true;
            worker.off('completed', onCompleted);
            worker.off('failed', onFailed);
            if (pending.size === 0) return;
            await Promise.allSettled([...pending]);
        },
    };
}
