/**
 * Task completion functions for GitHub issue job.
 */

import type { Logger } from 'pino';
import {
  db,
  findPlanIssueByRepoAndNumber,
  PlanIssueStatus,
  updatePlanIssueStatus,
  resolveAgentTerminationReason,
  ErrorCategories,
  formatPushFailureMessage
} from '@propr/core';
import { agentFailureLine, taskTerminalReasonForAgentTermination } from '@propr/shared';
import type { CommitResult, ClaudeCodeResponse } from '@propr/core';
import type { PostProcessingResult } from '../issueJobHelpers.js';
import type { TaskCompletionParams } from './types.js';
import { buildWorkNotificationRecap, fullNotificationSummary } from '../notificationRecap.js';
import { completeProviderReplacement } from '../providerReplacement.js';
import { blockedRunRecap } from '../blockedRunText.js';
import { describePostProcessingStepFailure } from '../postProcessingStep.js';

export function getTaskCompletionStatus(claudeResult: ClaudeCodeResponse | null, postProcessingResult: PostProcessingResult | null): string {
  // The agent reported a blocker (`on_blocker: report`): a terminal, non-retryable outcome with nothing published.
  if (postProcessingResult?.blocked && claudeResult?.success) return 'blocked';
  if (postProcessingResult?.pr && (postProcessingResult.publicationHold || (claudeResult && resolveAgentTerminationReason(claudeResult)))) {
    return 'partial_with_pr';
  }
  if (!claudeResult?.success) {
    return 'claude_processing_failed';
  }
  return postProcessingResult?.pr ? 'complete_with_pr' : 'claude_success_no_changes';
}

type TerminalStateParams = Pick<
  TaskCompletionParams,
  'stateManager' | 'taskId' | 'claudeResult' | 'postProcessingResult' | 'commitResult'
>;

const terminalSummary = ({ claudeResult, commitResult }: TerminalStateParams): unknown =>
  claudeResult?.summary ?? claudeResult?.finalResult?.result ?? commitResult?.commitMessage;

function buildTerminalNotificationRecap(params: TerminalStateParams, status: string) {
  const { claudeResult, postProcessingResult, commitResult } = params;
  if (status === 'blocked' && postProcessingResult?.blocked) return blockedRunRecap(postProcessingResult.blocked);
  return buildWorkNotificationRecap(
    terminalSummary(params),
    {
      filesChanged: claudeResult?.modifiedFiles?.length,
      createdPullRequest: Boolean(postProcessingResult?.pr),
      noChanges: !commitResult && !postProcessingResult?.pr,
      partial: status === 'partial_with_pr'
    }
  );
}

function terminalReasonFields(claudeResult: ClaudeCodeResponse | null, status?: string) {
  if (status === 'blocked') return { terminalReason: 'blocked' as const };
  const terminalReason = claudeResult ? taskTerminalReasonForAgentTermination(resolveAgentTerminationReason(claudeResult)) : undefined;
  return terminalReason ? { terminalReason } : {};
}

/** A rejected push is a task failure even when the agent succeeded: the work only
 * exists in the rescue location named by the recovery instruction. */
async function markPushFailure(params: TerminalStateParams): Promise<boolean> {
  const { stateManager, taskId, claudeResult, postProcessingResult, commitResult } = params;
  const pushFailure = postProcessingResult?.pr ? undefined : postProcessingResult?.pushFailure;
  if (!pushFailure) return false;
  const commitResultData = commitResult ? { commitHash: commitResult.commitHash, commitMessage: commitResult.commitMessage } : null;
  await stateManager.markTaskFailed(taskId, new Error(formatPushFailureMessage(pushFailure)), {
    errorCategory: ErrorCategories.GIT_OPERATION,
    prResult: { status: 'push_failed', claudeSuccess: claudeResult?.success || false, prCreated: false, commitResult: commitResultData },
    historyMetadata: { pushFailure, commitResult: commitResultData },
  });
  return true;
}

/** A successful run whose committed work never became a pull request failed to publish.
 * It is not "no changes": the comment and the task state name the step that failed. */
async function markPublicationFailure(params: TerminalStateParams): Promise<boolean> {
  const { stateManager, taskId, claudeResult, postProcessingResult, commitResult } = params;
  if (!claudeResult?.success || postProcessingResult?.pr || postProcessingResult?.blocked) return false;
  const failedStep = postProcessingResult?.failedStep ?? (commitResult ? 'pull_request' : undefined);
  if (!failedStep) return false;
  const commitResultData = commitResult ? { commitHash: commitResult.commitHash, commitMessage: commitResult.commitMessage } : null;
  const message = describePostProcessingStepFailure(failedStep, postProcessingResult?.error);
  await stateManager.markTaskFailed(taskId, new Error(message), {
    errorCategory: ErrorCategories.POST_PROCESSING,
    prResult: { status: 'publication_failed', failedStep, claudeSuccess: true, prCreated: false, commitResult: commitResultData },
    historyMetadata: { failedStep, commitResult: commitResultData },
  });
  return true;
}

export async function markTaskTerminalState(params: TerminalStateParams): Promise<void> {
  if (await markPushFailure(params)) return;
  if (await markPublicationFailure(params)) return;
  await markAgentTerminalState(params);
}

function terminalPublicationNotice(params: TerminalStateParams, status: string) {
  const publicationHold = params.postProcessingResult?.publicationHold;
  return {
    notificationRecap: publicationHold ?? buildTerminalNotificationRecap(params, status),
    notificationSummary: fullNotificationSummary(publicationHold ?? terminalSummary(params)),
    ...(publicationHold ? { publicationHold } : {}),
  };
}

async function markAgentTerminalState(params: TerminalStateParams): Promise<void> {
  const { stateManager, taskId, claudeResult, postProcessingResult, commitResult } = params;
  const status = getTaskCompletionStatus(claudeResult, postProcessingResult);
  const commitResultData = commitResult
    ? { commitHash: commitResult.commitHash, commitMessage: commitResult.commitMessage }
    : null;
  const taskResult = {
    status,
    ...terminalReasonFields(claudeResult, status),
    ...(status === 'blocked' && postProcessingResult?.blocked ? { blocker: postProcessingResult.blocked } : {}),
    claudeSuccess: claudeResult?.success || false,
    prCreated: !!postProcessingResult?.pr,
    prNumber: postProcessingResult?.pr?.number ?? undefined,
    prUrl: postProcessingResult?.pr?.url ?? undefined,
    commitResult: commitResultData,
    ...terminalPublicationNotice(params, status),
  };

  if (status === 'claude_processing_failed') {
    await stateManager.markTaskFailed(
      taskId,
      new Error(claudeResult?.error ? agentFailureLine(claudeResult.error) : 'Agent processing failed'),
      {
        errorCategory: ErrorCategories.CLAUDE_EXECUTION,
        ...terminalReasonFields(claudeResult),
        prResult: taskResult,
        historyMetadata: {
          pr: (taskResult.prUrl && taskResult.prNumber)
            ? { number: taskResult.prNumber, url: taskResult.prUrl }
            : null,
          commitResult: commitResultData
        }
      }
    );
    return;
  }

  await stateManager.markTaskCompleted(taskId, taskResult);
}

function buildTaskUpdateFields(
  commitResult: CommitResult | null,
  postProcessingResult: PostProcessingResult | null
): { commit_hash?: string; pr_number?: number } {
  const updateFields: { commit_hash?: string; pr_number?: number } = {};
  if (commitResult?.commitHash) {
    updateFields.commit_hash = commitResult.commitHash;
  }
  if (postProcessingResult?.pr?.number) {
    updateFields.pr_number = postProcessingResult.pr.number;
  }
  return updateFields;
}

async function persistTaskUpdateFields(
  taskId: string,
  updateFields: { commit_hash?: string; pr_number?: number },
  correlatedLogger: Logger
): Promise<void> {
  if (Object.keys(updateFields).length === 0) {
    return;
  }
  try {
    await db('tasks')
      .where({ task_id: taskId })
      .update(updateFields);
    correlatedLogger.debug({ taskId, ...updateFields }, 'Saved task completion data to tasks table');
  } catch (dbError) {
    correlatedLogger.warn({ taskId, error: (dbError as Error).message }, 'Failed to save task completion data to database');
  }
}

async function closeFailedPlanIssue(taskCompletionParams: TaskCompletionParams): Promise<void> {
  const { issueRef, claudeResult, postProcessingResult, correlatedLogger } = taskCompletionParams;
  // The ledger owns the outcome for the whole matrix, not its first failed child.
  if (issueRef.durableDispatchId !== undefined || claudeResult?.success || postProcessingResult?.pr) return;

  const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
  const planIssue = await findPlanIssueByRepoAndNumber(repository, issueRef.number);
  if (!planIssue?.draft_id) return;

  await updatePlanIssueStatus(repository, issueRef.number, PlanIssueStatus.CLOSED);
  correlatedLogger.warn({
    repository,
    issueNumber: issueRef.number,
    draftId: planIssue.draft_id
  }, 'Marked plan issue closed after terminal task without PR');
}

/** A blocked run holds its epic queue with an explanation; a later normal run releases it. */
async function syncEpicQueueOutcome({ issueRef, claudeResult, postProcessingResult, correlatedLogger }: TaskCompletionParams): Promise<void> {
  const blocked = getTaskCompletionStatus(claudeResult, postProcessingResult) === 'blocked';
  try {
    const { syncEpicQueueBlocker } = await import('../issueJobBlocked.js');
    await syncEpicQueueBlocker({ issueRef, blocked, correlatedLogger });
  } catch (error) {
    correlatedLogger.warn({ issueNumber: issueRef.number, error: (error as Error).message }, 'Could not update the epic execution queue for the run outcome');
  }
}

export async function markTaskComplete(taskCompletionParams: TaskCompletionParams): Promise<void> {
  const { taskId, postProcessingResult, commitResult, correlatedLogger } = taskCompletionParams;
  try {
    await markTaskTerminalState(taskCompletionParams);
    const { claudeResult } = taskCompletionParams;
    if (!taskCompletionParams.dispatchManaged && getTaskCompletionStatus(claudeResult, postProcessingResult) === 'claude_processing_failed') {
      await completeProviderReplacement({
        taskId, error: claudeResult?.error ?? '', fromAgentExecution: true,
        terminationReason: claudeResult ? resolveAgentTerminationReason(claudeResult) ?? null : null, correlatedLogger,
      });
    }

    const updateFields = buildTaskUpdateFields(commitResult, postProcessingResult);
    await persistTaskUpdateFields(taskId, updateFields, correlatedLogger);
    await syncEpicQueueOutcome(taskCompletionParams);
    await closeFailedPlanIssue(taskCompletionParams);
  } catch (stateError) {
    correlatedLogger.warn({ error: (stateError as Error).message }, 'Failed to update terminal task state');
  }
}
