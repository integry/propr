import { formatTaskTerminalReason } from '@propr/shared';
import type { JobResult } from '@propr/core';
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
