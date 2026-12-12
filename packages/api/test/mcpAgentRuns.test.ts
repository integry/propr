/* eslint-disable max-lines -- related lifecycle regression cases share the same fixtures and module mocks */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { z } from 'zod';
import { closeConnection, createAgentDefinition, transitionAgentRun, triggerAgentRun, updateAgentDefinition, type AgentRunGate, type StoredAgentRun } from '@propr/core';
import { AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS, AUTOMATION_ACTION_SUMMARY_MAX_CHARS, AUTOMATION_DEFINITION_CONTRACT, AUTOMATION_REPORT_MAX_CHARS, AUTOMATION_TEMPLATE_CATALOG } from '@propr/shared';
import { createToolCatalog, executeTool, type ToolDeps } from '../mcp/tools.js';
import { McpPolicy, type McpPrincipal } from '../mcp/policy.js';
import { McpError } from '../mcp/config.js';
import { McpStore } from '../mcp/store.js';
import { McpOAuthProvider } from '../mcp/oauth.js';
import { AGENT_RUN_MCP_CLIENT_ID } from '../mcp/agentRunGrants.js';
import { AUTOMATION_RUN_REPORT_MCP_MAX_BYTES } from '../mcp/toolsAutomations.js';
import { MAX_TOOL_RESULT_BYTES } from '../mcp/config.js';

after(closeConnection);

const migrations = fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url));
const AUTOMATION_TOOLS = ['list_automation_definitions', 'get_automation_definition', 'get_automation_definition_contract', 'list_automation_templates', 'list_automation_runs',
  'get_automation_run', 'trigger_automation_run', 'approve_automation_run', 'reject_automation_run'];

interface Receipt {
  operationId: string;
  state: string;
  result: { runId: string; state: string; created: boolean; continuation: { automationRunId: string }; error?: { code: string } };
  targetState?: { automationRunId: string; state: string; reportedAt: number | null; finishedAt: number | null };
  retryAfterSeconds?: number;
  lifecycle: { state: string; startedAt: string | null; finishedAt: string | null; failure: { code: string } | null };
}

async function fixture() {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await db.migrate.latest({ directory: migrations });
  const config = { origin: 'https://instance.example', resource: 'https://instance.example/api/mcp', instanceId: 'test', encryptionKey: randomBytes(32) };
  const policy = new McpPolicy(new McpOAuthProvider(new McpStore(db, config.encryptionKey), config), config);
  const authorized: Array<{ repository: string; write: boolean }> = [];
  policy.repository = async (principal, repository, write = false) => {
    authorized.push({ repository, write });
    if (!principal.grant.repositories.includes(repository)) throw new McpError('REPOSITORY_FORBIDDEN', 'No repository access', 403);
  };
  const principal = { user: { id: 'alice', username: 'alice' }, authorization: { permissions: [] },
    grant: { id: 'grant-1', clientId: 'chat-client', repositories: ['acme/app', 'acme/lib'] }, scopes: ['read', 'execute'] } as unknown as McpPrincipal;
  const enqueued: string[] = [];
  const acting: Array<{ runId: string; note: string | null }> = [];
  const controls: { gate: AgentRunGate } = { gate: () => null };
  const deps: ToolDeps = { db, policy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never,
    automationRuns: {
      gate: context => controls.gate(context),
      trigger: input => triggerAgentRun(input, {
        database: db,
        enqueue: async (_name, data) => { enqueued.push(data.runId); },
        loadRepos: async () => ['acme/app', 'acme/lib', 'acme/secret'].map(name => ({ id: name, name, enabled: true }) as never),
        loadAgents: async () => [], loadSyntheticAgents: async () => [], loadDefaultAgentAlias: async () => null,
      }),
      startActing: async (run: StoredAgentRun, note: string | null) => { acting.push({ runId: run.id, note }); return run; },
    },
  };
  const catalog = createToolCatalog(deps);
  const call = (name: string, args: Record<string, unknown>, user = principal) =>
    executeTool(catalog.find(tool => tool.name === name)!, args, user, deps);
  const define = (repositories: string[], extra: Partial<Parameters<typeof createAgentDefinition>[0]> = {}) =>
    createAgentDefinition({ ownerId: 'alice', name: 'Competitor scan', prompt: 'Scan competitors.', repositories, ...extra }, { database: db });
  return { db, principal, deps, catalog, call, define, enqueued, acting, controls, authorized };
}

function testWithFixture(name: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  test(name, async () => {
    const f = await fixture();
    try { await run(f); } finally { await f.db.destroy(); }
  });
}

async function readyRun(f: Awaited<ReturnType<typeof fixture>>, definitionId: string, key: string, approvalPatch: Parameters<typeof transitionAgentRun>[3] = {}) {
  const receipt = (await f.call('trigger_automation_run', { definitionId, idempotencyKey: key })).data as Receipt;
  const id = receipt.result.runId;
  await transitionAgentRun(id, ['queued'], 'running', {}, { database: f.db });
  await transitionAgentRun(id, ['running'], 'report_ready', { report: 'Open two issues.' }, { database: f.db });
  await transitionAgentRun(id, ['report_ready'], 'awaiting_approval', approvalPatch, { database: f.db });
  return id;
}

testWithFixture('automation tools are listed with valid schemas and only for the scopes they need', async f => {
  for (const name of AUTOMATION_TOOLS) assert.ok(z.toJSONSchema(f.catalog.find(tool => tool.name === name)!.schema), name);
  const visible = (scopes: string[]) => f.catalog.filter(tool => scopes.includes(tool.scope)).map(tool => tool.name)
    .filter(name => AUTOMATION_TOOLS.includes(name)).sort();
  assert.deepEqual(visible(['read']), ['get_automation_definition', 'get_automation_definition_contract', 'get_automation_run', 'list_automation_definitions', 'list_automation_runs', 'list_automation_templates']);
  assert.deepEqual(visible(['read', 'execute']), [...AUTOMATION_TOOLS].sort());
  const trigger = f.catalog.find(tool => tool.name === 'trigger_automation_run')!;
  assert.match(trigger.description, /free-form report/);
  assert.match(trigger.description, /cost-gated/);
  assert.match(trigger.description, /deferred/);
  assert.match(trigger.description, /skipped/);
  assert.match(trigger.description, /autonomy/);
  for (const name of AUTOMATION_TOOLS.filter(name => name.startsWith('get_') || name.startsWith('list_'))) {
    assert.equal(f.catalog.find(tool => tool.name === name)!.readOnly, true, name);
  }
  const readOnly = { ...f.principal, scopes: ['read'] } as McpPrincipal;
  const definition = await f.define(['acme/app']);
  await assert.rejects(f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'scope-check-1' }, readOnly), /requires execute/);
});

testWithFixture('trigger_automation_run creates one run per idempotency key and get_operation completes with the run', async f => {
  const definition = await f.define(['acme/app', 'acme/lib']);
  const args = { definitionId: definition.id, idempotencyKey: 'run-competitor-scan', source: 'chat' };
  const first = (await f.call('trigger_automation_run', args)).data as Receipt;
  assert.equal(first.state, 'queued');
  assert.equal(first.result.state, 'queued');
  assert.equal(first.result.created, true);
  assert.deepEqual(first.result.continuation, { automationRunId: first.result.runId });
  assert.deepEqual((await f.call('trigger_automation_run', args)).data, first);
  assert.deepEqual(f.enqueued, [first.result.runId]);
  const rows = await f.db('agent_runs');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trigger, 'mcp');
  assert.equal(rows[0].trigger_source, 'chat');
  assert.equal(rows[0].idempotency_key, 'mcp:run-competitor-scan');
  assert.ok(f.authorized.some(entry => entry.repository === 'acme/lib' && entry.write));

  const poll = async () => (await f.call('get_operation', { operationId: first.operationId })).data as Receipt;
  let receipt = await poll();
  assert.equal(receipt.targetState?.state, 'queued');
  assert.equal(receipt.lifecycle.state, 'accepted');
  await transitionAgentRun(first.result.runId, ['queued'], 'running', {}, { database: f.db });
  receipt = await poll();
  assert.equal(receipt.state, 'running');
  assert.equal(receipt.lifecycle.state, 'running');
  assert.ok(receipt.lifecycle.startedAt);
  await transitionAgentRun(first.result.runId, ['running'], 'report_ready', { report: 'Nothing new.' }, { database: f.db });
  await transitionAgentRun(first.result.runId, ['report_ready'], 'completed', {}, { database: f.db });
  receipt = await poll();
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.lifecycle.state, 'completed');
  assert.ok(receipt.lifecycle.finishedAt);
  assert.ok(receipt.targetState?.reportedAt);
  assert.ok(receipt.targetState?.finishedAt);
  assert.equal(receipt.retryAfterSeconds, undefined);
});

testWithFixture('a failed run fails its trigger receipt and a held run is reported as deferred or skipped', async f => {
  const definition = await f.define(['acme/app']);
  const failed = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'failing-run-1' })).data as Receipt;
  await transitionAgentRun(failed.result.runId, ['queued'], 'failed', { failureReason: 'Container crashed' }, { database: f.db });
  const receipt = (await f.call('get_operation', { operationId: failed.operationId })).data as Receipt;
  assert.equal(receipt.state, 'failed');
  assert.equal(receipt.lifecycle.state, 'failed');
  assert.equal(receipt.lifecycle.failure?.code, 'AGENT_RUN_FAILED');

  f.controls.gate = () => ({ action: 'skip', reason: 'Weekly usage at 95%' });
  const skipped = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'skipped-run-1' })).data as Receipt;
  assert.equal(skipped.result.state, 'skipped');
  assert.equal((await f.call('get_operation', { operationId: skipped.operationId })).data.lifecycle.state, 'completed');
  f.controls.gate = () => ({ action: 'defer', until: Date.now() + 60_000, reason: 'Session usage at 95%' });
  const deferred = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'deferred-run-1' })).data as Receipt;
  assert.equal(deferred.result.state, 'deferred');
  assert.equal((await f.call('get_operation', { operationId: deferred.operationId })).data.lifecycle.state, 'accepted');
  assert.equal(f.enqueued.length, 1);
});

testWithFixture('a grant without one of the definition repositories can neither read nor trigger it', async f => {
  const visible = await f.define(['acme/app']);
  const hidden = await f.define(['acme/app', 'acme/secret'], { name: 'Secret scan' });
  const listed = (await f.call('list_automation_definitions', {})).data as { definitions: Array<{ id: string; prompt?: string }> };
  assert.deepEqual(listed.definitions.map(definition => definition.id), [visible.id]);
  assert.equal(listed.definitions[0].prompt, undefined);
  await assert.rejects(f.call('get_automation_definition', { definitionId: hidden.id }), (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');
  await assert.rejects(f.call('list_automation_runs', { definitionId: hidden.id }), (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');
  await assert.rejects(f.call('trigger_automation_run', { definitionId: hidden.id, idempotencyKey: 'hidden-run-1' }), (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');
  assert.equal((await f.db('agent_runs')).length, 0);
  assert.equal((await f.db('mcp_operations')).length, 0);

  const run = await triggerAgentRun({ definition: hidden, trigger: 'manual', gate: () => null },
    { database: f.db, enqueue: async () => undefined, loadRepos: async () => ['acme/app', 'acme/secret'].map(name => ({ name, enabled: true }) as never) });
  await assert.rejects(f.call('get_automation_run', { runId: run.run.id }), (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');

  const other = await createAgentDefinition({ ownerId: 'bob', name: 'Bob', prompt: 'p', repositories: ['acme/app'] }, { database: f.db });
  await assert.rejects(f.call('get_automation_definition', { definitionId: other.id }), (error: McpError) => error.code === 'NOT_FOUND');
  await assert.rejects(f.call('trigger_automation_run', { definitionId: other.id, idempotencyKey: 'other-run-1' }), (error: McpError) => error.code === 'NOT_FOUND');

  const filtered = (await f.call('list_automation_definitions', { repository: 'acme/lib' })).data as { definitions: unknown[] };
  assert.deepEqual(filtered.definitions, []);
  const detail = (await f.call('get_automation_definition', { definitionId: visible.id })).data as { definition: { prompt: string; repositories: string[] } };
  assert.equal(detail.definition.prompt, 'Scan competitors.');
  assert.deepEqual((await f.call('get_automation_definition_contract', {})).data, JSON.parse(JSON.stringify(AUTOMATION_DEFINITION_CONTRACT)));
  const templates = (await f.call('list_automation_templates', {})).data as typeof AUTOMATION_TEMPLATE_CATALOG;
  assert.deepEqual(templates, JSON.parse(JSON.stringify(AUTOMATION_TEMPLATE_CATALOG)));
  assert.equal(templates.templates[0].id, 'daily-issue-triage');
  assert.ok(templates.templates.every(template => template.autonomy === 'dry_run'));
});

testWithFixture('runs that captured a repository the grant lacks stay hidden after the definition drops it', async f => {
  const grant = (id: string, repositories: string[]) => ({ ...f.principal, grant: { ...f.principal.grant, id, repositories } }) as McpPrincipal;
  const wide = grant('grant-wide', ['acme/app', 'acme/secret']);
  const narrow = grant('grant-narrow', ['acme/app']);
  const definition = await f.define(['acme/app', 'acme/secret']);
  const historic = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'historic-run-1' }, wide)).data as Receipt;
  await transitionAgentRun(historic.result.runId, ['queued'], 'failed', { failureReason: 'Leaked acme/secret detail' }, { database: f.db });
  await updateAgentDefinition(definition.id, 'alice', { repositories: ['acme/app'] }, { database: f.db });
  const current = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'current-run-1' }, narrow)).data as Receipt;

  const listed = (await f.call('list_automation_runs', { definitionId: definition.id }, narrow)).data as { runs: Array<{ id: string }>; total: number; nextOffset: number | null };
  assert.deepEqual(listed.runs.map(run => run.id), [current.result.runId]);
  assert.equal(listed.total, 1);
  assert.equal(listed.nextOffset, null);
  const paged = (await f.call('list_automation_runs', { definitionId: definition.id, offset: 1 }, narrow)).data as { runs: unknown[]; total: number };
  assert.deepEqual(paged.runs, []);
  assert.equal(paged.total, 1);
  assert.equal(((await f.call('list_automation_runs', { definitionId: definition.id }, wide)).data as { total: number }).total, 2);

  // Another grant replaying the key reaches the trigger's own idempotency lookup.
  await assert.rejects(f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'historic-run-1' }, narrow),
    (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');
  // The original grant, after losing the repository, replays its stored MCP receipt.
  await assert.rejects(f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'historic-run-1' }, grant('grant-wide', ['acme/app'])),
    (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');
  await assert.rejects(f.call('get_automation_run', { runId: historic.result.runId }, narrow), (error: McpError) => error.code === 'REPOSITORY_FORBIDDEN');
  assert.equal((await f.db('agent_runs')).length, 2);
});

testWithFixture('trigger_automation_run authorizes the definition it triggers, not the one the early check read', async f => {
  const definition = await f.define(['acme/app']);
  const authorize = f.deps.policy.repository.bind(f.deps.policy);
  // Runs once, after the given number of authorizations: the hook authorizes
  // acme/app first and the mutation callback authorizes it again.
  let interleave: { after: number; step: () => Promise<void> } | null = null;
  let calls = 0;
  f.deps.policy.repository = async (principal, repository, write = false) => {
    await authorize(principal, repository, write);
    if (interleave && ++calls === interleave.after) {
      const { step } = interleave;
      interleave = null;
      await step();
    }
  };

  interleave = { after: 1, step: async () => { await updateAgentDefinition(definition.id, 'alice', { repositories: ['acme/app', 'acme/secret'] }, { database: f.db }); } };
  const widened = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'race-widened-1' })).data as Receipt;
  assert.equal(widened.state, 'failed');
  assert.equal(widened.result.error?.code, 'REPOSITORY_FORBIDDEN');
  assert.equal((await f.db('agent_runs')).length, 0);
  assert.deepEqual(f.enqueued, []);

  // A run with a wider snapshot created under the same key in that window is not replayed either.
  await updateAgentDefinition(definition.id, 'alice', { repositories: ['acme/app'] }, { database: f.db });
  calls = 0;
  interleave = { after: 2, step: async () => {
    const wider = await updateAgentDefinition(definition.id, 'alice', { repositories: ['acme/app', 'acme/secret'] }, { database: f.db });
    await triggerAgentRun({ definition: wider!, trigger: 'mcp', idempotencyKey: 'mcp:race-replayed-1', gate: () => null },
      { database: f.db, enqueue: async () => undefined, loadRepos: async () => ['acme/app', 'acme/secret'].map(name => ({ name, enabled: true }) as never) });
    await updateAgentDefinition(definition.id, 'alice', { repositories: ['acme/app'] }, { database: f.db });
  } };
  const replayed = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'race-replayed-1' })).data as Receipt;
  assert.equal(replayed.state, 'failed');
  assert.equal(replayed.result.error?.code, 'REPOSITORY_FORBIDDEN');
  assert.equal(replayed.result.runId, undefined);
});

testWithFixture('an agent-run grant cannot trigger, approve or reject agent runs', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'preview' });
  const agent = { ...f.principal, grant: { ...f.principal.grant, clientId: AGENT_RUN_MCP_CLIENT_ID } } as McpPrincipal;
  await assert.rejects(f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'recursive-1' }, agent),
    (error: McpError) => error.code === 'AGENT_RECURSION_FORBIDDEN');
  const triggered = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'owner-run-1' })).data as Receipt;
  for (const name of ['approve_automation_run', 'reject_automation_run']) {
    await assert.rejects(f.call(name, { runId: triggered.result.runId, idempotencyKey: `recursive-${name}` }, agent),
      (error: McpError) => error.code === 'AGENT_RECURSION_FORBIDDEN');
  }
  // Reading stays available to the acting agent.
  assert.ok((await f.call('get_automation_run', { runId: triggered.result.runId }, agent)).data);
  assert.equal((await f.db('agent_runs')).length, 1);
});

testWithFixture('approve and reject decide preview runs once and approval receipts follow the acting step', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'preview' });
  const ready = (key: string) => readyRun(f, definition.id, key);
  const approvedId = await ready('preview-run-1');
  const approval = (await f.call('approve_automation_run', { runId: approvedId, note: 'Only the first issue.', idempotencyKey: 'approve-run-1' })).data as Receipt;
  assert.equal(approval.result.state, 'acting');
  assert.deepEqual(f.acting, [{ runId: approvedId, note: 'Only the first issue.' }]);
  assert.deepEqual((await f.call('approve_automation_run', { runId: approvedId, note: 'Only the first issue.', idempotencyKey: 'approve-run-1' })).data, approval);
  assert.equal(f.acting.length, 1);
  await transitionAgentRun(approvedId, ['acting'], 'completed', { actionSummary: 'Opened one issue.' }, { database: f.db });
  const settled = (await f.call('get_operation', { operationId: approval.operationId })).data as Receipt;
  assert.equal(settled.state, 'completed');
  assert.equal(settled.lifecycle.state, 'completed');

  const rejectedId = await ready('preview-run-2');
  const rejection = (await f.call('reject_automation_run', { runId: rejectedId, idempotencyKey: 'reject-run-2' })).data as Receipt;
  assert.equal(rejection.state, 'completed');
  assert.equal(rejection.result.state, 'rejected');
  const again = (await f.call('reject_automation_run', { runId: rejectedId, idempotencyKey: 'reject-run-2b' })).data as Receipt;
  assert.equal(again.state, 'failed');
  assert.equal(again.result.error?.code, 'AGENT_RUN_NOT_AWAITING_APPROVAL');

  const dryRun = await f.define(['acme/app']);
  const dry = (await f.call('trigger_automation_run', { definitionId: dryRun.id, idempotencyKey: 'dry-run-1' })).data as Receipt;
  await assert.rejects(f.call('approve_automation_run', { runId: dry.result.runId, idempotencyKey: 'approve-dry-1' }),
    (error: McpError) => error.code === 'AGENT_RUN_NOT_PREVIEW');
});

testWithFixture('approve and reject return compact receipts for runs whose report exceeds the adapter result bound', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'preview' });
  // Control characters triple in size when JSON-encoded: well over 256 KiB.
  const report = '\u0001'.repeat(100_000);
  const ready = async (key: string) => {
    const id = await readyRun(f, definition.id, key);
    await f.db('agent_runs').where({ id }).update({ report });
    return id;
  };
  const approvedId = await ready('large-preview-1');
  const approval = (await f.call('approve_automation_run', { runId: approvedId, idempotencyKey: 'approve-large-1' })).data as Receipt;
  assert.equal(approval.state, 'accepted');
  assert.equal(approval.result.state, 'acting');
  assert.deepEqual(approval.result.continuation, { automationRunId: approvedId });
  const tracked = (await f.call('get_operation', { operationId: approval.operationId })).data as Receipt;
  assert.equal(tracked.lifecycle.state, 'running');
  assert.equal(tracked.targetState?.state, 'acting');
  assert.ok(Buffer.byteLength(JSON.stringify(approval)) < 16 * 1024);
  assert.deepEqual(f.acting, [{ runId: approvedId, note: null }]);
  assert.equal((await f.db('agent_runs').where({ id: approvedId }).first()).state, 'acting');

  const rejectedId = await ready('large-preview-2');
  const rejection = (await f.call('reject_automation_run', { runId: rejectedId, idempotencyKey: 'reject-large-2' })).data as Receipt;
  assert.equal(rejection.state, 'completed');
  assert.equal(rejection.result.state, 'rejected');
  assert.ok(Buffer.byteLength(JSON.stringify(rejection)) < 16 * 1024);
  const stored = await f.db('agent_runs').where({ id: rejectedId }).first();
  assert.equal(stored.state, 'rejected');
  assert.equal(stored.report, report);
});

testWithFixture('runs are listed without reports and a large report is truncated under the MCP result bound', async f => {
  const definition = await f.define(['acme/app']);
  const triggered = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'large-report-1' })).data as Receipt;
  const id = triggered.result.runId;
  await transitionAgentRun(id, ['queued'], 'running', {}, { database: f.db });
  await transitionAgentRun(id, ['running'], 'report_ready', { report: 'short' }, { database: f.db });
  // Control characters triple in size when JSON-encoded.
  await f.db('agent_runs').where({ id }).update({ report: '\u0001'.repeat(100_000) });
  const listed = (await f.call('list_automation_runs', { definitionId: definition.id })).data as { runs: Array<Record<string, unknown>>; nextOffset: number | null };
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.runs[0].report, undefined);
  assert.equal(listed.nextOffset, null);
  const detail = (await f.call('get_automation_run', { runId: id })).data as { run: { report: string; reportTruncated: boolean; url: string } };
  assert.equal(detail.run.reportTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(detail.run.report)) <= AUTOMATION_RUN_REPORT_MCP_MAX_BYTES);
  assert.equal(detail.run.url, `https://instance.example/automations/${definition.id}/runs/${id}`);
});

testWithFixture('an auto run paused by the cost gate can be approved and rejected over MCP', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'auto' });
  // What advanceAfterReport does when the gate defers or skips the acting step.
  const paused = (key: string) => readyRun(f, definition.id, key, { skipReason: 'Acting paused: usage is at 97%.' });
  const approvedId = await paused('auto-paused-1');
  const approval = (await f.call('approve_automation_run', { runId: approvedId, note: 'Go ahead.', idempotencyKey: 'approve-auto-1' })).data as Receipt;
  assert.equal(approval.result.state, 'acting');
  assert.deepEqual(f.acting, [{ runId: approvedId, note: 'Go ahead.' }]);
  assert.deepEqual((await f.call('approve_automation_run', { runId: approvedId, note: 'Go ahead.', idempotencyKey: 'approve-auto-1' })).data, approval);
  assert.equal(f.acting.length, 1);

  const rejectedId = await paused('auto-paused-2');
  const rejection = (await f.call('reject_automation_run', { runId: rejectedId, idempotencyKey: 'reject-auto-2' })).data as Receipt;
  assert.equal(rejection.result.state, 'rejected');

  // An auto run that is not waiting still goes through the guarded transition, which refuses it.
  const queued = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'auto-queued-3' })).data as Receipt;
  const refused = (await f.call('approve_automation_run', { runId: queued.result.runId, idempotencyKey: 'approve-auto-3' })).data as Receipt;
  assert.equal(refused.state, 'failed');
  assert.equal(refused.result.error?.code, 'AGENT_RUN_NOT_AWAITING_APPROVAL');
  assert.equal(f.acting.length, 1);
});

testWithFixture('get_automation_run fits the whole run, action summary included, under the MCP result bound', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'auto' });
  const triggered = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'large-run-1', source: 's'.repeat(255) })).data as Receipt;
  const id = triggered.result.runId;
  await transitionAgentRun(id, ['queued'], 'running', {}, { database: f.db });
  await transitionAgentRun(id, ['running'], 'report_ready', { report: 'short' }, { database: f.db });
  await transitionAgentRun(id, ['report_ready'], 'acting', {}, { database: f.db });
  // Every text at its stored character limit, in three-byte characters.
  const summary = '\u4e00'.repeat(AUTOMATION_ACTION_SUMMARY_MAX_CHARS);
  await transitionAgentRun(id, ['acting'], 'completed', { actionSummary: summary }, { database: f.db });
  await f.db('agent_runs').where({ id }).update({ report: '\u4e00'.repeat(AUTOMATION_REPORT_MAX_CHARS), operator_note: '\u4e00'.repeat(AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS) });
  type Detail = { run: { report: string; reportTruncated: boolean; actionSummary: string; actionSummaryTruncated?: boolean; operatorNote: string; url: string } };
  let detail = (await f.call('get_automation_run', { runId: id })).data as Detail;
  assert.ok(Buffer.byteLength(JSON.stringify(detail)) <= MAX_TOOL_RESULT_BYTES);
  assert.equal(detail.run.actionSummary, summary);
  assert.equal(detail.run.actionSummaryTruncated, undefined);
  assert.equal(detail.run.operatorNote.length, AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS);
  assert.equal(detail.run.reportTruncated, true);
  assert.ok(detail.run.report.length > 0);
  assert.ok(detail.run.url.endsWith(`/runs/${id}`));

  // Text that JSON-encodes six bytes a character is cut too, each with its flag.
  await f.db('agent_runs').where({ id }).update({ action_summary: '\u0001'.repeat(AUTOMATION_ACTION_SUMMARY_MAX_CHARS), failure_reason: '\u0001'.repeat(10_000) });
  detail = (await f.call('get_automation_run', { runId: id })).data as Detail;
  assert.ok(Buffer.byteLength(JSON.stringify(detail)) <= MAX_TOOL_RESULT_BYTES);
  assert.equal(detail.run.actionSummaryTruncated, true);
  assert.equal((detail.run as Record<string, unknown>).failureReasonTruncated, true);
  assert.equal(detail.run.reportTruncated, true);
});


testWithFixture('deprecated agent tool aliases keep schemas, authorization and legacy receipts', async f => {
  for (const name of AUTOMATION_TOOLS) {
    const canonical = f.catalog.find(tool => tool.name === name)!;
    const legacy = f.catalog.find(tool => tool.name === name.replace('_automation_', '_agent_'))!;
    assert.ok(legacy);
    assert.match(legacy.description, new RegExp(`Deprecated: use ${name}`));
    assert.equal(legacy.schema, canonical.schema);
    assert.equal(legacy.authorize, canonical.authorize);
    assert.equal(legacy.scope, canonical.scope);
    assert.equal(legacy.readOnly, canonical.readOnly);
  }
  const definition = await f.define(['acme/app']);
  const args = { definitionId: definition.id, idempotencyKey: 'legacy-trigger-1' };
  const legacy = (await f.call('trigger_agent_run', args)).data;
  assert.deepEqual(legacy.result.continuation, { agentRunId: legacy.result.runId });
  const canonical = (await f.call('trigger_automation_run', args)).data;
  assert.equal(canonical.result.runId, legacy.result.runId);
  assert.deepEqual(canonical, legacy);
  await assert.rejects(f.call('trigger_automation_run', { ...args, source: 'changed' }), (error: McpError) => error.code === 'IDEMPOTENCY_CONFLICT');
  assert.equal(f.enqueued.length, 1);
  await transitionAgentRun(legacy.result.runId, ['queued'], 'running', {}, { database: f.db });
  const tracked = (await f.call('get_operation', { operationId: legacy.operationId })).data;
  assert.equal(tracked.targetState.agentRunId, legacy.result.runId);
  assert.equal(tracked.lifecycle.state, 'running');
  assert.deepEqual((await f.call('get_agent_definition_contract', {})).data, AUTOMATION_DEFINITION_CONTRACT);
  const agent = { ...f.principal, grant: { ...f.principal.grant, clientId: AGENT_RUN_MCP_CLIENT_ID } } as McpPrincipal;
  for (const name of ['trigger_agent_run', 'approve_agent_run', 'reject_agent_run']) {
    await assert.rejects(f.call(name, { ...(name.startsWith('trigger') ? { definitionId: definition.id } : { runId: legacy.result.runId }), idempotencyKey: 'legacy-forbidden-1' }, agent),
      (error: McpError) => error.code === 'AGENT_RECURSION_FORBIDDEN');
  }
});


testWithFixture('new automation receipts replay through legacy approval and rejection aliases', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'preview' });
  for (const action of ['approve', 'reject']) {
    const id = await readyRun(f, definition.id, `new-${action}-trigger`);
    const args = { runId: id, idempotencyKey: `new-${action}-decision` };
    const decided = (await f.call(`${action}_automation_run`, args)).data;
    assert.deepEqual(decided.result.continuation, { automationRunId: id });
    assert.deepEqual((await f.call(`${action}_agent_run`, args)).data, decided);
  }
  assert.equal(f.acting.length, 1);
});


testWithFixture('MCP automation tools read extensions but cannot write them into definitions', async f => {
  for (const name of ['create_automation_definition', 'update_automation_definition', 'create_agent_definition', 'update_agent_definition']) assert.equal(f.catalog.find(tool => tool.name === name), undefined);
  const definition = await f.define(['acme/app']);
  const extensions = { servers: ['docs'], skills: [] };
  for (const family of ['automation', 'agent']) {
    for (const action of ['trigger', 'approve', 'reject']) {
      const tool = f.catalog.find(tool => tool.name === `${action}_${family}_run`)!;
      const args = action === 'trigger' ? { definitionId: definition.id, idempotencyKey: 'selection-write' } : { runId: 'run' };
      assert.equal(tool.schema.safeParse({ ...args, extensions }).success, false);
      assert.equal(tool.schema.safeParse({ ...args, extensionProfile: { instanceId: 'instance', profileId: 'profile', revision: 1 } }).success, false);
    }
  }
  assert.equal((await f.db('agent_definitions').where({ id: definition.id }).first()).extensions, null);
  // Definitions stored with added items round-trip through the read tools.
  await f.db('agent_definitions').where({ id: definition.id }).update({ extensions: JSON.stringify(extensions) });
  assert.deepEqual((await f.call('get_automation_definition', { definitionId: definition.id })).data.definition.extensions, extensions);
  const listed = (await f.call('list_automation_definitions', {})).data.definitions.find((d: { id: string }) => d.id === definition.id);
  assert.deepEqual(listed.extensions, extensions);
});

testWithFixture('get_automation_run and list_automation_runs expose the unproductive-run flags', async f => {
  const definition = await f.define(['acme/app'], { autonomyMode: 'auto', pauseWhenUnproductive: true });
  const receipt = (await f.call('trigger_automation_run', { definitionId: definition.id, idempotencyKey: 'no-change-run-1' })).data as Receipt;
  const id = receipt.result.runId;
  await transitionAgentRun(id, ['queued'], 'running', {}, { database: f.db });
  await transitionAgentRun(id, ['running'], 'report_ready', { report: 'Open two issues.', reportHash: 'b'.repeat(64), reportNovelty: 'new' }, { database: f.db });
  await transitionAgentRun(id, ['report_ready'], 'acting', {}, { database: f.db });
  await transitionAgentRun(id, ['acting'], 'completed', { actionSummary: 'Nothing to do.', actingMutations: 0 }, { database: f.db });

  const detail = (await f.call('get_automation_run', { runId: id })).data as { run: Record<string, unknown> };
  assert.equal(detail.run.state, 'completed');
  assert.equal(detail.run.reportHash, 'b'.repeat(64));
  assert.equal(detail.run.reportNovelty, 'new');
  assert.equal(detail.run.actingMutations, 0);
  assert.equal(detail.run.noChangeReason, 'no_op_action');
  const listed = (await f.call('list_automation_runs', { definitionId: definition.id })).data as { runs: Array<Record<string, unknown>> };
  assert.equal(listed.runs[0].actingMutations, 0);
  assert.equal(listed.runs[0].noChangeReason, 'no_op_action');
  const summary = (await f.call('list_automation_definitions', {})).data as { definitions: Array<Record<string, unknown>> };
  assert.equal(summary.definitions[0].pauseWhenUnproductive, true);
});


testWithFixture('get_agent_run returns the grants for both phases, never credentials or unrelated private names', async f => {
  const {recordGitHubTokenScope} = await import('../../core/src/auth/githubTokenScopeStore.js');
  const definition = await f.define(['acme/app']);
  const receipt = (await f.call('trigger_automation_run', {definitionId: definition.id, idempotencyKey: 'grants-1'})).data as Receipt;
  const id = receipt.result.runId;
  await f.db('agent_runs').where({id}).update({report_task_id: 'report-id', action_task_id: 'action-id'});
  const repositories = [{id: 14, fullName: 'acme/app'}, {id: 22, fullName: 'secret/unrelated'}];
  const base = {authMode: 'relay' as const, permissions: {contents:'read'}, repositories,
    repositorySelection: 'selected' as const, droppedOptionalPermissions: ['checks'], expiresAt: '2027-01-01T00:00:00.000Z',
    token: 'synthetic-never-stored', tokenHash: 'never-stored-either'};
  for (const [taskId, kind] of [['report-id', 'agent'], ['action-id', 'clone-transport']] as const) {
    await f.db('tasks').insert({task_id:taskId, repository:'acme/app', task_type:'agent-run'});
    await f.db('task_history').insert({task_id:taskId, state:'running'});
    await recordGitHubTokenScope({...base, kind}, {repository:'acme/app', taskId}, f.db);
    const event = await f.db('task_history').where({task_id:taskId}).orderBy('history_id','desc').first();
    assert.equal(event.state, 'running'); assert.match(event.reason,/read-only, 2 granted repositories; checks dropped/);
  }
  assert.doesNotMatch(JSON.stringify(await f.db('run_github_token_scopes').select('*')), /never-stored/);
  const scopes = ((await f.call('get_agent_run', {runId:id})).data as {run:{githubGrants:{entries:import('@propr/shared').RecordedGitHubTokenScope[]}}}).run.githubGrants;
  assert.deepEqual(scopes.entries.map(s=>s.kind), ['clone-transport','agent']);
  assert.deepEqual(scopes.entries[0].repositories, [repositories[0]]);
  assert.equal(scopes.entries[0].omittedRepositories, 1);
  assert.doesNotMatch(JSON.stringify(scopes), /secret\/unrelated|never-stored/);
});
