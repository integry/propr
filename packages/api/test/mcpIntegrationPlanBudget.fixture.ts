import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/client';
import type { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import type { Knex } from 'knex';

type IntegrationClient = Client | LegacyClient;
type IntegrationCall = (name: string, args: Record<string, unknown>) => Promise<{ data: Record<string, unknown> }>;

/** Assert the schema advertised by the actual MCP HTTP server. */
export function assertPlanInputSchema(inventory: Awaited<ReturnType<IntegrationClient['listTools']>>): void {
  for (const name of ['create_plan', 'update_plan']) {
    const schema = inventory.tools.find(tool => tool.name === name)?.inputSchema.properties?.plan as { anyOf: Array<{ maxItems: number; items: { additionalProperties: boolean; properties: Record<string, unknown> } }> };
    assert.deepEqual(schema.anyOf.map(branch => branch.maxItems), [50, 29]);
    assert.ok(schema.anyOf.every(branch => branch.items.additionalProperties === false && Object.hasOwn(branch.items.properties, 'issueType')));
    assert.ok(!Object.hasOwn(schema.anyOf[0].items.properties, 'blockedByIssues'));
    assert.ok(Object.hasOwn(schema.anyOf[1].items.properties, 'blockedByIssues'));
  }
}

export async function assertPlanInputBoundaries(db: Knex, client: IntegrationClient, modern: boolean, call: IntegrationCall): Promise<void> {
  // Exercise both wire protocols at the new input boundaries, with no external issue operations.
  const typedBoundary = Array.from({ length: 50 }, (_, index) => ({ id: `item-${index}`, title: `Item ${index}`, body: 'Example', implementation: 'Example', issueType: 'Feature' }));
  const boundary = await call('create_plan', { repository: 'acme/repo', name: 'Input boundaries', prompt: 'Example', idempotencyKey: `boundary-plan-${modern}`, plan: typedBoundary });
  const boundaryId = (boundary.data.result as { planId: string }).planId;
  assert.deepEqual(JSON.parse((await db('task_drafts').where({ draft_id: boundaryId }).first()).plan_json), typedBoundary);
  const richBoundary = typedBoundary.slice(0, 29).map((item, index) => index === 0 ? { ...item, blockedByIssues: ['other/repo#42'] } : item);
  const updatedBoundary = await call('update_plan', { repository: 'acme/repo', planId: boundaryId, expectedRevision: 0, idempotencyKey: `rich-boundary-${modern}`, plan: richBoundary });
  assert.equal((updatedBoundary.data.result as { revision: number }).revision, 1);
  const rejectedBoundary = await client.callTool({ name: 'update_plan', arguments: { repository: 'acme/repo', planId: boundaryId, expectedRevision: 1, idempotencyKey: `rejected-boundary-${modern}`, plan: [...richBoundary, typedBoundary[29]] } });
  assert.equal(rejectedBoundary.isError, true);
  assert.match(JSON.stringify(rejectedBoundary.content), /Input validation error/);
  const boundaryRow = await db('task_drafts').where({ draft_id: boundaryId }).first();
  assert.equal(boundaryRow.mcp_revision, 1);
  assert.deepEqual(JSON.parse(boundaryRow.plan_json), richBoundary);
  await db('task_drafts').where({ draft_id: boundaryId }).delete();
}
