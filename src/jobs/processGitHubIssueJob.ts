import { formatTaskTerminalReason } from '@propr/shared';
/**
 * GitHub issue job processor - facade module that imports from issueJob/ subdirectory.
 * This maintains backwards compatibility with existing imports.
 */

import { Job } from 'bullmq';
import { preClaimScope, skipLateClaim, startIssueProcessing, restoreIssueRateLimitLabels } from './issueJob/lateClaim.js';
import { postCancellationNotice } from './errorHandlers.js';
import {
  isBookkeepingCancellation, taskIntentIssueRef, isIssueClosureProtected, withdrawnIntentReason, updateWithdrawnIssueLabels, excludeWithdrawnIssue, retainClosureCleanup, releaseWithdrawalCleanup, db, associateSubmissionTask, findIssueSubmission, logger, TaskStates, ensureRepoCloned, getRepoUrl, ensureGitRepository,
  UsageLimitError, resolveAgentTerminationReason, validateRepositoryInfo, addModelSpecificDelay, withRetry, retryConfigs, updatePlanIssueTaskId, runWithAgentAdmissionParent, parentScopeFromIssueBody
} from '@propr/core';
import type { TaskStateData, TaskTerminalReason, IssueJobData, JobResult, WorktreeInfo, ClaudeCodeResponse, CommitResult, RepoValidationResult, RunCostGuard, IssuePublicationCheckpoint } from '@propr/core';
import { issueRunCostCapDeps, issueRunCostCapTarget, withRunCostCap, type CommentOctokit } from './runCostCap.js';
import { handleDispatch } from './issueJobDispatcher.js';
import { handleUsageLimitError, handleGenericError, updateTaskTitleInStorage, buildFinalResult } from './issueJobHelpers.js';
import type { PostProcessingResult } from './issueJobHelpers.js';
import { performFinalValidation } from './issueJobPostProcessing.js';
import { finishPublicationDeferral } from './issuePublicationTransition.js';
import {
  initializeJobContext, getAuthenticatedClient, checkLabelConditions,
  executeWorktreeOperations, markTaskComplete
} from './issueJob/index.js';
import type { FinishIssueUpdates, IssueExecutionLifecycle } from './issueJob/types.js';
import { withStagedIssueAuthority } from './issueJob/worktreeAuthority.js';
import type { GitHubToken, CurrentIssueData, JobContext } from './issueJob/index.js';

import {
  prepareRepositoryWorkflow, resolveRepositoryWorkflow, persistRepositoryWorkflowDeferral, CLEARED_REPOSITORY_WORKFLOW_DEFERRAL,
  withRepositoryWorkflowAdmission, reconcileRepositoryWorkflowAdmission, deferRepositoryWorkflowJob, RepositoryWorkflowCapacityError, isUserCancellationError, nonRetryableRepositoryWorkflowError,
} from './repositoryWorkflow.js';
import { redisClient } from './issueJob/config.js';
import { admitAgentCapacity, checkJobAgentCapacity, isAgentCapacityRefusal, persistAgentCapacityDeferral, runWithJobAgentCapacity } from './agentCapacityDeferral.js';
import { isAgentExecutionFailure } from './providerReplacement.js';
import { recordReplayableIssueTask } from '../taskReplacement/store.js';
import { admitNoChangeRequest, noChangeRequestId, ownsAdmittedIssueRequest, readNoChangeCompletions } from './noChangeCompletionObligation.js';

const isQueueDeferral = (error: unknown) => error instanceof RepositoryWorkflowCapacityError
  || isAgentCapacityRefusal(error) || (error as Error)?.name === 'DelayedError';

const TERMINAL_TASK_STATES = new Set<string>([TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED]);

function isStoppedTask(task: TaskStateData | null): task is TaskStateData & { state: 'cancelled' } {
  return !!task && task.state === TaskStates.CANCELLED && !isBookkeepingCancellation(task);
}

async function prepareIssueJob(job: Job<IssueJobData>, context: Awaited<ReturnType<typeof initializeJobContext>>): Promise<
  { cancelled: JobResult } | { octokit: Awaited<ReturnType<typeof getAuthenticatedClient>> }
> {
  const { jobId, issueRef, correlationId, correlatedLogger, stateManager, agentAlias, modelName, taskId } = context;

  // Keep the task identity stable when this same BullMQ job is delayed for capacity.
  if (!job.data.correlationId || !job.data.agentAlias || !job.data.modelName) {
    await job.updateData({ ...job.data, correlationId, agentAlias, modelName });
  }
  await addModelSpecificDelay(modelName);

  const reference = taskIntentIssueRef({ ...issueRef, modelName }, { ...issueRef, kind: 'issue' });
  context.processingLabelPending = reference.processingLabelPending === true;
  try {
    const initialState = await stateManager.createTaskStateIfAbsent(
      taskId,
      reference,
      correlationId,
      jobId === undefined ? null : String(jobId),
    );
    // Pre-upgrade tasks lack this flag and may already have published their label.
    if (initialState?.issueRef) context.processingLabelPending = initialState.issueRef.processingLabelPending === true;
    if (isStoppedTask(initialState)) return { cancelled: { status: 'cancelled', reason: initialState.terminalReason } };
    if (initialState && (initialState.state === TaskStates.FAILED || isBookkeepingCancellation(initialState))) {
      await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, { isRetry: true, reason: 'Resuming issue task' });
    }
  } catch (stateError) {
    correlatedLogger.warn({ taskId, error: (stateError as Error).message }, 'Failed to create task state, continuing anyway');
  }
  try {
    // Lets an infrastructure-lost or transient-provider failure be re-run with the same selection.
    await recordReplayableIssueTask(db, taskId, { ...job.data, correlationId, agentAlias, modelName });
  } catch (replayError) {
    correlatedLogger.warn({ taskId, error: (replayError as Error).message }, 'Failed to record replayable task data');
  }

  if (job.data.isRetryFromRateLimit && jobId !== undefined) {
    // The original queue job has completed with a handoff result. Reconciliation
    // must now observe the retry job while preserving the task's parent link.
    await db('tasks').where({ task_id: taskId }).update({ job_id: String(jobId) });
  }
  if (!context.lifecycle) {
    const submission = await findIssueSubmission(issueRef);
    if (submission) await associateSubmissionTask(db, submission.id, taskId);

    // Update plan issue with task_id for progress tracking
    const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
    try {
      await updatePlanIssueTaskId(repository, issueRef.number, taskId);
      correlatedLogger.debug({ repository, issueNumber: issueRef.number, taskId }, 'Updated plan issue with task_id');
    } catch (planIssueError) {
      correlatedLogger.debug({ taskId, error: (planIssueError as Error).message }, 'Could not update plan issue task_id (may not be a plan issue)');
    }
  }

  correlatedLogger.info({ jobId, taskId, issueNumber: issueRef.number, repo: `${issueRef.repoOwner}/${issueRef.repoName}` }, 'Processing job started');

  const octokit = await getAuthenticatedClient(context);
  return { octokit };
}

async function checkIssueCancellation(
  context: Awaited<ReturnType<typeof initializeJobContext>>,
  currentIssueData: CurrentIssueData,
): Promise<JobResult | null> {
  const { issueRef, stateManager, taskId, AI_PRIMARY_TAG } = context;
  const target = { ...issueRef, kind: 'issue' as const, triggeringLabel: AI_PRIMARY_TAG, ...preClaimScope(context) };
  const reason = withdrawnIntentReason(target, currentIssueData.data, [AI_PRIMARY_TAG]);
  if (reason) {
    if (reason === 'cancelled_issue_closed' && await isIssueClosureProtected(target, await stateManager.getTaskState(taskId))) return null;
    // Retained before recording: once cancelled, this request leaves the
    // reconciliation scans, and only the obligation keeps a reopen idle.
    const cleanup = await retainClosureCleanup(target, reason);
    const cancelled = await stateManager.markTaskCancelled(taskId, 'system', { reason: formatTaskTerminalReason(reason), terminalReason: reason });
    if (cancelled && cancelled.state !== TaskStates.CANCELLED) {
      await releaseWithdrawalCleanup(cleanup);
      return null;
    }
    await excludeWithdrawnIssue(target, reason, undefined, cleanup);
    return { status: 'cancelled', reason };
  }
  const latest = await stateManager.getTaskState(taskId);
  if (isStoppedTask(latest)) return { status: 'cancelled', reason: latest.terminalReason };
  return null;
}

/**
 * A skipped job's task ends instead of staying pending; one that already
 * ended, such as a duplicate delivery's completed task, keeps its outcome.
 */
async function terminalizeSkippedTask(context: JobContext, task: TaskStateData | null, terminalReason: TaskTerminalReason): Promise<void> {
  const { stateManager, taskId, correlatedLogger } = context;
  if (task && TERMINAL_TASK_STATES.has(task.state)) return;
  try {
    await stateManager.markTaskCancelled(taskId, 'system', { reason: formatTaskTerminalReason(terminalReason), terminalReason });
  } catch (stateError) {
    correlatedLogger.warn({ taskId, error: (stateError as Error).message }, 'Failed to record the skipped task as cancelled');
  }
}

async function refreshBeforeProcessing(
  context: JobContext, octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>,
): Promise<string[] | JobResult> {
  const { issueRef, AI_DONE_TAG, stateManager, taskId } = context;
  // Workflow and capacity admission can outlive the earlier issue read.
  const latest = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
    owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number,
  }) as unknown as CurrentIssueData;
  const claimed = await skipLateClaim(context, latest);
  if (claimed) return claimed;
  const cancellation = await checkIssueCancellation(context, latest);
  if (cancellation) return cancellation;
  const currentLabels = latest.data.labels.map(label => label.name);
  if (currentLabels.includes(AI_DONE_TAG)) {
    await terminalizeSkippedTask(context, await stateManager.getTaskState(taskId), 'skipped_issue_done');
    return { status: 'skipped', reason: 'Already done', issueNumber: issueRef.number };
  }
  return currentLabels;
}

async function cleanupUserStoppedIssue(
  context: Awaited<ReturnType<typeof initializeJobContext>>,
  reason?: unknown,
): Promise<void> {
  if (context.processingLabelPending) return;
  const { stateManager, taskId, issueRef, AI_PRIMARY_TAG, correlatedLogger } = context;
  try {
    const terminalReason = reason ?? (await stateManager.getTaskState(taskId))?.terminalReason;
    if (terminalReason !== 'cancelled_by_user') return;
    await updateWithdrawnIssueLabels(
      { ...issueRef, kind: 'issue', triggeringLabel: AI_PRIMARY_TAG },
      [AI_PRIMARY_TAG], terminalReason, taskId,
    );
  } catch (error) {
    correlatedLogger.warn({ taskId, error }, 'Failed to clean up user-stopped issue processing label');
  }
}

function prepareIssueRepositoryWorkflow(octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>, issueRef: IssueJobData) {
  return prepareRepositoryWorkflow({
    octokit, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, baseBranch: issueRef.baseBranch, correlationId: issueRef.correlationId,
    defaultBranch: typeof issueRef.repoPayload?.defaultBranch === 'string' ? issueRef.repoPayload.defaultBranch : undefined,
  });
}

export function processGitHubIssueJob(job: Job<IssueJobData>, lifecycle?: IssueExecutionLifecycle): Promise<JobResult> {
  // A task started by an orchestrating goal is charged under the goal session while it runs (#3480).
  return runWithAgentAdmissionParent(parentScopeFromIssueBody(job.data.issuePayload?.body, job.data), () => deferRepositoryWorkflowJob(job, () => processAdmittedIssueJob(job, lifecycle)));
}

async function processAdmittedIssueJob(job: Job<IssueJobData>, lifecycle?: IssueExecutionLifecycle): Promise<JobResult> {
  logger.debug({ jobId: job.id, isChildJob: job.data.isChildJob, hasModelName: !!job.data.modelName }, 'Checking if job should be dispatched');

  if (!job.data.isChildJob) {
    logger.info({ jobId: job.id }, 'Running as matrix dispatcher');
    return await handleDispatch(job);
  }

  const context = await initializeJobContext(job);
  if (lifecycle) {
    await lifecycle.bindTask(context.taskId);
    context.lifecycle = lifecycle;
  }
  const { issueRef, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG } = context;
  if (job.data.issuePublication) {
    const { resumeIssuePublication } = await import('./issuePublication.js');
    return resumeIssuePublication(job, context, job.data.issuePublication, checkIssueCancellation)
      .finally(() => cleanupUserStoppedIssue(context));
  }

  const prepared = await prepareIssueJob(job, context);
  if ('cancelled' in prepared) {
    await cleanupUserStoppedIssue(context, prepared.cancelled.reason);
    return prepared.cancelled;
  }
  const { octokit } = prepared;

  const reportAdmissionError = (error: Error) => handleGenericError(error, job, issueRef, {
    octokit, claudeResult: null, worktreeInfo: undefined, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG,
    dispatchManaged: !!context.lifecycle, processingLabelPending: context.processingLabelPending,
  });
  let policyReadThisAttempt = false;
  try {
    context.repositoryWorkflow = await resolveRepositoryWorkflow(job.data, issueRef.baseBranch, () => {
      policyReadThisAttempt = true;
      return prepareIssueRepositoryWorkflow(octokit, issueRef);
    });
  } catch (error) {
    await reportAdmissionError(error as Error);
    throw nonRetryableRepositoryWorkflowError(error);
  }
  try {
    return await processIssueWithAdmission(job, context, octokit, !policyReadThisAttempt);
  } catch (error) {
    if (error instanceof RepositoryWorkflowCapacityError) {
      await persistRepositoryWorkflowDeferral({
        job, workflow: context.repositoryWorkflow, baseBranch: issueRef.baseBranch, extraData: { repositoryWorkflowDeferred: true },
        stateManager, taskId, correlatedLogger,
        onPersistFailure: reportAdmissionError,
      });
    } else if (isAgentCapacityRefusal(error)) {
      // Deferred before the start comment, worktree and branch push: nothing user-visible to undo.
      await persistAgentCapacityDeferral({
        job, error, stateManager, taskId, correlatedLogger,
        onPersistFailure: reportAdmissionError,
      });
    }
    throw error;
  } finally {
    await cleanupUserStoppedIssue(context);
  }
}

async function handleIssueProcessingError(error: unknown, progress: {
  job: Job<IssueJobData>; context: JobContext; octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>;
  claudeResult: ClaudeCodeResponse | null; worktreeInfo?: WorktreeInfo;
}): Promise<JobResult> {
  const { job, context, octokit, claudeResult, worktreeInfo } = progress;
  const { issueRef, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG, AI_WAITING_TAG } = context;
  const latest = await stateManager.getTaskState(taskId);
  if (isStoppedTask(latest)) {
    if (latest.terminalReason === 'cancelled_by_user') {
      await postCancellationNotice(issueRef, { octokit, claudeResult, worktreeInfo, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG, dispatchManaged: !!context.lifecycle, processingLabelPending: context.processingLabelPending });
    }
    if (['cancelled_issue_closed', 'cancelled_label_removed'].some(reason => reason === latest.terminalReason)) {
      // Another cleanup failure keeps a closure obligation for reconciliation.
      await excludeWithdrawnIssue({ ...issueRef, kind: 'issue', triggeringLabel: context.AI_PRIMARY_TAG, ...preClaimScope(context) }, latest.terminalReason);
    }
    return { status: 'cancelled', reason: latest.terminalReason };
  }
  if (error instanceof UsageLimitError) {
    await handleUsageLimitError(error, job, issueRef, {
      octokit, correlatedLogger, stateManager, taskId,
      AI_PROCESSING_TAG: context.processingLabelPending ? undefined : AI_PROCESSING_TAG, AI_WAITING_TAG, waitForRateLimit: context.lifecycle?.waitForRateLimit
    });
    const afterRetry = await stateManager.getTaskState(taskId);
    if (isStoppedTask(afterRetry)) return { status: 'cancelled', reason: afterRetry.terminalReason };
    return { status: 'requeued', reason: 'rate_limit' };
  } else {
    await handleGenericError(error as Error, job, issueRef, { octokit, claudeResult, worktreeInfo, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG, dispatchManaged: !!context.lifecycle, processingLabelPending: context.processingLabelPending });
    if (isAgentExecutionFailure(error)) context.lifecycle?.candidateProviderRetry(error);
    const isUserCancelled = isUserCancellationError(error);
    if (isUserCancelled) {
      return { status: 'cancelled', reason: 'user_request' };
    }
    throw nonRetryableRepositoryWorkflowError(error);
  }
}

function noteProviderFailure(
  lifecycle: IssueExecutionLifecycle | undefined, outcome: ClaudeCodeResponse | null, published: PostProcessingResult | null,
) {
  if (outcome && !outcome.success && !published?.pr) {
    lifecycle?.candidateProviderRetry(outcome.error, resolveAgentTerminationReason(outcome));
  }
}

async function processIssueWithAdmission(
  job: Job<IssueJobData>, context: JobContext, octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>,
  /** The policy is a snapshot from an earlier attempt, not read from the base branch by this one. */
  reusedWorkflowSnapshot: boolean,
): Promise<JobResult> {
  const { jobId, issueRef, correlationId, correlatedLogger, stateManager, taskId, AI_PROCESSING_TAG, AI_DONE_TAG, AI_PRIMARY_TAG } = context;
  // A withdrawn or skipped issue ends before admission, so it never holds
  // repository capacity; deferred attempts repeat these checks on re-entry.
  let currentIssueData: CurrentIssueData;
  let currentLabels: string[];
  try {
    currentIssueData = await withRetry(() => octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number,
      mediaType: { format: 'full' }
    }), { ...retryConfigs.githubApi, correlationId }, `get_issue_${issueRef.number}`) as unknown as CurrentIssueData;

    const claimed = await skipLateClaim(context, currentIssueData);
    if (claimed) return claimed;
    const cancellation = await checkIssueCancellation(context, currentIssueData);
    if (cancellation) return cancellation;
    currentLabels = currentIssueData.data.labels.map(label => label.name);
    // A published done marker skips this job, so owed no-change completions are finished first.
    const owedCompletions = currentLabels.includes(AI_DONE_TAG) ? await readNoChangeCompletions(issueRef) : [];
    if (owedCompletions.length) {
      const { replayNoChangeCompletion } = await import('./noChangeCompletion.js');
      for (const held of owedCompletions) {
        currentLabels = await replayNoChangeCompletion({ octokit, issueRef, currentLabels, held, correlatedLogger });
      }
    }
    const ownTask = await stateManager.getTaskState(taskId);
    // Durable jobs already hold an exact generation claim; their models
    // intentionally have different correlation IDs. Legacy delays need proof
    // that a sibling's completion still belongs to this request.
    const staleRetry = currentLabels.includes(AI_DONE_TAG) && issueRef.isRetryFromRateLimit && issueRef.hasDispatchSibling
      && !context.lifecycle && !await ownsAdmittedIssueRequest(issueRef, AI_PRIMARY_TAG);
    const labelCheck = checkLabelConditions(currentLabels, context, ownTask?.state, staleRetry);
    if (labelCheck.skip) {
      await terminalizeSkippedTask(context, ownTask, labelCheck.terminalReason ?? 'skipped_issue_done');
      return { status: 'skipped', reason: labelCheck.reason, issueNumber: issueRef.number };
    }
    // Admitted work answers a newer request of its trigger: an older request's retained
    // no-change completion for that trigger must no longer mark the plan issue merged or
    // publish its marker. Another trigger's owed completion is independent and kept.
    await admitNoChangeRequest(issueRef, { requestId: noChangeRequestId(issueRef), triggeringLabel: AI_PRIMARY_TAG });
  } catch (error) {
    return handleIssueProcessingError(error, { job, context, octokit, claudeResult: null });
  }
  // The direct agent is known (a synthetic request selects its member now): a
  // saturated agent defers the job here, before it takes a repository slot or
  // does any user-visible work. The chosen member is kept on the job until it runs.
  let agentCapacity: Awaited<ReturnType<typeof checkJobAgentCapacity>>;
  try {
        agentCapacity = await checkJobAgentCapacity(job, [{ agentAlias: context.agentAlias, model: context.modelName }], { taskId });
    await admitAgentCapacity(job, { keepSelections: true });
  } catch (error) {
    if (isAgentCapacityRefusal(error)) throw error;
    return handleIssueProcessingError(error, { job, context, octokit, claudeResult: null });
  }
  const worktreeAuthority = context.lifecycle?.worktreeAuthority;
  return runWithJobAgentCapacity(agentCapacity, () => withRepositoryWorkflowAdmission({
    workflow: context.repositoryWorkflow, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName,
    redisClient, taskId, stateManager, correlatedLogger, job,
  }, async (): Promise<JobResult> => withIssueRunCostCap(job, context, octokit, async (costGuard): Promise<JobResult> => {
    // Successful admission ends this capacity wait; subsequent execution failures
    // retain the existing ordinary retry behavior and reload the base policy.
    const refreshWorkflow = !!job.data.repositoryWorkflowDeferred && reusedWorkflowSnapshot;
    if (job.data.repositoryWorkflowDeferred || job.data.agentCapacitySelections) {
      // The pinned synthetic member now runs; a later ordinary retry selects afresh.
      await job.updateData({ ...job.data, repositoryWorkflowDeferred: false, ...CLEARED_REPOSITORY_WORKFLOW_DEFERRAL, agentCapacitySelections: undefined });
    }
    currentLabels = await restoreIssueRateLimitLabels(context, currentLabels, octokit, job.data.isRetryFromRateLimit);

    let localRepoPath: string | undefined;
    let worktreeInfo: WorktreeInfo | undefined;
    let claudeResult: ClaudeCodeResponse | null = null;
    let postProcessingResult: PostProcessingResult | null = null;
    let commitResult: CommitResult | null = null;
    let finishIssueUpdates: FinishIssueUpdates | undefined;
    let issuePublication: IssuePublicationCheckpoint | undefined;

    try {
      // The snapshot that requested admission can be many deferrals old. Run hooks,
      // instructions and validation from the base head the worktree now starts from.
      if (refreshWorkflow) {
        context.repositoryWorkflow = await prepareIssueRepositoryWorkflow(octokit, issueRef);
        // A refusal here defers with the refreshed policy saved in context.repositoryWorkflow.
        await reconcileRepositoryWorkflowAdmission(context.repositoryWorkflow);
        await costGuard.setWorkflowCap(context.repositoryWorkflow?.config.limits?.max_cost_usd);
      }
      if (context.processingLabelPending) {
        const check = await refreshBeforeProcessing(context, octokit);
        if (!Array.isArray(check)) return check;
        currentLabels = check;
      }
      const stopped = await startIssueProcessing(context, currentLabels, octokit);
      if (stopped) return stopped;

      const updatedIssueRef: IssueJobData = { ...issueRef, title: `New Issue: ${currentIssueData.data.title}`, subtitle: `Preparing a PR for issue #${issueRef.number}` };
      await updateTaskTitleInStorage(taskId, updatedIssueRef, stateManager, correlatedLogger);
      await job.updateProgress(25);

      const repoValidation: RepoValidationResult = issueRef.repoPayload ? { isValid: true, repoData: issueRef.repoPayload as unknown as RepoValidationResult['repoData'] } : await validateRepositoryInfo({ repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, number: issueRef.number }, octokit, correlationId);
      const githubToken = await octokit.auth({ type: "installation" }) as GitHubToken;
      const repoUrl = getRepoUrl(issueRef);

      try {
        await withStagedIssueAuthority(worktreeAuthority, () => ensureGitRepository(correlatedLogger));
        localRepoPath = await withStagedIssueAuthority(worktreeAuthority, () => ensureRepoCloned({ repoUrl, owner: issueRef.repoOwner, repoName: issueRef.repoName, authToken: githubToken.token }));
        await job.updateProgress(50);

        const worktreeResult = await executeWorktreeOperations({
          job, context, octokit, currentIssueData, repoValidation, githubToken, repoUrl, localRepoPath
        });
        worktreeInfo = worktreeResult.worktreeInfo;
        claudeResult = worktreeResult.claudeResult;
        postProcessingResult = worktreeResult.postProcessingResult;
        commitResult = worktreeResult.commitResult;
        finishIssueUpdates = worktreeResult.finishIssueUpdates;
        issuePublication = worktreeResult.issuePublication;

      } finally {
        // A pull request found or recreated here decides the run's outcome.
        if (!issuePublication) postProcessingResult = await withStagedIssueAuthority(worktreeAuthority, () => performFinalValidation({ retainReservedWorktree: !!worktreeAuthority, finishIssueUpdates, claudeResult: claudeResult || undefined, worktreeInfo, issueRef, octokit, postProcessingResult, commitResult, repoValidation, AI_PROCESSING_TAG, AI_DONE_TAG, localRepoPath: localRepoPath || '', jobId, correlationId, correlatedLogger, taskId, stateManager, currentIssueData, PR_LABEL: context.PR_LABEL, modelName: context.modelName })) ?? postProcessingResult;
      }

      if (issuePublication) return finishPublicationDeferral({ job, context, issuePublication, worktreeInfo, localRepoPath, claudeResult });
      await job.updateProgress(100);
      await markTaskComplete({
        dispatchManaged: !!context.lifecycle,
        stateManager,
        taskId,
        issueRef,
        currentIssueLabels: currentLabels,
        claudeResult,
        postProcessingResult,
        commitResult,
        correlatedLogger
      });
      noteProviderFailure(context.lifecycle, claudeResult, postProcessingResult);
      return buildFinalResult(issueRef, localRepoPath || '', { worktreeInfo, claudeResult, postProcessingResult, commitResult });

    } catch (error) {
      if (isQueueDeferral(error)) throw error;
      return handleIssueProcessingError(error, { job, context, octokit, claudeResult, worktreeInfo });
    }
  })));
}

/**
 * Runs the issue under its spend cap. A cap that cannot be resolved fails the
 * attempt through the issue's error handling before any agent starts.
 */
async function withIssueRunCostCap(
  job: Job<IssueJobData>, context: JobContext, octokit: Awaited<ReturnType<typeof getAuthenticatedClient>>,
  operation: (guard: RunCostGuard) => Promise<JobResult>,
): Promise<JobResult> {
  let started = false;
  try {
    return await withRunCostCap(await issueRunCostCapTarget(job.data, context, () => octokit as unknown as CommentOctokit), guard => {
      started = true;
      return operation(guard);
    }, issueRunCostCapDeps());
  } catch (error) {
    // The run's own failures are already handled inside it.
    if (started) throw error;
    return handleIssueProcessingError(error, { job, context, octokit, claudeResult: null });
  }
}

export { processGitHubIssueJob as default };
