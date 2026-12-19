import type { Knex } from 'knex';

const labels = new Map([
  ['inspecting', 'Inspecting the task'], ['editing', 'Editing the implementation'],
  ['testing', 'Checking the implementation'], ['preview', 'Preparing a preview'],
  ['reporting', 'Preparing the final report'],
]);
const active = new Set(['processing', 'claude_execution', 'claude_execution_started', 'pending']);
const boundaries = new Set(['completed', 'failed', 'cancelled', 'pending']);

function historyState(row?: Record<string, unknown>): string {
  return typeof row?.state === 'string' ? row.state.toLowerCase() : '';
}

function isRunBoundary(row: Record<string, unknown>): boolean {
  const state = historyState(row);
  if (boundaries.has(state)) return true;
  // The coordinator records previousState on real state transitions, even
  // when the new processing row repeats the old state after a stalled retry.
  // agent.runtime and other informational rows may also repeat 'processing'.
  const metadata = row.metadata as { previousState?: unknown } | null | undefined;
  return state === 'processing' && typeof metadata?.previousState === 'string';
}

/** Live-only projection onto the existing scoped task read. Never copy free text, leases, or snapshots. */
export async function readDotImplementationStatus(database: Knex, taskId: string, repository: string,
  history: readonly Record<string, unknown>[]): Promise<string | undefined> {
  if (!active.has(historyState(history.at(-1)))) return;
  const boundary = [...history].reverse().find(isRunBoundary);
  const timestamp = boundary?.timestamp;
  const since = boundary ? new Date(typeof timestamp === 'string' || typeof timestamp === 'number' ? timestamp : '').getTime() : 0;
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
