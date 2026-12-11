import type { Knex } from 'knex';

interface SourceTask { task_id: string; repository: string; issue_number: number }

function objectOf(value: unknown): Record<string, unknown> | null {
  try {
    const data: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Resolve one immutable receipt, never the active generation or the latest task on the issue.
 * The dispatch UUID alone is not authority: the accepted intent binds the source task, and the
 * parent's immutable payload binds the signed-in actor and exact repository/issue. */
export async function readDurableFollowupRuns(db: Knex, source: SourceTask, dispatchId: string, userId: string) {
  const parent = await db('issue_dispatch_attempts as attempt')
    .join('issue_dispatch_jobs as job', 'job.dispatch_id', 'attempt.id')
    .where({ 'attempt.id': dispatchId, 'job.kind': 'parent' })
    .first('attempt.intent', 'attempt.settled_at', 'job.payload', 'job.runtime_payload');
  if (!parent || !ownsReceipt(parent, source, userId)) return null;

  const runs = await db('issue_dispatch_jobs as job')
    .join('tasks as task', function () {
      this.on('task.task_id', '=', 'job.task_key').andOn('task.job_id', '=', 'job.id');
    })
    .where({ 'job.dispatch_id': dispatchId, 'job.kind': 'execution', 'task.issue_number': source.issue_number })
    .whereRaw('lower(task.repository) = ?', [source.repository.toLowerCase()])
    .whereNot('task.task_id', source.task_id)
    .distinct('task.task_id as taskId')
    .select(db.raw("(SELECT lower(state) FROM task_history WHERE task_id = task.task_id ORDER BY history_id DESC LIMIT 1) AS latestState"))
    .orderBy('task.task_id') as Array<{ taskId: string; latestState: string | null }>;
  const commentId = objectOf(parent.runtime_payload)?.retryCommentId;
  return {
    dispatchId, posted: typeof commentId === 'number' && Number.isSafeInteger(commentId) && commentId > 0,
    settled: parent.settled_at != null,
    runs: runs.map(run => ({ taskId: run.taskId, status: run.latestState ?? 'queued' })),
  };
}

function ownsReceipt(row: { intent: unknown; payload: unknown }, source: SourceTask, userId: string): boolean {
  const request = objectOf(objectOf(row.intent)?.request);
  if (request?.kind !== 'followup' || request.sourceTask !== source.task_id) return false;
  const payload = objectOf(row.payload);
  if (payload?.retryRequesterId !== userId || payload.userId !== userId || payload.number !== source.issue_number) return false;
  return typeof payload.repoOwner === 'string' && typeof payload.repoName === 'string'
    && `${payload.repoOwner}/${payload.repoName}`.toLowerCase() === source.repository.toLowerCase();
}
