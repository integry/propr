import type { Knex } from 'knex';

const labels = new Map([
  ['inspecting', 'Inspecting the task'], ['editing', 'Editing the implementation'],
  ['testing', 'Checking the implementation'], ['preview', 'Preparing a preview'],
  ['reporting', 'Preparing the final report'],
]);
const active = new Set(['processing', 'claude_execution', 'claude_execution_started', 'pending']);
const boundaries = new Set(['completed', 'failed', 'cancelled', 'pending']);

/** Live-only projection onto the existing scoped task read. Never copy free text, leases, or snapshots. */
export async function readDotImplementationStatus(database: Knex, taskId: string, repository: string,
  history: readonly { state?: string; timestamp?: string | number }[]): Promise<string | undefined> {
  if (!active.has(history.at(-1)?.state?.toLowerCase() ?? '')) return;
  const boundary = [...history].reverse().find(item => boundaries.has(item.state?.toLowerCase() ?? ''));
  const since = boundary ? new Date(boundary.timestamp ?? '').getTime() : 0;
  if (!Number.isFinite(since)) return;
  try {
    const now = Date.now();
    // Bound the lookup by the queue's (repository,state,enqueued_at,id) index. An
    // ambiguous current run isn't a basis for attributing work to the visible task.
    const rows = await database('dot_agent_work')
      .where({ repository: repository.toLowerCase(), task_id: taskId, kind: 'execute' })
      .whereIn('state', ['leased', 'pending']).where('work_expires_at', '>', now).where('enqueued_at', '>=', since)
      .andWhere(q => q.where('state', 'pending').orWhere('lease_expires_at', '>', now))
      .select('state', database.raw("json_extract(progress_json, '$[#-1].stage') AS stage")).limit(2);
    if (rows.length !== 1) return;
    if (rows[0].state === 'pending') return 'Waiting for Dot to pick up work';
    return labels.get(rows[0].stage) ?? 'Work picked up';
  } catch {
    // Older/mixed-version instances may not yet have the Dot queue. Preserve task history.
    return undefined;
  }
}
