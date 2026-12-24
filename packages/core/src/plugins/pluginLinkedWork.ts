import type { Knex } from 'knex';
import { PluginSdkError } from '@propr/shared';
import { createHash } from 'node:crypto';
import type { PluginLinkedFollowupResult, PluginLinkedWorkKind, PluginLinkedWorkStatus } from '@propr/shared';

export type WorkTarget = { repository: string; kind: PluginLinkedWorkKind; number: number };
export type WorkDestination = { kind: PluginLinkedWorkKind; number: number; task: string };
export type WorkResolution = PluginLinkedWorkStatus & { destination?: WorkDestination };
type WorkRow = { task_id: string; task_type: string; issue_number: number; pr_number: number | null; state: string | null };
const liveState = (state: string | null) => {
  if (state === null || state === 'pending' || state === 'queued') return 'queued';
  if (state === 'processing' || state === 'post_processing' || state === 'claude_execution') return 'active';
  return undefined;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const ISSUE_TYPES = ['issue', 'implementation'];
const PR_TYPES = ['pr-comment', 'review', 'merge_conflict'];
const LIVE = ['pending', 'queued', 'processing', 'post_processing', 'claude_execution'];
// Some older PR-comment tasks were stored as issue tasks. They are never evidence about an issue of that number.
function taskRows(database: Knex, target: WorkTarget) {
  const query = database('tasks as t').whereRaw('LOWER(t.repository) = ?', [target.repository.toLowerCase()])
    .whereIn('t.task_type', [...ISSUE_TYPES, ...PR_TYPES]);
  if (target.kind === 'issue') {
    query.whereIn('t.task_type', ISSUE_TYPES).where('t.issue_number', target.number)
      .whereNot('t.task_id', 'like', 'pr-comment-%').whereNot('t.task_id', 'like', 'pr-comments-%');
  } else {
    query.andWhere(q => q.where('t.pr_number', target.number).orWhere(pr => pr.whereNull('t.pr_number')
      .where('t.issue_number', target.number).andWhere(type => type.whereIn('t.task_type', PR_TYPES)
        .orWhere('t.task_id', 'like', 'pr-comment-%').orWhere('t.task_id', 'like', 'pr-comments-%'))));
  }
  return query.select('t.task_id', 't.task_type', 't.issue_number', 't.pr_number', 't.created_at',
    database.raw('(select h.state from task_history h where h.task_id = t.task_id order by h.history_id desc limit 1) as state'));
}
function resolution(row: WorkRow | undefined, target: WorkTarget): WorkResolution {
  if (!row) return { state: 'none' };
  const active = liveState(row.state);
  const state = active ?? (row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled' ? row.state : 'none');
  if (state === 'none') return { state };
  const pr = target.kind === 'pull_request' ? target.number : row.pr_number;
  if (pr) return { state, destination: { kind: 'pull_request', number: pr, task: row.task_id } };
  return active ? { state, destination: { kind: 'issue', number: row.issue_number, task: row.task_id } } : { state };
}

/** One SQLite read snapshot, including active records regardless of the volume of historical terminal jobs. */
export async function resolvePluginLinkedWork(database: Knex, target: WorkTarget): Promise<WorkResolution> {
  const rows = taskRows(database, target);
  return database.transaction(async trx => {
    const source = () => trx.from(rows.clone().as('matched'));
    const live: WorkRow[] = await source().where(q => q.whereNull('state').orWhereIn('state', LIVE)).limit(2);
    if (live.length > 1) return { state: 'ambiguous' };
    if (target.kind === 'issue') {
      const prs = await source().whereNotNull('pr_number').distinct('pr_number').limit(2);
      if (prs.length > 1 || (prs.length && live.length && !live[0]!.pr_number)) return { state: 'ambiguous' };
    }
    const row = live[0] ?? await source().orderBy('created_at', 'desc').orderBy('task_id', 'desc').first();
    return resolution(row, target);
  });
}

export interface LinkedMutation {
  target: WorkTarget; body: string; sourceId: string; actor: string;
}
export interface LinkedWorkDeps {
  database: Knex;
  installation: { pluginId: string; installedAt: number };
  authorize: () => Promise<void>;
  publish: (mutation: LinkedMutation, destination: WorkDestination) => Promise<PluginLinkedFollowupResult>;
}
const TABLE = 'plugin_linked_followup_receipts';
/** The receipt is bound BEFORE dispatch. An uncertain outcome is not success and is never automatically replayed. */
export async function sendLinkedFollowup(deps: LinkedWorkDeps, mutation: LinkedMutation): Promise<PluginLinkedFollowupResult> {
  const { database, installation, authorize } = deps;
  const { target, body, sourceId } = mutation;
  const key = { plugin_id: installation.pluginId, installed_at: installation.installedAt, source_hash: hash(sourceId) };
  const binding = hash(JSON.stringify([target.repository.toLowerCase(), target.kind, target.number, body]));
  const reserved = await database.transaction(async trx => {
    // All callers contend on the same unique key regardless of repository, target or requested body.
    const [claimed] = await trx(TABLE).insert({ ...key, binding_hash: binding, outcome: 'unknown' }).onConflict().ignore().returning('source_hash');
    if (!claimed) {
      const row = await trx(TABLE).where(key).first('binding_hash', 'outcome');
      const known = row?.binding_hash === binding && (row.outcome === 'queued' || row.outcome === 'recorded');
      return { result: { state: known ? 'duplicate' : row?.binding_hash === binding ? row.outcome : 'unavailable' } as PluginLinkedFollowupResult };
    }
    const resolution = await resolvePluginLinkedWork(trx, target);
    if (!resolution.destination) {
      const state = resolution.state === 'ambiguous' ? 'ambiguous' : 'unavailable';
      await trx(TABLE).where(key).update({ outcome: state });
      return { result: { state } as PluginLinkedFollowupResult };
    }
    return { destination: resolution.destination };
  });
  await authorize();
  if (reserved.result) return reserved.result;
  const current = await resolvePluginLinkedWork(database, target);
  let result: PluginLinkedFollowupResult;
  if (!current.destination || current.destination.task !== reserved.destination.task || current.destination.number !== reserved.destination.number
    || current.destination.kind !== reserved.destination.kind) result = { state: current.state === 'ambiguous' ? 'ambiguous' : 'unavailable' };
  else {
    try { result = await deps.publish(mutation, reserved.destination); }
    catch (error) {
      // Preserve refusal semantics; a transport/queue error after starting is an unconfirmed outcome, not a basis for a retry.
      if (error instanceof PluginSdkError) throw error;
      result = { state: 'unknown' };
    }
  }
  await database(TABLE).where(key).update({ outcome: result.state });
  return result;
}
