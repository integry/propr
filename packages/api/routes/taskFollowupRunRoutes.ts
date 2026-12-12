import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { FOLLOWUP_DISPATCH_ID_REGEX, validateTaskId } from './validation.js';
import { readDurableFollowupRuns } from './durableFollowupRuns.js';

/** A run a follow-up's issue retry started, as the page that sent it reads it. */
export interface FollowupRun {
  taskId: string;
  /** The run's latest recorded state, lowercased; `queued` until it records one. */
  status: string;
}

interface RetryJobData {
  durableDispatchId?: unknown;
  retryCommentId?: unknown;
  retryRequesterId?: unknown;
}

function retryJobData(value: unknown): RetryJobData | null {
  if (value && typeof value === 'object') return value as RetryJobData;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as RetryJobData : null;
  } catch {
    return null;
  }
}

function commentIdOf(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * The runs a follow-up's issue retry started. A run is this request's only
 * when it is another run of the same repository and issue, and the job that
 * started it carried the request's own comment for the signed-in requester:
 * another user's retry, a later trigger or an unrelated run of the issue is
 * never returned. It only reads what the worker recorded when the run began,
 * so a request whose run has not started yet has none; it never posts,
 * queues or changes anything.
 */
export async function findFollowupRuns(db: Knex, source: { task_id: string; repository: string; issue_number: number }, request: { commentId: number; userId: string }): Promise<FollowupRun[]> {
  const rows = await db('tasks')
    .where({ repository: source.repository, issue_number: source.issue_number })
    .whereNot({ task_id: source.task_id })
    .whereNotNull('replay_job_data')
    .select('task_id', 'replay_job_data') as Array<{ task_id: string; replay_job_data: unknown }>;
  const owned = rows.filter(row => {
    const data = retryJobData(row.replay_job_data);
    // A durable child also carries its posted comment for the worker. Only
    // the dispatch lookup verifies its exact source task and job binding.
    return data?.retryCommentId === request.commentId && data.durableDispatchId === undefined
      && data.retryRequesterId !== undefined && String(data.retryRequesterId) === request.userId;
  });
  const runs: FollowupRun[] = [];
  for (const row of owned) {
    const latest = await db('task_history').where({ task_id: row.task_id }).orderBy('history_id', 'desc').first('state') as { state?: string } | undefined;
    runs.push({ taskId: row.task_id, status: String(latest?.state ?? 'queued').toLowerCase() });
  }
  return runs.sort((a, b) => a.taskId.localeCompare(b.taskId));
}

function validFollowupLookup(query: Request['query'], commentId: number | null, dispatchId: string | null): boolean {
  return commentId !== null ? query.dispatchId === undefined : dispatchId !== null && query.commentId === undefined;
}

function dispatchIdOf(value: unknown): string | null {
  return typeof value === 'string' && FOLLOWUP_DISPATCH_ID_REGEX.test(value) ? value : null;
}

export function createTaskFollowupRunRoutes({ db }: { db: Knex }) {
  async function getFollowupRuns(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unable to determine requesting user ID' });
        return;
      }
      const { taskId } = req.params;
      const taskIdValidation = validateTaskId(taskId);
      if (!taskIdValidation.valid) {
        res.status(400).json({ error: taskIdValidation.error });
        return;
      }
      const commentId = commentIdOf(req.query.commentId);
      const dispatchId = dispatchIdOf(req.query.dispatchId);
      if (!validFollowupLookup(req.query, commentId, dispatchId)) {
        res.status(400).json({ error: 'Provide exactly one valid commentId or dispatchId from the follow-up receipt' });
        return;
      }
      const source = await db('tasks').where({ task_id: String(taskId) }).first('task_id', 'repository', 'issue_number') as
        { task_id: string; repository: string; issue_number: number | null } | undefined;
      if (!source) {
        res.status(404).json({ error: 'Task not found' });
        return;
      }
      if (dispatchId) {
        const receipt = source.issue_number
          ? await readDurableFollowupRuns(db, { ...source, issue_number: source.issue_number }, dispatchId, String(userId))
          : null;
        if (!receipt) { res.status(404).json({ error: 'Follow-up receipt not found' }); return; }
        res.json({ sourceTaskId: source.task_id, ...receipt });
        return;
      }
      const runs = source.issue_number && commentId !== null
        ? await findFollowupRuns(db, { ...source, issue_number: source.issue_number }, { commentId, userId: String(userId) })
        : [];
      res.json({ sourceTaskId: source.task_id, commentId, runs });
    } catch (error) {
      console.error('Error reading follow-up runs:', error);
      res.status(500).json({ error: 'Failed to read follow-up runs' });
    }
  }

  return { getFollowupRuns };
}
