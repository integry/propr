import { randomUUID } from 'node:crypto';
import { redactSecrets, resolveAgentTerminationReason, sanitizeAgentReport, type CommitResult, type IssuePublicationCheckpoint } from '@propr/core';
import { PR_BODY_MAX_LENGTH } from '@propr/shared';
import { IssuePublicationCreateUncertain } from './issuePublicationCreateError.js';
import type { PostProcessingStep } from './postProcessingStep.js';
import type { PostProcessingResult } from './issueJobHelpers.js';
import type { PostProcessOptions } from './issueJobPostProcessing.js';

type Pending = Omit<IssuePublicationCheckpoint, 'retryAt'>;
type Prepared = { title: string; body: string; baseBranch: string };

export function makeIssuePublicationCheckpoint(
    options: PostProcessOptions, commitResult: CommitResult, save: (checkpoint: Pending) => void,
): ((request: Prepared) => Promise<IssuePublicationCheckpoint>) | undefined {
    const { taskId, issueRef, worktreeInfo, PR_LABEL, AI_PROCESSING_TAG, repoValidation, claudeResult, retainIssuePublication } = options;
    if (!taskId || !retainIssuePublication) return undefined;
    return async request => {
        const marker = `<!-- propr-issue-publication:${randomUUID()} -->`;
        const body = `${request.body.slice(0, PR_BODY_MAX_LENGTH - marker.length - 2)}\n\n${marker}`;
        const checkpoint = {
            taskId,
            repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
            issueNumber: issueRef.number,
            triggeringLabel: issueRef.triggeringLabel ?? AI_PROCESSING_TAG.replace(/-processing$/u, ''),
            prLabel: PR_LABEL,
            branch: worktreeInfo.branchName,
            baseBranch: request.baseBranch,
            defaultBranch: repoValidation.repoData?.defaultBranch,
            commit: {
                commitHash: commitResult.commitHash,
                commitMessage: redactSecrets(commitResult.commitMessage),
            },
            outcome: {
                success: claudeResult.success,
                summary: sanitizeAgentReport(claudeResult.summary ?? '').slice(0, 8_000) || null,
                terminationReason: resolveAgentTerminationReason(claudeResult),
            },
            request: { title: request.title, body, marker },
            // A crash before any response or catch can still recover only through one reserved replay.
            unboundCreateRecovery: 'initial_unbound' as const,
        };
        const retained = { ...checkpoint, retryAt: 0 };
        save(checkpoint);
        await persistIssuePublication(retainIssuePublication, retained);
        return retained;
    };
}

/** Local publication bookkeeping failed after a GitHub create could land. */
export class IssuePublicationRetryRequired extends Error {
    readonly retryAt = Date.now() + 60_000;

    constructor(cause: unknown) {
        super('Temporary publication bookkeeping failure', { cause });
    }
}

export async function persistIssuePublication(
    retain: (saved: IssuePublicationCheckpoint) => Promise<void>, saved: IssuePublicationCheckpoint,
): Promise<void> {
    try { await retain(saved); } catch (error) { throw new IssuePublicationRetryRequired(error); }
}

export function protectCheckpointedResult(result: PostProcessingResult, checkpointed: boolean): PostProcessingResult {
    return checkpointed ? { ...result, noUncheckedPrRecovery: true } : result;
}

export async function publicationCheckpointAfterDeferral(
    step: PostProcessingStep | undefined, pending: Pending | undefined, error: unknown,
): Promise<IssuePublicationCheckpoint | undefined> {
    if (step !== 'pull_request' || !pending) return undefined;
    if (error instanceof IssuePublicationCreateUncertain && !pending.pullRequestNumber) {
        return { ...pending, retryAt: error.retryAt, unboundCreateRecovery: 'retry_once' };
    }
    const { GitHubRateLimitError } = await import('@propr/core');
    if (error instanceof IssuePublicationRetryRequired || (GitHubRateLimitError && error instanceof GitHubRateLimitError)) {
        return { ...pending, retryAt: error.retryAt };
    }
    return undefined;
}
