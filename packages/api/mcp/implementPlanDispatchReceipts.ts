import { type EpicExecutionQueue, UNSTARTED_EPIC_REASON } from '@propr/core';
import type { Knex } from 'knex';
import { McpError } from './config.js';
import type { McpPolicy } from './policy.js';
import type { Args } from './tools.js';

export async function clearUnstartedReceipts(tx: Knex, policy: McpPolicy, previous: EpicExecutionQueue | null) {
  if (!previous?.unstarted) return;
  const records = await tx('mcp_records').where({ kind: 'issue_execution' }).whereIn('id', previous.issues.map(n => `${previous.draftId}:${n}`));
  for (const record of records) {
    if (policy.oauth.store.unseal<{ executionId?: string }>(record.value).executionId === previous.executionId)
      await tx('mcp_records').where({ kind: 'issue_execution', id: record.id, value: record.value }).delete();
  }
}

export async function claimSelectedIssues(tx: Knex, input: { args: Args; policy: McpPolicy; operationId?: string; userId: string;
  durable: boolean; queued: Set<number>; ultrafix: { run_ultrafix: boolean; ultrafix_goal: number | null; ultrafix_max_cycles: number | null } }) {
  const { args, policy, operationId, userId } = input;
  for (const number of args.issues) {
    const id = `${args.planId}:${number}`;
    const inserted = await tx('mcp_records').insert({ kind: 'issue_execution', id, owner_id: userId,
      value: policy.oauth.store.seal({ operationId, ownerId: userId }), expires_at: null }).onConflict(['kind', 'id']).ignore().returning('id');
    if (!inserted.length) throw new McpError('IMPLEMENTATION_ALREADY_REQUESTED', 'An implementation receipt already owns a selected issue. Inspect the plan and prior operation before recovery.', 409);
    if (!input.durable) await tx('plan_issues').where({ draft_id: args.planId, issue_number: number }).update({
      ...(input.queued.has(number) ? args.models[0] : {}), ...input.ultrafix });
  }
}

/** A refused durable start does not leave a permanent MCP receipt. Cancel the batch only if none of its exact
 * children were admitted; once one is admitted, the remaining queued children are persisted recovery work. */
export async function releaseRefusedDurableClaims(db: Knex, input: { planId: string; numbers: number[]; operationId?: string; queue?: EpicExecutionQueue; policy: McpPolicy }) {
  const { planId, numbers, operationId, queue, policy } = input;
  if (!operationId) throw new Error('Missing durable plan start operation ID');
  await db.transaction(async tx => {
    if (queue) {
      const keys = queue.items.filter(i => i.dispatchedAt !== null).map(i => 'plan:' + JSON.stringify([planId, queue.executionId, i.position, i.dispatchedAt]));
      const cancelled = await tx('epic_execution_queues').where({ draft_id: planId, execution_id: queue.executionId, status: 'active' })
        .whereNotExists(tx('issue_dispatch_attempts').whereIn('request_key', keys).select('id'))
        .update({ status: 'cancelled', blocked_reason: UNSTARTED_EPIC_REASON, updated_at: Date.now() });
      if (!cancelled) return;
    }
    for (const number of numbers) {
      const id = `${planId}:${number}`;
      const record = await tx('mcp_records').where({ kind: 'issue_execution', id }).first('value');
      if (record && policy.oauth.store.unseal<{ operationId?: string }>(record.value).operationId === operationId)
        await tx('mcp_records').where({ kind: 'issue_execution', id, value: record.value })
          .whereNotExists(tx('issue_dispatch_attempts').where({ request_key: 'plan:' + JSON.stringify(['mcp', planId, operationId, number]) }).select('id')).delete();
    }
  });
}
