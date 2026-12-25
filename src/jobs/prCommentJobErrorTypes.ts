import type { Logger } from 'pino';
import type { ClaudeCodeResponse, TaskStateExpectation, UnprocessedComment, WorkerStateManager, getAuthenticatedOctokit } from '@propr/core';
import type { FollowupHandoffRecord } from './followupHandoffStore.js';

export interface JobErrorOptions {
    publicationStatus?: string;
    /** A proven terminal disposition must not confer authority to resume on a queue retry. */
    terminalFailure?: {
        assertOwnership(): Promise<void>;
        lease: NonNullable<TaskStateExpectation['lease']>;
    };
    pullRequestNumber: number; repoOwner: string; repoName: string; authorsText: string;
    effectiveModel?: string | null; unprocessedComments: UnprocessedComment[];
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>> | null;
    startingWorkComment: { data: { id: number } } | null;
    claudeResult: ClaudeCodeResponse | null; correlationId: string;
    correlatedLogger: Logger; stateManager: WorkerStateManager; taskId: string;
    /** Complete in-memory claim to persist in a delayed retry payload. */
    retryComments?: UnprocessedComment[];
    /** Durable publication handoff whose marker the failure notice carries for restart reconciliation. */
    followupHandoff?: Pick<FollowupHandoffRecord, 'repository' | 'pull_request' | 'incarnation'> | null;
    /** Durably records the usage-limit retry's ownership of the claim before and after it is scheduled. */
    checkpointUsageLimitRetry?(stage: 'scheduling' | 'scheduled'): Promise<void>;
}
