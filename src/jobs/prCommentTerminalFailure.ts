import { usageLimitRetry } from '@propr/core/usage-limits';
import { TaskStates, type CommentJobData, type JobResult } from '@propr/core';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { nonRetryableRepositoryWorkflowError } from './repositoryWorkflow.js';
import { WorkflowPublicationDeniedError } from './workflowPublicationDenied.js';

/** A permanent permission denial finishes its owned loop instead of rerunning the agent. */
export async function settlePrCommentJobFailure(job: Job<CommentJobData>, error: Error,
    cancelledState: { state: string; terminalReason?: string } | null,
    { redisClient, correlatedLogger }: { redisClient: Redis; correlatedLogger: Logger }): Promise<JobResult> {
    const { pullRequestNumber } = job.data;
    if (cancelledState?.state === TaskStates.CANCELLED) return { status: 'cancelled', reason: cancelledState.terminalReason };
    if (error.message?.includes('aborted by user')) return { status: 'cancelled', reason: 'cancelled_by_user' };
    if (error instanceof WorkflowPublicationDeniedError) {
        if (job.data.ultrafixMeta) {
            try {
                await (await import('./ultrafixPinFailure.js')).finishUnavailablePin(job, redisClient, correlatedLogger, error.message);
            } catch (stopError) {
                correlatedLogger.error({ error: (stopError as Error).message }, 'Could not publish the blocked UltraFix terminal status; publication remains refused');
            }
        }
        return { status: 'failed', reason: error.message, pullRequestNumber };
    }
    if (!usageLimitRetry(error, true)) throw nonRetryableRepositoryWorkflowError(error);
    return { status: 'requeued', reason: 'usage_limit' };
}
