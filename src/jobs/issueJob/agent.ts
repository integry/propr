/**
 * Agent execution for GitHub issue job.
 */

import { observeIssueAgentInvocation } from '@propr/core';
import { randomUUID } from 'node:crypto';
import {
  TaskStates, AgentRegistry, findIssueSubmission, submissionExtensionsForRun, generateClaudePrompt, updateFileChangesFromWorktree, recordLLMMetrics,
  resolveAgentTerminationReason, repositoryWorkflowPrompt, applyRunSummarySelection
} from '@propr/core';
import type { AgentExecutionResult, ClaudeCodeResponse, ClaudeResult } from '@propr/core';
import { taskRunExtensionRequest } from '@propr/shared';
import type { ExecutionParams, JobContext } from './types.js';
import { localizeContentImages } from '../issueJobHelpers.js';
import { createSessionIdCallback, createContainerIdCallback } from '../issueJobCallbacks.js';
import { runRepositoryWorkflow } from '../repositoryWorkflow.js';
import { markAgentExecutionFailure } from '../providerReplacement.js';
import { redisClient } from './config.js';
import { pluginCommandIssuePrompt, pluginCommandRunExtensionBase } from '../pluginCommandTask.js';
import { assertStagedIssueAuthority, withStagedIssueAuthority } from './worktreeAuthority.js';

export function toClaudeResult(response: AgentExecutionResult): ClaudeResult {
  return {
    executionId: response.executionId,
    model: response.modelUsed,
    success: response.success,
    executionTime: response.executionTimeMs,
    sessionId: response.sessionId,
    conversationId: response.conversationId,
    finalResult: response.summary ? { type: 'result', result: response.summary } : null,
    conversationLog: response.conversationLog,
    error: response.error,
    terminationReason: response.terminationReason,
    tokenUsage: response.tokenUsage,
    computeUsage: response.computeUsage,
    ...(response.providerCostUsd !== undefined && { providerCostUsd: response.providerCostUsd })
  };
}

/**
 * Converts AgentExecutionResult to ClaudeCodeResponse for backwards compatibility
 * with existing post-processing code.
 */
export function agentResultToClaudeResponse(result: AgentExecutionResult): ClaudeCodeResponse {
  const terminationReason = resolveAgentTerminationReason(result);
  return {
    success: result.success,
    repositoryValidation: result.repositoryValidation,
    ...(result.extensionNotice && { extensionNotice: result.extensionNotice }),
    ...(result.repositoryValidationResult && { repositoryValidationResult: result.repositoryValidationResult }),
    model: result.modelUsed,
    ...(result.reasoningLevel && { reasoningLevel: result.reasoningLevel }),
    executionTime: result.executionTimeMs,
    output: null,
    sessionId: result.sessionId || null,
    conversationId: result.conversationId,
    executionId: result.executionId,
    finalResult: result.summary || terminationReason === 'max_turns'
      ? { type: 'result', result: result.summary, subtype: terminationReason === 'max_turns' ? 'error_max_turns' : undefined }
      : null,
    rawOutput: result.rawOutput,
    summary: result.summary || null,
    logs: result.logs,
    exitCode: result.exitCode ?? null,
    error: result.error,
    terminationReason,
    modifiedFiles: result.modifiedFiles,
    commitMessage: result.commitMessage || null,
    ...(result.summarySelection && { summarySelection: result.summarySelection }),
    ...(result.unfinishedReason && { unfinishedReason: result.unfinishedReason }),
    ...(result.commitSubject && { commitSubject: result.commitSubject }),
    conversationLog: result.conversationLog,
    tokenUsage: result.tokenUsage,
    ...(result.providerCostUsd !== undefined && { providerCostUsd: result.providerCostUsd }),
    usageMetrics: result.usageMetrics,
    ...(result.computeUsage && { computeUsage: result.computeUsage })
  };
}

export async function executeAgentAndRecordMetrics(executionParams: ExecutionParams, context: JobContext): Promise<ClaudeCodeResponse> {
  const { worktreeInfo, fileChangesBase, issueRef, githubToken, currentIssueData, issueComments, issueUpdatePrompt, visualPreviewSettings } = executionParams;
  const { taskId, agentAlias, modelName, stateManager, correlatedLogger, correlationId } = context;

  // Get the agent from registry
  const registry = AgentRegistry.getInstance();
  const agent = registry.getAgentByAlias(agentAlias);

  if (!agent) {
    throw new Error(`Agent not found: ${agentAlias}`);
  }

  correlatedLogger.info({
    agentAlias,
    agentType: agent.config.type,
    modelName,
    issueNumber: issueRef.number,
    reasoningLevel: issueRef.reasoningLevel
  }, 'Executing task with agent');
  const agentIssueRef = {
    number: issueRef.number,
    repoOwner: issueRef.repoOwner,
    repoName: issueRef.repoName
  };
  const repositoryWorkflow = context.repositoryWorkflow;

  if (context.lifecycle?.worktreeAuthority) await assertStagedIssueAuthority(context.lifecycle.worktreeAuthority);
  // Localize remote images in issue body and comments
  const issueBodyHtml = (currentIssueData.data as { body_html?: string }).body_html;
  const localizedBody = currentIssueData.data.body
    ? await localizeContentImages(currentIssueData.data.body, worktreeInfo.worktreePath, correlatedLogger, { bodyHtml: issueBodyHtml, issueOrPrId: issueRef.number })
    : undefined;

  const localizedComments = await Promise.all(
    issueComments.map(async (comment) => ({
      ...comment,
      body: comment.body ? await localizeContentImages(comment.body, worktreeInfo.worktreePath, correlatedLogger, { bodyHtml: comment.body_html, issueOrPrId: issueRef.number }) : comment.body
    }))
  );

  // Build prompt for the agent
  const prompt = generateClaudePrompt({
    issueRef: agentIssueRef,
    branchName: worktreeInfo.branchName,
    modelName,
    issueDetails: {
      title: currentIssueData.data.title,
      body: localizedBody,
      comments: localizedComments,
      labels: currentIssueData.data.labels,
      created_at: currentIssueData.data.created_at,
      user: currentIssueData.data.user
    },
    baseBranch: issueRef.baseBranch || null,
    visualPreviewSettings
  });

  const workflowPrompt = repositoryWorkflowPrompt(repositoryWorkflow);
  // A plugin command's instruction, resolved from its manifest at intake; the comment's argument is delimited inside it.
  const commandPrompt = pluginCommandIssuePrompt(issueRef.pluginCommand);

  // Start periodic file changes updates during agent execution
  const FILE_CHANGES_INTERVAL_MS = 2000;
  let fileChangesPoll: Promise<unknown> | undefined;
  const fileChangesInterval = setInterval(() => {
    if (fileChangesPoll) return;
    const runPoll = () => updateFileChangesFromWorktree(taskId, worktreeInfo.worktreePath, fileChangesBase, { includeUntracked: true });
    const authority = context.lifecycle?.worktreeAuthority;
    fileChangesPoll = withStagedIssueAuthority(authority, runPoll)
      .catch(err => correlatedLogger.debug({ error: (err as Error).message }, 'Periodic file changes update failed'))
      .finally(() => { fileChangesPoll = undefined; });
  }, FILE_CHANGES_INTERVAL_MS);

  // Execute task via agent abstraction
  let agentResult;
  try {
    const extensionSubmission = await findIssueSubmission(issueRef);
    const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
    const submitted = await submissionExtensionsForRun(extensionSubmission, { taskId, agentAlias, model: modelName, repository, issueNumber: issueRef.number });
    // Library items that apply automatically, resolved at launch; the issue's labels
    // (already loaded for the prompt) can only remove them.
    // A plugin command adds its manifest's own skills and servers explicitly.
    // An allowed `needsWrite` command's single-use write grant is consumed by this run only.
    const base = await pluginCommandRunExtensionBase(issueRef.pluginCommand, submitted.extensions, taskId);
    const extensions = { extensions: taskRunExtensionRequest({ kind: 'issue', repository, labels: currentIssueData.data.labels, base }) };
    agentResult = await runRepositoryWorkflow({
      workflow: repositoryWorkflow, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName,
      redisClient, taskId, stateManager, correlatedLogger,
    }, async () => {
      if (context.lifecycle?.worktreeAuthority) await assertStagedIssueAuthority(context.lifecycle.worktreeAuthority);
      if (context.lifecycle) {
        await context.lifecycle.startWork();
        observeIssueAgentInvocation(taskId, worktreeInfo.worktreePath);
      }
      return agent.executeTask({
      ...extensions,
      ...(agent.config.type === 'dot' && visualPreviewSettings.enabled && visualPreviewSettings.types.includes('image') &&
        { dotPreviewImageAllowed: true }),
      worktreePath: worktreeInfo.worktreePath,
      issueRef: agentIssueRef,
      prompt: [prompt, issueRef.approvedIntakeSpecification && ('## Approved implementation specification\n' + issueRef.approvedIntakeSpecification), commandPrompt, workflowPrompt, issueUpdatePrompt].filter(Boolean).join('\n\n'),
      model: modelName,
      githubToken: githubToken.token,
      branchName: worktreeInfo.branchName,
      reasoningLevel: issueRef.reasoningLevel,
      onSessionId: createSessionIdCallback(taskId, issueRef, { modelName, agentType: agent.config.type, stateManager, correlatedLogger, redisClient }),
      onContainerId: createContainerIdCallback(taskId, stateManager, correlatedLogger, worktreeInfo.worktreePath),
      taskId
      }).catch(error => { throw markAgentExecutionFailure(error); });
    });
  } finally {
    clearInterval(fileChangesInterval);
    // Staged host polling must drain before any eventual stop proof. This is
    // not proof of all host/runtime/copyback users, so the pin remains.
    if (context.lifecycle?.worktreeAuthority) await fileChangesPoll;
    await context.lifecycle?.finishRuntime();
  }

  // One id for this execution, so recording it here and again in the job's
  // failure handler (when a later step throws) leaves one execution row.
  agentResult.executionId ??= randomUUID();

  // The run's spend is recorded whatever happens next, a cancellation included.
  await recordLLMMetrics(toClaudeResult(agentResult), { number: issueRef.number, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName }, { jobType: 'issue', correlationId, taskId, reasoningLevel: agentResult.reasoningLevel });

  // Check if task was cancelled during execution
  const currentState = await stateManager.getTaskState(taskId);
  const TERMINAL_STATES: string[] = [TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED];
  if (currentState && TERMINAL_STATES.includes(currentState.state)) {
    correlatedLogger.info({ taskId, currentState: currentState.state }, 'Task already in terminal state after agent execution, skipping state update');
    if (currentState.state === TaskStates.CANCELLED) {
      throw new Error('Execution aborted by user request');
    }
    throw new Error(`Task already in terminal state: ${currentState.state}`);
  }

  // One small call picks the summary when the last message may not be one; the
  // comment, PR body and commit subject all read it from this result.
  const claudeResult: ClaudeCodeResponse = {
    ...agentResultToClaudeResponse(await applyRunSummarySelection(agentResult, {
      taskId, correlationId, issueRef: agentIssueRef, commitSubject: { title: currentIssueData.data.title },
    })),
    agentAlias,
  };

  await stateManager.updateTaskState(taskId, TaskStates.CLAUDE_EXECUTION, {
    reason: `${agent.config.type} agent execution completed`,
    claudeResult: { success: claudeResult.success, sessionId: claudeResult.sessionId, conversationId: claudeResult.conversationId, executionTime: claudeResult.executionTime },
    historyMetadata: {
      sessionId: claudeResult.sessionId, conversationId: claudeResult.conversationId, model: claudeResult.model,
      ...(claudeResult.computeUsage && { computeUsage: claudeResult.computeUsage }),
    }
  });

  correlatedLogger.info({
    agentAlias,
    success: agentResult.success,
    executionTimeMs: agentResult.executionTimeMs,
    modelUsed: agentResult.modelUsed
  }, 'Agent execution completed');

  // Capture file changes after execution
  try {
    // An in-flight poll can still be writing the live snapshot after the timer stops.
    await fileChangesPoll;
    const fileChanges = await updateFileChangesFromWorktree(taskId, worktreeInfo.worktreePath, fileChangesBase, { includeUntracked: true });
    correlatedLogger.debug({ taskId, fileCount: fileChanges.length }, 'Captured file changes after agent execution');
  } catch (fileChangesError) {
    correlatedLogger.warn({ error: (fileChangesError as Error).message }, 'Failed to capture file changes');
  }

  return claudeResult;
}
