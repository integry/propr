import { formatTaskTerminalReason } from '@propr/shared';
import { TaskStates, isBookkeepingCancellation, excludeWithdrawnIssue, type JobResult } from '@propr/core';
import { ensureProcessingLabel, type getAuthenticatedClient } from './index.js';
import { repositoryWorkflowHistoryMetadata } from '../repositoryWorkflow.js';
import type { CurrentIssueData, JobContext } from './types.js';

/** Stop locally, before cancellation cleanup or any label writes. */
export async function skipLateClaim(context: JobContext, current: CurrentIssueData): Promise<JobResult | undefined> {
  if (!context.processingLabelPending) return;
  const { initialProcessingMarker } = await import('@propr/core');
  const { issueRef, taskId, stateManager, correlatedLogger } = context;
  const marker = initialProcessingMarker({ ...issueRef }, current.data.labels);
  if (!marker) return;
  correlatedLogger.info({ taskId, issueNumber: issueRef.number, marker }, 'Issue claimed during admission; leaving the existing label untouched');
  const terminalReason = 'skipped_issue_processing';
  await stateManager.markTaskCancelled(taskId, 'system', { terminalReason, reason: formatTaskTerminalReason(terminalReason) });
  return { status: 'skipped', reason: 'issue_already_processing', issueNumber: issueRef.number };
}

export function preClaimScope(context: JobContext): { releaseProcessingFor?: string[] } {
  return context.processingLabelPending ? { releaseProcessingFor: [] } : {};
}

export async function startIssueProcessing(
  context: JobContext, currentLabels: string[], octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>,
): Promise<JobResult | void> {
  const { taskId, stateManager, issueRef, AI_PRIMARY_TAG } = context;
  const running = await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, {
    reason: 'Starting issue processing', historyMetadata: repositoryWorkflowHistoryMetadata(context.repositoryWorkflow),
  });
  if (running?.state === TaskStates.CANCELLED && !isBookkeepingCancellation(running)) {
    return { status: 'cancelled', reason: running.terminalReason };
  }
  const stopped = await ensureProcessingLabel(currentLabels, context, octokit);
  if (!stopped) return;
  if (stopped.reason === 'cancelled_label_removed' || stopped.reason === 'cancelled_issue_closed') {
    // The original withdrawal could not release a still-unconfirmed write.
    await excludeWithdrawnIssue({ ...issueRef, kind: 'issue', triggeringLabel: AI_PRIMARY_TAG }, stopped.reason, taskId);
  }
  return stopped;
}


// A provider-quota retry still runs the agent; publication-only retries bypass this path.
export async function restoreIssueRateLimitLabels(
  context: JobContext, currentLabels: string[], octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>, retry?: boolean,
): Promise<string[]> {
  if (!retry) return currentLabels;
  const { jobId, issueRef, correlatedLogger, AI_WAITING_TAG, AI_PROCESSING_TAG } = context;
  correlatedLogger.info({ jobId, issueNumber: issueRef.number }, 'Resuming from rate limit retry - swapping labels');
  const target = { octokit, owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number, logger: correlatedLogger };
  try {
    const { safeAddLabel, safeRemoveLabel } = await import('@propr/core');
    await safeRemoveLabel(target, AI_WAITING_TAG);
    await safeAddLabel(target, AI_PROCESSING_TAG);
    return [...currentLabels.filter(label => label !== AI_WAITING_TAG), AI_PROCESSING_TAG];
  } catch (labelError) {
    correlatedLogger.warn({ error: (labelError as Error).message }, 'Failed to swap labels on rate limit retry');
    return currentLabels;
  }
}
