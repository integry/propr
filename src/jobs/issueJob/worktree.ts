/**
 * Worktree operations for GitHub issue job.
 */

import { IssuePublicationRetryRequired } from '../issuePublicationCheckpoint.js';
import { issueTaskPageUrl } from '../taskPageUrl.js';
import { db, materializeSubmissionAttachments, TaskStates, updateFileChangesFromWorktree, loadRepositoryVisualPreviewSettings, refineWorkflowPreviews, readAgentIntakeSkipBlocker, readIssueUpdates, pollIssueUpdates, drainIssueUpdatesToPullRequest, directIssueUpdateToPullRequest, retainIssueUpdateDrain, promoteIssueUpdatePublication, releaseIssueUpdateDrain, isAuthorizedIssueUpdateComment, type IssueUpdate } from '@propr/core';
import { githubTaskNavigation, resolveGithubEventIntakeMode } from '@propr/shared';
import { recordPushedBranch } from '../../taskReplacement/store.js';
import { simpleGit } from 'simple-git';
import type { ExecuteWorktreeParams, ExecuteWorktreeResult, ExecutionParams, JobContext } from './types.js';
import { fetchIssueComments } from './github.js';
import { executeAgentAndRecordMetrics } from './agent.js';
import { performPostProcessing } from '../issueJobPostProcessing.js';
import { workflowReportsBlockers } from '../blockedRunText.js';
import { publishRepeatedNotice } from '../repeatedNoticeComment.js';
import { redisClient } from './config.js';
import { runIssueUpdateTurns, triggerTimeComments, withoutStoredTriggerSecondComments } from './lateUpdates.js';
import { createIssueRunWorktree, withStagedIssueAuthority } from './worktreeAuthority.js';

type IssueRef = ExecuteWorktreeParams['context']['issueRef'];
type CurrentIssueData = ExecuteWorktreeParams['currentIssueData'];

/** Prompt with the body observed at trigger time; later edits arrive only through authorized intake. */
function authorizedPromptIssue(currentIssueData: CurrentIssueData, authorizedBody: IssueRef['issueBodySnapshot']): CurrentIssueData {
  if (!authorizedBody || authorizedBody.body === currentIssueData.data.body) return currentIssueData;
  return { ...currentIssueData, data: { ...currentIssueData.data, body: authorizedBody.body, body_html: undefined } } as CurrentIssueData;
}

async function routeRemainingIssueUpdates(issueRef: IssueRef, opened: { pr: number | undefined; branch: string; publicationTaskId?: string; since: number; applied: ReadonlySet<string>; polling?: { body: string | null; retryCommentId?: number; contextCommentIds?: number[] } },
  correlatedLogger: ExecuteWorktreeParams['context']['correlatedLogger']): Promise<void> {
  const { pr, branch, since, applied, publicationTaskId } = opened;
  if (!pr) {
    // No PR was opened, so nothing is owed. A failed release is harmless: the
    // sweep finds no PR on the branch and drops the drain when it lapses.
    await releaseIssueUpdateDrain(redisClient, issueRef, branch, { taskId: publicationTaskId }).catch((error: Error) =>
      correlatedLogger.warn({ error: error.message }, 'Could not release the retained issue update drain'));
    return;
  }
  let unhandled: Awaited<ReturnType<typeof drainIssueUpdatesToPullRequest>>;
  try {
    // The drain was retained for this branch before the PR was opened and is
    // released only once every pending update is owed a redirection, so a
    // failure here is retried by the redirect sweep rather than abandoning the updates.
    unhandled = await drainIssueUpdatesToPullRequest(redisClient, issueRef, { pr, branch, since, applied, publicationTaskId, polling: opened.polling });
  } catch (error) {
    correlatedLogger.warn({ error: (error as Error).message }, 'Could not route remaining issue updates to the opened pull request; retrying later');
    return;
  }
  // Each redirection is already retained; a failed one stays owed to the
  // redirect sweep, and does not stop the rest of this drain.
  for (const update of unhandled) {
    try {
      if (await readAgentIntakeSkipBlocker(redisClient)) return;
      await directIssueUpdateToPullRequest(redisClient, issueRef, { pr, update });
    } catch (error) {
      correlatedLogger.warn({ error: (error as Error).message, issueUpdateId: update.id }, 'Could not redirect an issue update to the opened pull request; retrying later');
    }
  }
}

export async function executeWorktreeOperations(params: ExecuteWorktreeParams): Promise<ExecuteWorktreeResult> {
  const { job, context, octokit, currentIssueData, repoValidation, githubToken, repoUrl, localRepoPath } = params;
  const { issueRef, agentAlias, modelName, taskId, correlatedLogger, stateManager, AI_PROCESSING_TAG, AI_DONE_TAG, PR_LABEL } = context;

  const authority = context.lifecycle?.worktreeAuthority;
  const worktreeInfo = await createIssueRunWorktree(localRepoPath, { issueId: issueRef.number, issueTitle: currentIssueData.data.title, owner: issueRef.repoOwner, repoName: issueRef.repoName }, {
    baseBranch: issueRef.baseBranch || null, octokit, modelName,
    // Hooks and validation come from the policy commit, so the agent starts from that same commit.
    startRevision: context.repositoryWorkflow ? { branch: context.repositoryWorkflow.baseBranch, revision: context.repositoryWorkflow.revision } : null,
    // A replacement attempt continues the work branch its predecessor pushed.
    ...(issueRef.replacementBranch ? { reuseBranch: issueRef.replacementBranch } : {}),
  }, authority);
  // Pin the task's starting commit before the agent or post-processing can
  // commit and push. The work branch's upstream moves with each push.
  const fileChangesBase = (await withStagedIssueAuthority(authority, () => simpleGit(worktreeInfo.worktreePath).revparse(['HEAD']))).trim();
  await withStagedIssueAuthority(authority, () => materializeSubmissionAttachments(issueRef, worktreeInfo.worktreePath));
  await job.updateProgress(75);

  // Construct the task dashboard URL
  const taskUrl = issueTaskPageUrl(taskId);
  const navigation = githubTaskNavigation(taskUrl, 'Track Task Execution');
  const attemptLine = issueRef.replacesTaskId
    ? `- Attempt: ${issueRef.attemptNumber ?? 2} (replaces [${issueRef.replacesTaskId}](${issueTaskPageUrl(issueRef.replacesTaskId)}))\n`
    : '';

  // A retry of the same task (a rate-limit requeue) updates its start notice
  // instead of announcing a new run; another task, a new run, posts its own.
  await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
    kind: 'started', scope: taskId, fingerprint: 'started',
    body: `🤖 AI processing has started for this issue using **${agentAlias}** agent with **${modelName}** model.\n\nI'll analyze the problem and work on a solution. This may take a few minutes.\n\n**Processing Details:**\n- Agent: \`${agentAlias}\`\n- Model: \`${modelName}\`\n- Branch: \`${worktreeInfo.branchName}\`\n- Base Branch: \`${issueRef.baseBranch || repoValidation.repoData?.defaultBranch || 'main'}\`\n- Worktree: \`${worktreeInfo.worktreePath.split('/').pop()}\`\n${attemptLine}${navigation ? `\n🔍 ${navigation.text}\n\n${navigation.badge}` : ''}`,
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

  // Resolve once so the prompt and preview publication share the run's workflow restrictions.
  const visualPreviewSettings = refineWorkflowPreviews(await loadRepositoryVisualPreviewSettings(`${issueRef.repoOwner}/${issueRef.repoName}`), context.repositoryWorkflow);
  const execution = { octokit, worktreeInfo, fileChangesBase, issueRef, githubToken, currentIssueData, visualPreviewSettings };
  const { result: claudeResult, drain, issueUpdateCount, reconcile } = await withStagedIssueAuthority(authority, () => executeIssueTurns(execution, context, job.timestamp));

  // Check for cancellation after agent execution and before post-processing
  const currentState = await stateManager.getTaskState(taskId);
  if (currentState?.state === TaskStates.CANCELLED) {
    correlatedLogger.info({ taskId }, 'Task was cancelled by user after agent execution, skipping post-processing');
    throw new Error('Execution aborted by user request');
  }

  // Retain the final drain before a PR can be opened, so updates arriving after
  // the last checkpoint stay owed to that PR even if recording the drain later
  // fails. If this cannot be retained, no PR is opened that could lose them.
  await retainIssueUpdateDrain(redisClient, issueRef, { ...drain, publicationTaskId: taskId });
  // A failed create can still be recovered by final validation. Both phases
  // must use the same checkpoint and hand it off before publishing the done label.
  const finishIssueUpdates = async (pr: number | undefined) => {
    if (pr) {
      try {
        await promoteIssueUpdatePublication(redisClient, issueRef, drain.branch, { taskId, pr });
      } catch (error) { throw new IssuePublicationRetryRequired(error); }
    }
    // One last checkpoint for arrivals during commit, push or PR creation.
    if (pr && reconcile) {
      await pollIssueUpdates(issueRef, { ...drain.polling, since: drain.since }, {
        github: octokit, redis: redisClient, correlationId: context.correlationId,
        report: reason => correlatedLogger.warn({ pr, reason }, 'Issue polling incomplete at publication'),
      }).catch(() => correlatedLogger.warn({ pr }, 'Could not poll at publication; retrying on the PR polling pass'));
    }
    await routeRemainingIssueUpdates(issueRef, { ...drain, pr, publicationTaskId: taskId }, correlatedLogger);
  };
  const postProcessResult = await withStagedIssueAuthority(authority, () => performPostProcessing({ retainReservedWorktree: !!authority, octokit, issueRef, worktreeInfo, currentIssueData, claudeResult, modelName, repoValidation, repoUrl, githubToken, PR_LABEL, AI_PROCESSING_TAG, AI_DONE_TAG, jobId: context.jobId, correlatedLogger, taskId, stateManager, visualPreviewSettings,
    issueUpdateCount, finishIssueUpdates, onBranchPushed: rememberPublishedBranch,
    retainIssuePublication: saved => job.updateData({ ...job.data, issuePublication: saved }), reportsBlockers: workflowReportsBlockers(context.repositoryWorkflow), diffBase: fileChangesBase, review: context.repositoryWorkflow?.config.review }));
  const commitResult = postProcessResult.commitResult;
  const postProcessingResult = postProcessResult.postProcessingResult;

  // Update file changes after post-processing to capture final state
  try {
    await withStagedIssueAuthority(authority, () => updateFileChangesFromWorktree(taskId, worktreeInfo.worktreePath, fileChangesBase));
  } catch (fileChangesError) {
    correlatedLogger.warn({ error: (fileChangesError as Error).message }, 'Failed to update file changes after post-processing');
  }

  await job.updateProgress(95);

  return { worktreeInfo, claudeResult, postProcessingResult, commitResult, finishIssueUpdates, issuePublication: postProcessResult.issuePublication };
}

async function executeIssueTurns(execution: Omit<ExecutionParams, 'issueComments' | 'issueUpdatePrompt'>, context: JobContext, timestamp: number) {
  const { octokit, issueRef, worktreeInfo } = execution;
  const { correlatedLogger, stateManager, taskId } = context;
  // The discovery baseline survives queue delays and retries. Older unbound
  // jobs can only establish a baseline at their first execution.
  const reconcile = issueRef.pollingOnly || resolveGithubEventIntakeMode({
    eventIntakeMode: process.env.GITHUB_EVENT_INTAKE_MODE,
  }).mode === 'polling';
  const polling = {
    body: issueRef.issueBodySnapshot ? issueRef.issueBodySnapshot.body : execution.currentIssueData.data.body ?? null,
    retryCommentId: issueRef.retryCommentId,
  };
  // Use the original dispatch boundary on deferred or rate-limited retries.
  // New comments are delivered only through the authorized intake path.
  const since = Math.floor((issueRef.issueUpdatesSince ?? timestamp) / 1000) * 1000;
  // A comment in the trigger's own second may postdate it; admit it only on late-update authorization terms.
  const triggerComments = await fetchIssueComments(octokit, issueRef, correlatedLogger, comments => triggerTimeComments(
    reconcile ? comments.filter(comment => comment.id === issueRef.retryCommentId || (comment.created_at && Date.parse(comment.created_at) < since
      && (!comment.updated_at || Date.parse(comment.updated_at) < since))) : comments, {
    since, retryCommentId: issueRef.retryCommentId,
    authorize: comment => isAuthorizedIssueUpdateComment(issueRef, { actor: comment.user.login, actorType: comment.user.type ?? '', text: comment.body ?? '' }, String(context.jobId)),
  }));
  // Settled from the updates read for the initial invocation, right before it
  // is built: a same-second comment intake already stored is delivered through
  // the ordered update stream, keeping its ordering evidence against body edits
  // in that second. One stored only later stays ordinary context; the update
  // turns reconcile its stored record into the history, outcome, and count
  // (delivering it in a continuation when its ordering evidence places it after
  // a delivered update), and once settled that way it is not redirected to the PR.
  let issueComments = triggerComments;
  const ordinaryContext = (initial: readonly IssueUpdate[]) => {
    issueComments = withoutStoredTriggerSecondComments(triggerComments, initial, { since, retryCommentId: issueRef.retryCommentId });
    const promptCommentIds = new Set(issueComments.map(comment => comment.id));
    return (update: IssueUpdate) => update.commentId !== undefined && promptCommentIds.has(update.commentId);
  };
  const promptIssue = authorizedPromptIssue(execution.currentIssueData, issueRef.issueBodySnapshot);
  const terminalStates: string[] = [TaskStates.CANCELLED, TaskStates.COMPLETED, TaskStates.FAILED];
  const activeState = async () => {
    const state = await stateManager.getTaskState(taskId);
    return state && !terminalStates.includes(state.state) ? state : null;
  };
  const reported = new Set<string>();
  const report = async (reason: string) => {
    if (reported.has(reason)) return;
    reported.add(reason);
    correlatedLogger.warn({ taskId, reason }, 'Issue polling could not reconcile all late updates');
    const state = await activeState();
    if (state) await stateManager.updateTaskStateIfCurrent(taskId, state, state.state, {
      reason: `Issue updated while running: not applied (${reason})`,
    });
  };
  const { result, applied, contextSettled } = await runIssueUpdateTurns({
    authorizedBody: promptIssue.data.body,
    read: async () => {
      if (reconcile) {
        try {
          await pollIssueUpdates(issueRef, { ...polling, since }, {
            github: octokit, redis: redisClient, correlationId: context.correlationId, report,
          });
        } catch {
          await report('late issue reconciliation unavailable; retrying at the next checkpoint');
        }
      }
      return readIssueUpdates(redisClient, issueRef, since);
    },
    ordinaryContext,
    canContinue: async () => Boolean(await activeState()),
    execute: issueUpdatePrompt => executeAgentAndRecordMetrics({ ...execution, currentIssueData: promptIssue, issueComments, issueUpdatePrompt }, context),
    record: async (updates, outcome, continuation) => {
      const state = await activeState();
      if (!state) return;
      await stateManager.updateTaskStateIfCurrent(taskId, state, state.state, {
        reason: {
          applied: 'Issue updated while running: applied',
          agent_failed: 'Issue updated while running: not applied (agent did not complete)',
          no_boundary: 'Issue updated while running: not applied (execution ended before another safe boundary)',
        }[outcome],
        historyMetadata: { issueUpdateIds: updates.map(update => update.id), phase: continuation ? 'continuation' : 'initial_prompt' },
      });
    },
  });
  // The daemon may switch to polling after an event worker publishes. Preserve
  // its boundary and same-second comments already put in ordinary context.
  const contextCommentIds = issueComments.filter(comment => comment.created_at && Date.parse(comment.created_at) >= since).map(comment => comment.id);
  const drain = { polling: { ...polling, contextCommentIds }, branch: worktreeInfo.branchName, since, applied: new Set([...applied, ...contextSettled]) };
  return { result, issueUpdateCount: applied.size, drain, reconcile };
}
