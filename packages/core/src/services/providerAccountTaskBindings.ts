import type { Knex } from 'knex';
import { AgentCapacityError } from '../agents/agentCapacity.js';
import type { SyntheticModelMember } from '@propr/shared';

type Candidate = { member: SyntheticModelMember; headroom?: number; accountScope?: string };
const bindings = 'provider_account_task_bindings';
export function providerAccountBindingKey(group: string, model: string) { return JSON.stringify([group, model]); }
export async function savedAccountBinding(db: Knex, taskId: string | undefined, route: string): Promise<{ memberId: string; accountScope: string } | undefined> {
  if (!taskId) return undefined;
  const row = await db(bindings).where({ task_id: taskId, route_key: route }).first('member_id', 'scope_key');
  if (!row?.member_id) return undefined;
  if (typeof row.scope_key !== 'string' || !row.scope_key) throw new Error('The task’s bound provider account identity is unavailable. No other account will resume it.');
  return { memberId: row.member_id, accountScope: row.scope_key };
}

export async function advanceRoutingCursor(trx: Knex.Transaction, key: string): Promise<number> {
  const table = 'synthetic_routing_cursors';
  await trx(table).insert({ synthetic_model_key: key, cursor: 0 }).onConflict('synthetic_model_key').ignore();
  const [row] = await trx(table).where({ synthetic_model_key: key })
    .update({ cursor: trx.raw('cursor + 1'), updated_at: trx.fn.now() }).returning('cursor');
  return Number(row.cursor) - 1;
}

// Cursor advance and durable winning member commit together. With no task (e.g. Playground),
// the call still participates in rotation but has no cross-invocation identity to resume.
export async function pickProviderAccount<T extends Candidate>(db: Knex, route: string, taskId: string | undefined,
  selection: { candidates: T[]; pinnedId?: string; preflightOnly?: boolean; eligible?: T[]; defersOnCapacity?: boolean }): Promise<{ chosen: T; selectionReason: string }> {
  const { candidates, pinnedId } = selection;
  return db.transaction(async trx => {
    // Planner drafts and pre-claim automation IDs are not necessarily task rows.
    const durableTaskId = taskId && await trx('tasks').where({ task_id: taskId }).first('task_id') ? taskId : undefined;
    if (durableTaskId) {
      if (!selection.preflightOnly) await trx(bindings).insert({ task_id: durableTaskId, route_key: route }).onConflict(['task_id', 'route_key']).ignore();
      const saved = await trx(bindings).where({ task_id: durableTaskId, route_key: route }).first('member_id', 'scope_key');
      if (saved?.member_id) {
        const chosen = candidates.find(row => row.member.id === saved.member_id && row.accountScope === saved.scope_key);
        if (!chosen) {
          const bound = selection.eligible?.find(row => row.member.id === saved.member_id && row.accountScope === saved.scope_key);
          if (bound && selection.defersOnCapacity) throw new AgentCapacityError([bound.member.directAgentAlias]);
          throw new Error('The task’s bound provider account is not eligible. No other account will resume it.');
        }
        return { chosen, selectionReason: 'resumed previously bound provider account' };
      }
    }
    const ample = candidates.filter(item => item.headroom !== undefined && item.headroom > 0.1);
    const rotation = ample.length ? candidates.filter(item => item.headroom === undefined || item.headroom > 0.1) : candidates;
    const pick = pinnedId ? candidates.find(row => row.member.id === pinnedId) ?? rotation[0]
      : rotation[(await advanceRoutingCursor(trx, route)) % rotation.length];
    if (durableTaskId && !selection.preflightOnly) await trx(bindings).where({ task_id: durableTaskId, route_key: route }).update({ member_id: pick.member.id, scope_key: pick.accountScope });
    return { chosen: pick, selectionReason: pinnedId ? 'reused account selection before execution' : (pick.headroom === undefined ? 'eligible account rotation (quota unknown)' : 'eligible account rotation by remaining quota') };
  });
}
