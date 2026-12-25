import type { Knex } from 'knex';
import { whereCreatedWithin, type AnalyticsWindow } from './analyticsWindow.js';

// Most timeline annotations carry an event; older watchdog, merge and routing
// annotations carry only their named payload. They copy (or default) a state,
// but never start or end work. A worker transition that actually changes state
// takes precedence. Historical transitions need not carry metadata at all.
const lifecycle = `CASE WHEN json_valid(h.metadata) THEN
  (json_type(h.metadata, '$.previousState') = 'text' AND json_extract(h.metadata, '$.previousState') <> h.state) OR (
    json_type(h.metadata, '$.event') IS NULL AND json_type(h.metadata, '$.agentWatchdog') IS NULL
    AND json_type(h.metadata, '$.autoMergeDecision') IS NULL AND json_type(h.metadata, '$.syntheticRouting') IS NULL
  ) ELSE 1 END`;

export function loadTaskStatuses(db: Knex, window: AnalyticsWindow | null): PromiseLike<{ state: string; count: number }[]> {
  const tasks = whereCreatedWithin(db('tasks as t'), 't.created_at', window);
  // One indexed latest-row lookup per task. The durable id breaks clock ties.
  return tasks.join('task_history as latest', 'latest.history_id', db.raw(`(
    SELECT h.history_id FROM task_history h WHERE h.task_id = t.task_id AND (${lifecycle})
    ORDER BY h.timestamp DESC, h.history_id DESC LIMIT 1
  )`)).select('latest.state').count('* as count').groupBy('latest.state');
}

export function loadProcessingTimes(
  db: Knex, window: AnalyticsWindow | null, defaultSince: string,
): PromiseLike<{ date: string; avg_minutes: number }[]> {
  const history = db('tasks as t').join('task_history as h', 'h.task_id', 't.task_id')
    .whereRaw(lifecycle)
    .select('h.task_id', 'h.history_id', 'h.timestamp', 'h.state', 'h.reason',
      db.raw("date(t.created_at) as date"),
      db.raw("CASE WHEN json_valid(h.metadata) THEN h.metadata ELSE '{}' END as meta"));
  if (window) whereCreatedWithin(history, 't.created_at', window);
  else history.where('t.created_at', '>=', defaultSince);

  // The worker journal continues an attempt through a queue handoff, unlike a
  // genuine cancellation (discard the open attempt, don't time it).
  const queueHandoff = `state = 'cancelled' AND coalesce(json_extract(meta, '$.terminalReason'), '') = '' AND (
    json_extract(meta, '$.jobResultStatus') IN ('requeued', 'rescheduled')
    OR reason IN ('Task job requeued', 'Task job rescheduled')
    OR reason GLOB 'Task job requeued:*' OR reason GLOB 'Task job rescheduled:*')`;
  return db.with('history', history)
    .with('events', db.from('history').select('*', db.raw(`CASE
      WHEN state IN ('processing', 'claude_execution')
        AND coalesce(json_extract(meta, '$.previousState'), '') NOT IN ('processing', 'claude_execution', 'post_processing') THEN 'start'
      WHEN state IN ('completed', 'failed') THEN 'finish'
      WHEN ${queueHandoff} THEN NULL
      WHEN state IN ('cancelled', 'pending') THEN 'reset' END as kind`)))
    // Number preceding boundaries in durable append order. A wall clock can
    // regress; a finish must still close its own attempt even if its time is
    // invalid. Choose the first start by history_id, not earliest timestamp.
    .with('intervals', db.from('events').select('task_id', 'date', 'history_id', 'kind', db.raw(`count(*) FILTER (WHERE kind IN ('finish', 'reset')) OVER (
      PARTITION BY task_id ORDER BY history_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ) as attempt`)).whereNotNull('kind'))
    .with('attempts', db.from('intervals').select('date',
      db.raw("min(history_id) FILTER (WHERE kind = 'start') as start_id"),
      db.raw("min(history_id) FILTER (WHERE kind = 'finish') as end_id"))
      .groupBy('task_id', 'date', 'attempt'))
    .from('attempts as a')
    .join('task_history as h_start', 'a.start_id', 'h_start.history_id')
    .join('task_history as h_end', 'a.end_id', 'h_end.history_id')
    .whereRaw('julianday(h_end.timestamp) >= julianday(h_start.timestamp)')
    .select('a.date', db.raw('avg((julianday(h_end.timestamp) - julianday(h_start.timestamp)) * 1440) as avg_minutes'))
    .groupBy('a.date').orderBy('a.date');
}
