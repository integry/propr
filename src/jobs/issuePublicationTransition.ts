import type { Job } from 'bullmq';
import type { ClaudeCodeResponse, IssueJobData, IssuePublicationCheckpoint, JobResult, WorktreeInfo } from '@propr/core';
import type { JobContext } from './issueJob/types.js';

/** The pushed branch is the recovery source. The old worktree always exits,
 * and the generic final validator must not create another PR on this attempt. */
export async function finishPublicationDeferral(input: {
    job: Job<IssueJobData>; context: JobContext; issuePublication: IssuePublicationCheckpoint;
    worktreeInfo?: WorktreeInfo; localRepoPath?: string; claudeResult: ClaudeCodeResponse | null;
}): Promise<JobResult> {
    const { job, context, issuePublication, worktreeInfo, localRepoPath, claudeResult } = input;
    const { deferIssuePublication } = await import('./issuePublication.js');
    try {
        return await deferIssuePublication(job, context, issuePublication);
    } finally {
        const { cleanupWorktreeIfExists } = await import('./issueJobPostProcessing.js');
        await cleanupWorktreeIfExists({
            retainReservedWorktree: !!context.lifecycle?.worktreeAuthority, worktreeInfo, localRepoPath: localRepoPath || '', claudeResult, postProcessingResult: null,
            jobId: context.jobId, issueRef: context.issueRef, correlatedLogger: context.correlatedLogger,
        });
    }
}
