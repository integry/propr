import { fetchUsageMetrics } from './taskHistoryUsage.js';
import { loadAgentRunsByTask, taskModelIdentity } from './taskModelIdentity.js';
import type { Response } from 'express';
import { readGitHubTokenScopes, redactVisualPreviewValue } from '@propr/core';
import { loadTaskBudget } from './taskBudget.js';
import type { FlatRequest } from '../requestTypes.js';
import { RedisClientType } from 'redis';
import { Queue, Job } from 'bullmq';
import { Knex } from 'knex';
import { sendSafeJson } from './jsonResponse.js';
import { sendTaskNotFound, taskReferenceExists } from './taskExistence.js';
import { previewMediaReader, projectTaskPreviewMedia } from '../services/previewMediaProjection.js';
import { attemptLineageFields, loadAttemptLineage } from './taskAttemptLineage.js';
import { automationTaskKind } from './automationTaskKind.js';
import { followupDestination, loadFollowupDestination, type FollowupTaskRecord } from './followupThread.js';

interface JobData {
    repoOwner?: string; repoName?: string; number?: number;
    pullRequestNumber?: number; title?: string; subtitle?: string;
    comments?: unknown[]; modelName?: string; agentAlias?: string;
}

interface JobReturnValue {
    issueTitle?: string; modelName?: string;
    claudeResult?: {
        sessionId: string; conversationId?: string; executionTime?: number;
        success?: boolean; conversationLog?: unknown[]; model?: string;
    };
    postProcessing?: { success?: boolean; pr?: { number: number; url: string } };
}

interface TaskHistoryRoutesDeps { redisClient: RedisClientType; taskQueue: Queue; db: Knex; previewReader?: typeof previewMediaReader }

export function createTaskHistoryRoutes(deps: TaskHistoryRoutesDeps) {
  const { redisClient, taskQueue, db, previewReader = previewMediaReader } = deps;

  async function getTaskHistory(req: FlatRequest, res: Response): Promise<void> {
    try {
      const { taskId } = req.params;

      const dbResult = await getHistoryFromDb(db, taskId, previewReader);
      if (dbResult) {
        if (dbResult.history.some(entry => (entry.metadata as {event?: string} | undefined)?.event === 'github.token_scope')) {
          const info = dbResult.taskInfo;
          const visible = req.authorization?.role === 'admin' && req.authorization.permissions.includes('instance.manage_settings') ? 'all' : [`${info.repoOwner}/${info.repoName}`];
          info.githubGrants = await readGitHubTokenScopes(db, [taskId], visible);
        }
        const budget = await loadTaskBudget(db, redisClient, taskId, dbResult.history);
        sendSafeJson(res, redactVisualPreviewValue({ taskId, ...dbResult, ...(budget ? { budget } : {}) }));
        return;
      }
      let history: Array<Record<string, unknown>> = [];
      let taskInfo: Record<string, unknown> | null = null;
      const redisResult = await getHistoryFromRedis(redisClient, taskId);
      if (redisResult) { history = redisResult.history; taskInfo = redisResult.taskInfo; }
      let found = redisResult !== null;
      if (history.length === 0 && taskQueue) {
        const queueResult = await getHistoryFromQueue(taskQueue, taskId);
        if (queueResult) { found = true; if (!taskInfo) taskInfo = queueResult.taskInfo; history = queueResult.history; }
      }
      // An id ProPR has no row, live state or job for is not a pending task.
      if (!found && !await taskReferenceExists({ db, redisClient, taskQueue }, taskId)) { sendTaskNotFound(res); return; }
      // A task read from live state or the queue still follows up through its persisted row.
      const followupTarget = taskInfo && await loadFollowupDestination(db, taskId);
      if (taskInfo && followupTarget) taskInfo.followupTarget = followupTarget;
      const budget = await loadTaskBudget(db, redisClient, taskId, history);
      sendSafeJson(res, redactVisualPreviewValue({ taskId, history, taskInfo, ...(budget ? { budget } : {}) }));
    } catch (error) {
      console.error('Error in /api/task/:taskId/history:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  }

  return { getTaskHistory };
}

function buildTaskInfoFromDb(
  taskId: string,
  task: Record<string, unknown>,
  jobData: ReturnType<typeof parseJobData>
): Record<string, unknown> {
  const [repoOwner, repoName] = (task.repository as string).split('/');
  const { title, subtitle, pullRequestNumber, issueNumber, commandMode, hasUltrafixMeta, agentAlias } = jobData;
  const isPr = task.task_type === 'pr-comment' || taskId.startsWith('pr-comments-batch-') || !!pullRequestNumber;

  const taskInfo: Record<string, unknown> = {
    repoOwner,
    repoName,
    number: (isPr && pullRequestNumber) || task.issue_number,
    type: isPr ? 'pr-comment' : (task.task_type || 'issue'),
    correlationId: task.correlation_id,
    title,
    subtitle,
    modelName: task.model_name,
    agentAlias
  };

  if (isPr && issueNumber) taskInfo.issueNumber = issueNumber;
  const taskKind = automationTaskKind(taskId, task.task_type);
  if (taskKind) taskInfo.taskKind = taskKind;
  if (commandMode) taskInfo.commandMode = commandMode;
  if (hasUltrafixMeta) taskInfo.ultrafixCycle = true;
  const followupTarget = followupDestination(task as unknown as FollowupTaskRecord);
  if (followupTarget) taskInfo.followupTarget = followupTarget;
  return { ...taskInfo, ...attemptLineageFields(task) };
}

async function getHistoryFromDb(db: Knex, taskId: string, previewReader: typeof previewMediaReader): Promise<{
  history: Array<Record<string, unknown>>;
  taskInfo: Record<string, unknown>;
  usageMetrics: Record<string, unknown> | null;
  usageMetricRecords: Array<{ agent: string; metricKey: string; metricValue: number }>;
  previewMedia?: Awaited<ReturnType<typeof projectTaskPreviewMedia>>;
} | null> {
  try {
    const task = await db('tasks').where({ task_id: taskId }).first();
    const historyRecords = await db('task_history').where({ task_id: taskId }).orderBy('timestamp', 'asc');
    if (!task || historyRecords.length === 0) return null;

    const taskInfo = buildTaskInfoFromDb(taskId, task, parseJobData(task.initial_job_data));

    const [llmExecutions, usage, previewMedia, attemptLineage, agentRuns] = await Promise.all([
      db('llm_executions').where({ task_id: taskId }).orderBy('start_time', 'asc'),
      fetchUsageMetrics(db, taskId),
      projectTaskPreviewMedia(task, historyRecords, previewReader),
      loadAttemptLineage(db, taskId, task),
      loadAgentRunsByTask(db, [task]),
    ]);
    if (attemptLineage) taskInfo.attemptLineage = attemptLineage;

    const executionsByHistoryId = new Map<number, Record<string, unknown>>();
    const executionsBySessionId = new Map<string, Record<string, unknown>>();
    llmExecutions.forEach((exec: Record<string, unknown>) => {
      if (exec.history_id) executionsByHistoryId.set(exec.history_id as number, exec);
      if (exec.session_id) executionsBySessionId.set(exec.session_id as string, exec);
    });
    const history = historyRecords.map((record: Record<string, unknown>) =>
      mapDbHistoryRecord(record, executionsByHistoryId, executionsBySessionId)
    );

    Object.assign(taskInfo, taskModelIdentity(task, historyRecords, llmExecutions, agentRuns.get(taskId)));
    applyMetadataFlags(taskInfo, history);

    return { history, taskInfo, ...usage, ...(previewMedia.length ? { previewMedia } : {}) };
  } catch (error) {
    console.error('Error fetching task history from SQLite:', error);
    return null;
  }
}

function extractIssueNumberFromTitle(title: string | null | undefined): number | null {
  if (!title) return null;
  const issueMatch = title.match(/(?:closes|fixes|resolves|addresses)\s+#(\d+)/i);
  return issueMatch ? parseInt(issueMatch[1], 10) : null;
}

function resolveAgentAlias(jobData: Record<string, unknown>, ref: Record<string, unknown> | undefined): string | null {
  return (jobData.agentAlias as string | undefined) ?? (ref?.agentAlias as string | undefined) ?? null;
}

function parseJobData(initialJobData: unknown): { title: string | null; subtitle: string | null; pullRequestNumber: number | null; issueNumber: number | null; commandMode: string | null; hasUltrafixMeta: boolean; agentAlias: string | null } {
  let title = null, subtitle = null, pullRequestNumber = null, issueNumber = null, commandMode = null;
  let agentAlias = null;
  let hasUltrafixMeta = false;
  if (initialJobData) {
    try {
      const jobData = typeof initialJobData === 'string' ? JSON.parse(initialJobData) : initialJobData;
      const ref = jobData.issueRef as Record<string, unknown> | undefined;
      title = jobData.title || ref?.title || null;
      subtitle = jobData.subtitle || null;
      pullRequestNumber = jobData.pullRequestNumber || ref?.pullRequestNumber || null;
      issueNumber = jobData.issueNumber || ref?.issueNumber || null;
      commandMode = jobData.commandMode || null;
      agentAlias = resolveAgentAlias(jobData, ref);
      hasUltrafixMeta = !!jobData.ultrafixMeta;
      if (!title && ref) title = ref.title;
      if (!issueNumber && title) issueNumber = extractIssueNumberFromTitle(title);
    } catch (e) { console.error('Failed to parse initial_job_data', e); }
  }
  return { title, subtitle, pullRequestNumber, issueNumber, commandMode, hasUltrafixMeta, agentAlias };
}

function mapDbHistoryRecord(
  record: Record<string, unknown>,
  executionsByHistoryId: Map<number, Record<string, unknown>>,
  executionsBySessionId: Map<string, Record<string, unknown>>
): Record<string, unknown> {
  const historyItem: Record<string, unknown> = {
    state: record.state,
    timestamp: record.timestamp,
    reason: record.reason
  };

  let metadata: Record<string, unknown> | null = record.metadata
    ? (typeof record.metadata === 'string' ? JSON.parse(record.metadata) : record.metadata as Record<string, unknown>)
    : null;

  let execution = executionsByHistoryId.get(record.history_id as number);
  if (!execution && metadata?.sessionId) execution = executionsBySessionId.get(metadata.sessionId as string);

  if (execution) {
    metadata = enrichMetadataWithExecution(metadata || {}, execution);
    if (execution.session_id) {
      historyItem.promptPath = `/api/execution/${execution.session_id}/prompt`;
      historyItem.logsPath = `/api/execution/${execution.session_id}/logs`;
    }
  } else if (metadata?.sessionId) {
    historyItem.promptPath = `/api/execution/${metadata.sessionId}/prompt`;
    historyItem.logsPath = `/api/execution/${metadata.sessionId}/logs`;
  }
  if (metadata) historyItem.metadata = metadata;
  return historyItem;
}

function enrichMetadataWithExecution(
  metadata: Record<string, unknown>,
  execution: Record<string, unknown>
): Record<string, unknown> {
  return {
    ...metadata,
    sessionId: execution.session_id,
    conversationId: execution.conversation_id,
    model: execution.model_name,
    duration: execution.duration_ms,
    success: execution.success,
    conversationTurns: execution.num_turns,
    tokenUsage: {
      input_tokens: execution.input_tokens ?? null,
      output_tokens: execution.output_tokens ?? null,
      cache_creation_input_tokens: execution.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: execution.cache_read_input_tokens ?? null
    }
  };
}

// Search from the end to find the latest/current metadata value rather than the earliest.
// This matters for ultrafix flows that alternate review/fix states.
function findLatestMetadata(
  historyEntries: Array<Record<string, unknown>>
): { commandMode?: unknown; ultrafixCycle?: boolean } {
  let commandMode: unknown;
  let ultrafixCycle: boolean | undefined;
  for (let i = historyEntries.length - 1; i >= 0; i--) {
    const h = historyEntries[i];
    if (!h.metadata || typeof h.metadata !== 'object') continue;
    const meta = h.metadata as Record<string, unknown>;
    if (commandMode === undefined && 'commandMode' in meta) commandMode = meta.commandMode;
    const cycle = meta.ultrafixCycle;
    if (ultrafixCycle === undefined && (cycle === true
      || (typeof cycle === 'number' && Number.isSafeInteger(cycle) && cycle > 0))) ultrafixCycle = true;
    if (commandMode !== undefined && ultrafixCycle !== undefined) break;
  }
  return { commandMode, ultrafixCycle };
}

function resolveIssueNumber(ref: Record<string, unknown>): number | null {
  const direct = ref.issueNumber as number | null | undefined;
  if (direct) return direct;
  return extractIssueNumberFromTitle(ref.title as string | null | undefined);
}

function resolveTaskTypeAndIssue(
  taskId: string,
  ref: Record<string, unknown>
): { type: string; issueNumber?: number } {
  const isPr = taskId.startsWith('pr-comments-batch-') || !!ref.pullRequestNumber;
  // An automation run's task has no issue; its live state keeps its own type.
  if (!isPr) return { type: ref.type === 'agent-run' ? 'agent-run' : 'issue' };
  const issueNumber = resolveIssueNumber(ref) ?? undefined;
  return { type: 'pr-comment', issueNumber };
}

function applyMetadataFlags(
  taskInfo: Record<string, unknown>,
  historyEntries: Array<Record<string, unknown>>
): void {
  const { commandMode, ultrafixCycle } = findLatestMetadata(historyEntries);
  if (commandMode) taskInfo.commandMode = commandMode;
  if (ultrafixCycle) taskInfo.ultrafixCycle = true;
}

function buildTaskInfoFromState(
  taskId: string,
  ref: Record<string, unknown>,
  historyEntries: Array<Record<string, unknown>>
): Record<string, unknown> {
  const { type, issueNumber } = resolveTaskTypeAndIssue(taskId, ref);
  const number = type === 'pr-comment' ? ref.pullRequestNumber || ref.number : ref.number;
  const taskInfo: Record<string, unknown> = {
    repoOwner: ref.repoOwner, repoName: ref.repoName, number,
    type, comments: ref.comments,
    title: ref.title || null, subtitle: ref.subtitle || null,
    modelName: ref.modelName, agentAlias: ref.agentAlias
  };
  if (issueNumber) taskInfo.issueNumber = issueNumber;
  const taskKind = automationTaskKind(taskId, type);
  if (taskKind) taskInfo.taskKind = taskKind;
  Object.assign(taskInfo, taskModelIdentity({ task_id: taskId, initial_job_data: ref, model_name: ref.modelName }, historyEntries));
  applyMetadataFlags(taskInfo, historyEntries);
  return taskInfo;
}

function enrichRedisHistoryItem(item: Record<string, unknown>): Record<string, unknown> {
  const enrichedItem = { ...item };
  const metadata = item.metadata as Record<string, unknown> | undefined;
  if (metadata?.sessionId) {
    enrichedItem.promptPath = `/api/execution/${metadata.sessionId}/prompt`;
    enrichedItem.logsPath = `/api/execution/${metadata.sessionId}/logs`;
  }
  return enrichedItem;
}

async function getHistoryFromRedis(
  redisClient: RedisClientType,
  taskId: string
): Promise<{ history: Array<Record<string, unknown>>; taskInfo: Record<string, unknown> | null } | null> {
  const stateData = await redisClient.get(`worker:state:${taskId}`);
  if (!stateData) return null;
  try {
    const state = JSON.parse(stateData) as { history?: Array<Record<string, unknown>>; issueRef?: Record<string, unknown> };
    const history = (state.history || []).map(enrichRedisHistoryItem);
    const taskInfo = state.issueRef
      ? buildTaskInfoFromState(taskId, state.issueRef as Record<string, unknown>, state.history || [])
      : null;
    return { history, taskInfo };
  } catch (e) {
    console.error('Error parsing state data:', e);
    return null;
  }
}

async function getHistoryFromQueue(
  taskQueue: Queue,
  taskId: string
): Promise<{ history: Array<Record<string, unknown>>; taskInfo: Record<string, unknown> | null } | null> {
  try {
    const job = await taskQueue.getJob(taskId) as Job<JobData, JobReturnValue> | undefined;
    if (!job) return null;

    const taskInfo = buildTaskInfoFromJob(job, taskId);
    const history = buildHistoryFromJob(job);
    if (taskInfo) Object.assign(taskInfo, taskModelIdentity({ task_id: taskId, initial_job_data: job.data, model_name: job.data?.modelName }, history));

    return { history, taskInfo };
  } catch (e) {
    console.error('Error getting job data:', e);
    return null;
  }
}

function buildTaskInfoFromJob(job: Job<JobData, JobReturnValue>, taskId: string): Record<string, unknown> | null {
  if (!job.data?.repoOwner || !job.data?.repoName) return null;
  const isPr = taskId.startsWith('pr-comments-batch-') || !!job.data.pullRequestNumber;
  const taskInfo: Record<string, unknown> = {
    repoOwner: job.data.repoOwner, repoName: job.data.repoName,
    number: job.data.pullRequestNumber || job.data.number,
    type: isPr ? 'pr-comment' : 'issue', comments: job.data.comments,
    title: job.data.title || null, subtitle: job.data.subtitle || null,
    modelName: job.data?.modelName, agentAlias: job.data?.agentAlias
  };
  if (isPr) {
    const issueNumber = (job.data as Record<string, unknown>).issueNumber as number | null | undefined
      || extractIssueNumberFromTitle(job.data.title);
    if (issueNumber) taskInfo.issueNumber = issueNumber;
  }
  const jobDataRecord = job.data as Record<string, unknown>;
  if (jobDataRecord.commandMode) {
    taskInfo.commandMode = jobDataRecord.commandMode;
  }
  if (jobDataRecord.ultrafixMeta) {
    taskInfo.ultrafixCycle = true;
  }
  return taskInfo;
}

function buildHistoryFromJob(job: Job<JobData, JobReturnValue>): Array<Record<string, unknown>> {
  const history: Array<Record<string, unknown>> = [];
  history.push({ state: 'PENDING', timestamp: new Date(job.timestamp).toISOString(), message: 'Task created and queued' });
  if (job.processedOn) {
    history.push({ state: 'PROCESSING', timestamp: new Date(job.processedOn).toISOString(), message: 'Task processing started' });
  }
  if (job.returnvalue?.claudeResult) addClaudeHistoryEntries(history, job);
  if (job.returnvalue?.postProcessing) addPostProcessingEntry(history, job);
  if (job.finishedOn) addCompletionEntry(history, job);
  return history;
}

function addClaudeHistoryEntries(history: Array<Record<string, unknown>>, job: Job<JobData, JobReturnValue>): void {
  const claudeResult = job.returnvalue!.claudeResult!;
  const claudeStartTime = job.processedOn ? new Date(job.processedOn).getTime() : job.timestamp;

  history.push({
    state: 'CLAUDE_EXECUTION',
    timestamp: new Date(claudeStartTime + 1000).toISOString(),
    message: `Claude AI processing started with model: ${job.returnvalue!.modelName || 'claude'}`,
    promptPath: `/api/execution/${claudeResult.sessionId}/prompt`,
    logsPath: `/api/execution/${claudeResult.sessionId}/logs`,
    metadata: {
      model: job.returnvalue!.modelName,
      sessionId: claudeResult.sessionId,
      conversationId: claudeResult.conversationId
    }
  });

  if (claudeResult.executionTime) {
    const claudeEndTime = claudeStartTime + claudeResult.executionTime;
    history.push({
      state: 'CLAUDE_COMPLETED',
      timestamp: new Date(claudeEndTime).toISOString(),
      message: claudeResult.success ? 'Claude execution completed successfully' : 'Claude execution failed',
      promptPath: `/api/execution/${claudeResult.sessionId}/prompt`,
      logsPath: `/api/execution/${claudeResult.sessionId}/logs`,
      metadata: {
        duration: claudeResult.executionTime,
        success: claudeResult.success,
        conversationTurns: claudeResult.conversationLog?.length || 0,
        sessionId: claudeResult.sessionId,
        conversationId: claudeResult.conversationId,
        model: claudeResult.model
      }
    });
  }
}

function addPostProcessingEntry(history: Array<Record<string, unknown>>, job: Job<JobData, JobReturnValue>): void {
  const pp = job.returnvalue!.postProcessing!;
  history.push({
    state: 'POST_PROCESSING',
    timestamp: new Date((job.finishedOn || Date.now()) - 5000).toISOString(),
    message: pp.success ? 'Creating pull request' : 'Post-processing failed',
    metadata: pp.pr ? {
      pullRequest: {
        number: pp.pr.number,
        url: pp.pr.url
      }
    } : undefined
  });
}

function addCompletionEntry(history: Array<Record<string, unknown>>, job: Job<JobData, JobReturnValue>): void {
  history.push({
    state: job.failedReason ? 'FAILED' : 'COMPLETED',
    timestamp: new Date(job.finishedOn!).toISOString(),
    message: job.failedReason || 
            (job.returnvalue?.postProcessing?.pr ? 
              `Task completed successfully. PR #${job.returnvalue.postProcessing.pr.number} created` : 
              'Task completed successfully'),
    metadata: job.failedReason ? { error: job.failedReason } : undefined
  });
}
