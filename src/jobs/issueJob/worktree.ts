/**
 * Worktree operations for GitHub issue job.
 */

import { db, materializeSubmissionAttachments, createWorktreeForIssue, TaskStates, updateFileChangesFromWorktree, loadRepositoryVisualPreviewSettings, refineWorkflowPreviews } from '@propr/core';
import { recordPushedBranch } from '../../taskReplacement/store.js';
import { simpleGit } from 'simple-git';
import type { ExecuteWorktreeParams, ExecuteWorktreeResult } from './types.js';
import { fetchIssueComments } from './github.js';
import { executeAgentAndRecordMetrics } from './agent.js';
import { performPostProcessing } from '../issueJobPostProcessing.js';
import { workflowReportsBlockers } from '../blockedRunText.js';
import { publishRepeatedNotice } from '../repeatedNoticeComment.js';

export async function executeWorktreeOperations(params: ExecuteWorktreeParams): Promise<ExecuteWorktreeResult> {
  const { job, context, octokit, currentIssueData, repoValidation, githubToken, repoUrl, localRepoPath } = params;
  const { issueRef, agentAlias, modelName, taskId, correlatedLogger, stateManager, AI_PROCESSING_TAG, AI_DONE_TAG, PR_LABEL } = context;

  const worktreeInfo = await createWorktreeForIssue(localRepoPath, { issueId: issueRef.number, issueTitle: currentIssueData.data.title, owner: issueRef.repoOwner, repoName: issueRef.repoName }, {
    baseBranch: issueRef.baseBranch || null, octokit, modelName,
    // Hooks and validation come from the policy commit, so the agent starts from that same commit.
    startRevision: context.repositoryWorkflow ? { branch: context.repositoryWorkflow.baseBranch, revision: context.repositoryWorkflow.revision } : null,
    // A replacement attempt continues the work branch its predecessor pushed.
    ...(issueRef.replacementBranch ? { reuseBranch: issueRef.replacementBranch } : {}),
  });
  // Pin the task's starting commit before the agent or post-processing can
  // commit and push. The work branch's upstream moves with each push.
  const fileChangesBase = (await simpleGit(worktreeInfo.worktreePath).revparse(['HEAD'])).trim();
  await materializeSubmissionAttachments(issueRef, worktreeInfo.worktreePath);
  await job.updateProgress(75);

  // Construct the task dashboard URL
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const taskUrl = `${frontendUrl}/tasks/${encodeURIComponent(taskId)}`;
  const attemptLine = issueRef.replacesTaskId
    ? `- Attempt: ${issueRef.attemptNumber ?? 2} (replaces [${issueRef.replacesTaskId}](${frontendUrl}/tasks/${encodeURIComponent(issueRef.replacesTaskId)}))\n`
    : '';

  // A retry of the same task (a rate-limit requeue) updates its start notice
  // instead of announcing a new run; another task, a new run, posts its own.
  await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
    kind: 'started', scope: taskId, fingerprint: 'started',
    body: `🤖 AI processing has started for this issue using **${agentAlias}** agent with **${modelName}** model.\n\nI'll analyze the problem and work on a solution. This may take a few minutes.\n\n**Processing Details:**\n- Agent: \`${agentAlias}\`\n- Model: \`${modelName}\`\n- Branch: \`${worktreeInfo.branchName}\`\n- Base Branch: \`${issueRef.baseBranch || repoValidation.repoData?.defaultBranch || 'main'}\`\n- Worktree: \`${worktreeInfo.worktreePath.split('/').pop()}\`\n${attemptLine}\n🔍 [Track Task Execution](${taskUrl})`,
  }, { log: correlatedLogger });

  // A fresh issue branch is local until post-processing pushes a commit.
  // A replacement may already be continuing a published branch.
  const rememberPublishedBranch = async () => {
    try {
      await recordPushedBranch(db, taskId, worktreeInfo.branchName);
    } catch (error) {
      correlatedLogger.warn({ taskId, error: (error as Error).message }, 'Failed to record the pushed work branch');
    }
  };
  if (issueRef.replacementBranch === worktreeInfo.branchName) await rememberPublishedBranch();
  await job.updateProgress(80);

  const issueComments = await fetchIssueComments(octokit, issueRef, correlatedLogger);
  // Resolve once so the prompt and preview publication share the run's workflow restrictions.
  const visualPreviewSettings = refineWorkflowPreviews(await loadRepositoryVisualPreviewSettings(`${issueRef.repoOwner}/${issueRef.repoName}`), context.repositoryWorkflow);
  const claudeResult = await executeAgentAndRecordMetrics({ octokit, worktreeInfo, fileChangesBase, issueRef, githubToken, currentIssueData, issueComments, visualPreviewSettings }, context);

  // Check for cancellation after agent execution and before post-processing
  const currentState = await stateManager.getTaskState(taskId);
  if (currentState?.state === TaskStates.CANCELLED) {
    correlatedLogger.info({ taskId }, 'Task was cancelled by user after agent execution, skipping post-processing');
    throw new Error('Execution aborted by user request');
  }

  const postProcessResult = await performPostProcessing({ octokit, issueRef, worktreeInfo, currentIssueData, claudeResult, modelName, repoValidation, repoUrl, githubToken, PR_LABEL, AI_PROCESSING_TAG, AI_DONE_TAG, jobId: context.jobId, correlatedLogger, taskId, stateManager, visualPreviewSettings,
    onBranchPushed: rememberPublishedBranch, reportsBlockers: workflowReportsBlockers(context.repositoryWorkflow), diffBase: fileChangesBase, review: context.repositoryWorkflow?.config.review });
  const commitResult = postProcessResult.commitResult;
  const postProcessingResult = postProcessResult.postProcessingResult;

  // Update file changes after post-processing to capture final state
  try {
    await updateFileChangesFromWorktree(taskId, worktreeInfo.worktreePath, fileChangesBase);
  } catch (fileChangesError) {
    correlatedLogger.warn({ error: (fileChangesError as Error).message }, 'Failed to update file changes after post-processing');
  }

  await job.updateProgress(95);

  return { worktreeInfo, claudeResult, postProcessingResult, commitResult };
}
