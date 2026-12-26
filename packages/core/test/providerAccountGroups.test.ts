import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, afterEach, test } from 'node:test';
import knex, { type Knex } from 'knex';
import { db as globalDb } from '../src/db/connection.js';
import { up as migrateCursors } from '../src/db/migrations/20260830000000_create_synthetic_routing_cursors.js';
import { up as migrateConfig } from '../src/db/migrations/20251217000000_add_system_configs.js';
import { loadProviderAccountGroups, loadRoutableAgents, projectProviderAccountGroups, saveProviderAccountGroups } from '../src/config/providerAccountGroups.js';
import { loadSyntheticAgents } from '../src/config/configManagerSyntheticAgents.js';
import { saveConfig } from '../src/config/configStore.js';
import { SyntheticRoutingService } from '../src/services/syntheticRoutingService.js';
import type { Agent, AgentConfig, AgentTaskOptions } from '../src/agents/types.js';

const databases: Knex[] = [];
afterEach(async () => { await Promise.all(databases.splice(0).map(db => db.destroy())); });
after(() => globalDb.destroy());
async function fixture() {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  databases.push(db);
  await db.schema.createTable('tasks', t => t.string('task_id').primary());
  await (await import('../src/db/migrations/20261224010000_provider_account_task_bindings.js')).up(db);
  await migrateCursors(db);
  await migrateConfig(db);
  const model = 'gpt-6.2-sol';
  const base = (alias: string, type: AgentConfig['type'] = 'codex'): AgentConfig => ({
    id: 'id-' + alias, alias, type, enabled: true, configPath: 'fixture/' + alias,
    dockerImage: 'fixture', supportedModels: [model], defaultModel: model,
  });
  const a = base('codex'), b = base('codex-tg'), foreign = base('codex-imposter', 'claude');
  b.supportedModels.push('gpt-private');
  const accounts = [b, foreign, a];
  const save = () => saveConfig('agents', accounts, db);
  await save();
  const used = new Map<string, number | undefined>(accounts.map(account => [account.alias, 40]));
  const scopes = new Map(accounts.map(row => [row.alias, 'verified-' + row.id]));
  const calls: string[] = [];
  const accountKeys = new Map(accounts.map(row => [row.alias, row.id]));
  const quotaProof = new Map(accounts.map(row => [row.alias, 'tank-' + row.id]));
  let fail = false, deny = '', busy = '', wrong = '';
  const physical = new Map(accounts.map(config => [config.alias, {
    config,
    healthCheck: async () => true,
    analyze: async () => { calls.push(config.alias); return { success: !fail, response: '', modelUsed: model, executionTimeMs: 1 }; },
    executeTask: async () => { calls.push(config.alias); return { success: !fail, logs: 'provider error', modifiedFiles: [], modelUsed: model, executionTimeMs: 1 }; },
  } satisfies Agent]));
  let usageHook: (() => Promise<void>) | undefined;
  let readyHook: (() => Promise<void>) | undefined;
  const router = () => new SyntheticRoutingService({
    database: db, loadSyntheticConfigs: () => loadRoutableAgents(db), getDirectAgent: alias => physical.get(alias),
    accountReady: async agent => { await readyHook?.(); return agent.config.alias !== deny; }, aliasCapacity: async alias => alias !== busy,
    accountCredentialContext: async config => { const scope = scopes.get(config.alias); return scope ? { scope, accountKey: accountKeys.get(config.alias)!, mayUseTankQuota: true, tankIdentity: 'tank-' + config.id } : undefined; },
    usageSnapshotProvider: { getSnapshot: async alias => { await usageHook?.(); return used.get(alias) === undefined ? null : {
      accountScope: scopes.get(alias), tankIdentity: quotaProof.get(alias), directAgentAlias: alias === wrong ? 'foreign' : alias, sessionPercent: used.get(alias), weeklyPercent: 10, capturedAt: new Date(),
    }; } },
  });
  const group = (pinnedMemberId?: string, requestedModel = model, taskId?: string) => router().begin({
    requestedAgentAlias: 'accounts-codex', requestedModel, requiredTokens: 0, pinnedMemberId, deferOnCapacity: true, taskId,
  });
  const start = () => saveProviderAccountGroups(['codex'], db);
  return { onUsage: (hook: () => Promise<void>) => { usageHook = hook; }, onReady: (hook: () => Promise<void>) => { readyHook = hook; }, db, accounts, a, b, foreign, used, scopes, accountKeys, quotaProof, group, start, save, model, calls, router,
    fail: () => { fail = true; }, deny: (alias: string) => { deny = alias; }, busy: (alias: string) => { busy = alias; }, wrong: (alias: string) => { wrong = alias; } };
}

test('off by default; native opt-in projects exact-model membership without writing a synthetic agent', async () => {
  const f = await fixture();
  assert.deepEqual(await loadProviderAccountGroups(f.db), []);
  assert.deepEqual(await loadRoutableAgents(f.db), []);
  await f.start();
  const [route] = await loadRoutableAgents(f.db);
  assert.equal(route.alias, 'accounts-codex');
  assert.deepEqual(route.models.find(m => m.id === 'gpt-private')?.members.map(m => m.directAgentAlias), ['codex-tg']);
  assert.deepEqual(await loadSyntheticAgents(f.db), []);
  assert.equal((await f.group(undefined, 'gpt-private').select()).physicalAgentAlias, 'codex-tg');
  const collision = { ...f.foreign, alias: 'accounts-codex' };
  assert.deepEqual(projectProviderAccountGroups(['codex'], [...f.accounts, collision], []), []);
});

test('workers share a durable fair cursor; a pinned re-entry reuses its member without a second advance', async () => {
  const f = await fixture(); await f.start();
  const selections = await Promise.all(Array.from({ length: 10 }, () => f.group().select()));
  assert.equal(selections.filter(s => s.physicalAgentAlias === 'codex').length, 5);
  assert.equal(selections.filter(s => s.physicalAgentAlias === 'codex-tg').length, 5);
  const first = selections[0];
  assert.equal((await f.group(first.memberId).select()).memberId, first.memberId);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 10);
  f.busy(first.physicalAgentAlias);
  assert.notEqual((await f.group(first.memberId).select()).memberId, first.memberId);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 10);
});

test('account-wide headroom, fresh alias, health, exact model and capacity are independent gates', async () => {
  const f = await fixture(); await f.start();
  f.used.set('codex', 95);
  for (let i = 0; i < 3; i++) assert.equal((await f.group().select()).physicalAgentAlias, 'codex-tg');
  f.used.set('codex-tg', 99);
  const low = await Promise.all([f.group().select(), f.group().select()]);
  assert.equal(new Set(low.map(s => s.physicalAgentAlias)).size, 2);
  f.used.set('codex', 100); f.used.set('codex-tg', undefined);
  assert.equal((await f.group().select()).physicalAgentAlias, 'codex-tg', 'unknown quota is eligible');
  f.used.set('codex-tg', 100); f.wrong('codex-tg');
  assert.equal((await f.group().select()).physicalAgentAlias, 'codex-tg', 'mismatched quota is ignored, not applied to execution credential');
  f.used.set('codex-tg', 12);
  f.wrong(''); f.deny('codex-tg');
  await assert.rejects(f.group().select(), /not ready/);
  f.deny(''); f.busy('codex-tg');
  await assert.rejects(f.group().select(), { name: 'AgentCapacityError' });
});

test('direct pins and physical failures never replay under a different credential; disabling before start refuses', async () => {
  const f = await fixture(); await f.start(); f.fail();
  const direct = f.router().begin({ requestedAgentAlias: 'codex-tg', requestedModel: f.model });
  assert.equal((await direct.select()).physicalAgentAlias, 'codex-tg');
  const run = f.group(); const selection = await run.select();
  assert.equal((await run.executeTask({ worktreePath: '/fixture', prompt: 'fixture' } as AgentTaskOptions)).success, false);
  assert.deepEqual(f.calls, [selection.physicalAgentAlias]);
  const pending = f.group(); await pending.select(); await saveProviderAccountGroups([], f.db);
  await assert.rejects(pending.analyze('hello'), /no longer available/);
  assert.equal(f.calls.length, 1);
  await f.start();
  const nearingReset = f.group(); const prior = await nearingReset.select();
  f.used.set(prior.physicalAgentAlias, 100);
  await assert.rejects(nearingReset.analyze('hello'), /no longer has confirmed quota/);
  assert.equal(f.calls.length, 1);
  await saveProviderAccountGroups([], f.db);
  await assert.rejects(f.group().select(), /Agent not found/);
});

test('one task remains bound across process retries and concurrent claims; no cursor step on repeat', async () => {
  const f = await fixture(); await f.start(); await f.db('tasks').insert({ task_id: 'T-1' });
  const request = () => f.group(undefined, f.model, 'T-1');
  const claims = await Promise.all(Array.from({ length: 10 }, () => request().select()));
  assert.equal(new Set(claims.map(s => s.memberId)).size, 1);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
  const alias = claims[0].physicalAgentAlias;
  f.busy(alias);
  await assert.rejects(request().select(), { name: 'AgentCapacityError' });
  f.busy(''); f.used.set(alias, 100);
  await assert.rejects(request().select(), /bound provider account/);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
});

test('duplicate credential homes do not receive extra turns, including symlinks; no credential reads are needed', async t => {
  const f = await fixture();
  const root = await mkdtemp(path.join(tmpdir(), 'propr-group-home-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const base = path.join(root, 'first'); await mkdir(base);
  const alias = path.join(root, 'alias'); await symlink(base, alias);
  const shared = { ...f.a, id: 'alias-of-a', alias: 'codex-x', configPath: alias };
  f.a.configPath = base;
  const [g] = projectProviderAccountGroups(['codex'], [...f.accounts, shared], []);
  assert.deepEqual(g.models.find(m => m.id === f.model)?.members.map(m => m.directAgentAlias), ['codex', 'codex-tg']);
  shared.configPath = path.join(root, 'other'); shared.envVars = { HOME: root };
  assert.deepEqual(projectProviderAccountGroups(['codex'], [shared], []), []);
});
test('editing credential binding in place cannot charge the new account’s quota to an old registry object', async () => {
  const f = await fixture(); await f.start(); f.used.set('codex-tg', 100);
  await f.db('tasks').insert({ task_id: 'T-2' });
  const session = f.group(undefined, f.model, 'T-2'); await session.select();
  f.accounts[f.accounts.indexOf(f.a)] = { ...f.a, configPath: 'fixture/new-home' }; await f.save();
  await assert.rejects(session.analyze('hello'), /no longer available/);
  await assert.rejects(f.group(undefined, f.model, 'T-2').select(), /identity or exact model changed/);
  assert.deepEqual(f.calls, []);
});

test('ordered placement can use a ready second runner without launching work on the first', async () => {
  const { anyListedRunnerReady } = await import('../src/services/providerAccountReadiness.js');
  const listed = ['refused', 'offline', 'docker'].map(id => ({ runner: { id }, refusal: id === 'refused' ? 'disabled' : undefined })) as Parameters<typeof anyListedRunnerReady>[0];
  const probes: string[] = [];
  assert.equal(await anyListedRunnerReady(listed, async id => { probes.push(id); if (id === 'offline') throw new Error('offline'); return true; }), true);
  assert.deepEqual(probes, ['offline', 'docker']);
  assert.equal(await anyListedRunnerReady(listed, async () => false), false);
});

test('a different sign-in on an unchanged credential path cannot resume a running task; quota does not substitute for execution identity', async () => {
  const f = await fixture(); await f.start(); f.used.set('codex-tg', 100);
  await f.db('tasks').insert({ task_id: 'T-3' });
  const start = () => f.group(undefined, f.model, 'T-3');
  const first = start(); await first.select();
  f.scopes.set('codex', 'different-account');
  await assert.rejects(first.analyze('hello'), /confirmed quota/);
  await assert.rejects(start().select(), /bound provider account/);
  f.scopes.delete('codex');
  await assert.rejects(f.group().select(), /credential context unavailable/);
  assert.deepEqual(f.calls, []);
});
test('a matching exhausted model window vetoes only the corresponding model, never substitutes for global windows', async () => {
  const { inspectSubscriptionLimits } = await import('../src/services/syntheticSubscriptionReadiness.js');
  const req = { directAgentAlias: 'claude-one', usageLimits: { sessionMaxPercent: 100, weeklyMaxPercent: 100 } };
  const usage = { getSnapshot: async () => ({ directAgentAlias: 'claude-one', capturedAt: new Date(), accountScope: 'verified',
    sessionPercent: 40, weeklyPercent: 30, exhaustedModels: ['Sonnet'] }) };
  assert.deepEqual(await inspectSubscriptionLimits(req, usage, 'brief', 'claude-sonnet-5-6'), { refusal: 'model-specific usage cap reached', quota: {} });
  assert.equal((await inspectSubscriptionLimits(req, usage, 'brief', 'claude-opus-5-6') as {headroom: number}).headroom, .6);
});

test('queued epic label round-trips to the named group (including truncated custom models); a removed group/model refuses', async t => {
  const { AgentRegistry } = await import('../src/agents/AgentRegistry.js');
  const { resolveLlmLabel } = await import('../src/config/modelLabelResolution.js');
  const { queuedModelLabel } = await import('../src/services/taskPlanning/epicQueueModelLabel.js');
  const f = await fixture();
  const long = 'gpt-custom-model-' + 'abc'.repeat(30);
  const config = { ...f.a, alias: 'accounts-codex', supportedModels: [f.model, long], defaultModel: f.model };
  const entry = { config } as Agent, original = { config: f.a } as Agent;
  let exists = true;
  const registry = AgentRegistry.getInstance();
  t.mock.method(registry, 'ensureInitialized', async () => undefined);
  t.mock.method(registry, 'getAgentByAlias', (alias: string) => alias === config.alias && exists ? entry : alias === f.a.alias ? original : undefined);
  t.mock.method(registry, 'getAllAgents', () => exists ? [original, entry] : [original]);
  for (const model_name of [f.model, long]) {
    const gitLabel = await queuedModelLabel({ agent_alias: config.alias, model_name });
    assert.ok(gitLabel?.startsWith('llm-accounts-codex~'));
    assert.deepEqual(await resolveLlmLabel(gitLabel!.slice(4)), { agentAlias: config.alias, model: model_name });
  }
  assert.deepEqual(await resolveLlmLabel('accounts-codex:' + f.model), { agentAlias: config.alias, model: f.model });
  exists = false;
  assert.equal(await queuedModelLabel({ agent_alias: config.alias, model_name: f.model }), null);
  await assert.rejects(resolveLlmLabel('accounts-codex~' + f.model));
  await assert.rejects(resolveLlmLabel('accounts-codex-' + f.model));
  exists = true; config.supportedModels = [long];
  assert.equal(await queuedModelLabel({ agent_alias: config.alias, model_name: f.model }), null);
  await assert.rejects(resolveLlmLabel('accounts-codex:' + f.model));
});

test('removing a group during a final runner probe cannot launch its old handle', async () => {
  const f = await fixture(); await f.start();
  const pending = f.group(); await pending.select();
  f.onReady(async () => { await saveProviderAccountGroups([], f.db); });
  await assert.rejects(pending.analyze('hello'), /no longer available/);
  assert.deepEqual(f.calls, []);
});

test('reauthenticating the same home while the final runner readiness probe is pending cannot start a call', async () => {
  const f = await fixture(); await f.start();
  const session = f.group(); const selection = await session.select();
  f.onReady(async () => { f.scopes.set(selection.physicalAgentAlias, 'different-login-same-home'); });
  await assert.rejects(session.analyze('hello'), /confirmed quota/);
  assert.deepEqual(f.calls, []);
});

test('registry default cannot choose a different account if the selected automatic group disappears', async () => {
  const { AgentRegistry } = await import('../src/agents/AgentRegistry.js');
  const registry = AgentRegistry.getInstance();
  const previous = registry.getDefaultAgentAlias();
  try {
    registry.setDefaultAgentAlias('accounts-codex');
    assert.throws(() => registry.getDefaultAgent(), /Default account group.*unavailable/);
  } finally { registry.setDefaultAgentAlias(previous); }
});

test('malformed group configuration disables automatic routing without disabling direct accounts', async () => {
  const f = await fixture(); await f.start();
  await saveConfig('provider_account_groups', ['unknown-provider'], f.db);
  assert.deepEqual(await loadRoutableAgents(f.db), []);
  await assert.rejects(f.group().select(), /Agent not found/);
  const pinned = f.router().begin({ requestedAgentAlias: 'codex-tg', requestedModel: f.model });
  assert.equal((await pinned.select()).physicalAgentAlias, 'codex-tg');
});

test('known active CLI version below model minimum is excluded without requiring a live entitlement probe', async () => {
  const { accountModelCompatible } = await import('../src/services/providerAccountReadiness.js');
  const f = await fixture();
  const agent = { config: f.a } as Agent;
  assert.equal(await accountModelCompatible(agent, f.model, '2.1.354', async () => '2.1.353'), false);
  assert.equal(await accountModelCompatible(agent, f.model, '2.1.354', async () => '2.1.354'), true);
  assert.equal(await accountModelCompatible(agent, f.model, '2.1.354', async () => undefined), true);
});

test('enabling and disabling a native provider group leaves existing cross-agent synthetic routing intact', async () => {
  const { randomUUID } = await import('node:crypto');
  const { saveSyntheticAgents } = await import('../src/config/configManagerSyntheticAgents.js');
  const f = await fixture();
  const pool = { id: randomUUID(), alias: 'my-cross-agent', enabled: true, defaultModel: 'balanced', models: [{
    id: 'balanced', enabled: true, strategy: 'round_robin' as const, members: [f.a, f.foreign].map(account =>
      ({ id: randomUUID(), directAgentAlias: account.alias, model: f.model, enabled: true, priority: 1 })),
  }] };
  const expected = await saveSyntheticAgents([pool], f.db);
  const rotate = () => f.router().begin({ requestedAgentAlias: 'my-cross-agent', requestedModel: 'balanced' }).select();
  const before = await rotate(); await f.start(); const during = await rotate();
  assert.notEqual(before.physicalAgent.config.type, during.physicalAgent.config.type);
  assert.deepEqual(await loadSyntheticAgents(f.db), expected);
  await saveProviderAccountGroups([], f.db); assert.equal((await rotate()).physicalAgentAlias, before.physicalAgentAlias);
  assert.deepEqual(await loadSyntheticAgents(f.db), expected);
});

test('revoking account routing while the final quota read is pending prevents physical invocation', async () => {
  const f = await fixture(); await f.start(); const run = f.group(); await run.select();
  f.onUsage(async () => { await saveProviderAccountGroups([], f.db); });
  await assert.rejects(run.analyze('hello'), /no longer available/);
  assert.deepEqual(f.calls, []);
});

test('subcalls forked from an existing durable task retain its physical account binding', async () => {
  const f = await fixture(); await f.start(); await f.db('tasks').insert({ task_id: 'forked' });
  const first = f.group(undefined, f.model, 'forked'); const selected = await first.select();
  assert.equal((await first.fork().select()).physicalAgentAlias, selected.physicalAgentAlias);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
});

test('native preflight reuses an existing task binding and waits for its own quota and capacity', async () => {
  const f = await fixture(); await f.start(); await f.db('tasks').insert({ task_id: 'capacity-task' });
  const selected = await f.group(undefined, f.model, 'capacity-task').select();
  const alias = selected.physicalAgentAlias;
  const registry = { beginRoutingSession: f.router().begin.bind(f.router()) };
  const { checkJobAgentCapacity } = await import('../../../src/jobs/agentCapacityDeferral.js');
  const { checkQueuedSubscriptionUsage } = await import('../../../src/jobs/subscriptionUsageDeferral.js');
  const options = { taskId: 'capacity-task', registry, usage: { loadConfigs: () => loadRoutableAgents(f.db), getRegistry: async () => registry } };
  let data: import('../src/queue/taskQueue.types.js').AgentCapacityDeferralData = {};
  const job = { get data() { return data; }, updateData: async (next: typeof data) => { data = next; } };
  const policy = { PROPR_AGENT_RUN_ALIAS_LIMITS: 'codex=1,codex-tg=1', PROPR_AGENT_RUN_LIMIT: '4', PROPR_INSTANCE_ID: 'capacity-native-fixture' };
  const before = Object.fromEntries(Object.keys(policy).map(key => [key, process.env[key]])); Object.assign(process.env, policy);
  try {
    f.busy(alias);
    await assert.rejects(checkJobAgentCapacity(job, [{ agentAlias: 'accounts-codex', model: f.model }], options), error => (error as { aliases?: string[] }).aliases?.join(',') === alias);
    assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
    assert.ok(!data.agentCapacitySelections);
    f.busy(''); f.used.set(alias, undefined);
    await checkQueuedSubscriptionUsage(job, [{ agentAlias: 'accounts-codex', model: f.model }], { ...options.usage, taskId: options.taskId });
    assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1, 'unknown quota keeps the bound account without rotating');
    f.used.set(alias, 30); f.scopes.set(alias, 'different-login');
    await assert.rejects(checkJobAgentCapacity(job, [{ agentAlias: 'accounts-codex', model: f.model }], options), /bound provider account login changed/);
    f.scopes.set(alias, selected.physicalAccountScope!);
    const admitted = await checkJobAgentCapacity(job, [{ agentAlias: 'accounts-codex', model: f.model }], options);
    assert.equal(admitted?.reservations[0].directAlias, alias);
    assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
  } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

test('first capacity preflight is a scoped pin, not a durable binding, including draft IDs with foreign keys enabled', async () => {
  const f = await fixture(); await f.start(); await f.db.raw('PRAGMA foreign_keys = ON');
  const registry = f.router(), taskId = 'not-yet-a-task';
  const { reserveAgentCapacity } = await import('../src/agents/agentCapacity.js');
  const policy = { PROPR_AGENT_RUN_ALIAS_LIMITS: 'codex=1,codex-tg=1', PROPR_AGENT_RUN_LIMIT: '4', PROPR_INSTANCE_ID: 'capacity-native-fixture' };
  const before = Object.fromEntries(Object.keys(policy).map(key => [key, process.env[key]])); Object.assign(process.env, policy);
  try {
    const first = await reserveAgentCapacity({ beginRoutingSession: registry.begin.bind(registry) }, { agentAlias: 'accounts-codex', model: f.model, taskId });
    assert.ok(first?.accountScope); assert.equal(Number((await f.db('provider_account_task_bindings').count({ n: 'task_id' }).first())!.n), 0);
    const pin = { requestedAgentAlias: 'accounts-codex', requestedModel: f.model, taskId, pinnedMemberId: first.memberId, pinnedAccountScope: first.accountScope };
    assert.equal((await registry.begin(pin).select()).memberId, first.memberId, 'draft route preserves the selected account without a task FK');
    assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
    await f.db('tasks').insert({ task_id: taskId });
    const second = await reserveAgentCapacity({ beginRoutingSession: registry.begin.bind(registry) }, { agentAlias: 'accounts-codex', model: f.model, taskId, pinnedMemberId: first.memberId, pinnedAccountScope: first.accountScope });
    assert.equal(second?.memberId, first.memberId); assert.equal(Number((await f.db('provider_account_task_bindings').count({ n: 'task_id' }).first())!.n), 0, 'capacity is not dispatch');
    await registry.begin(pin).select();
    const bound = await f.db('provider_account_task_bindings').where({ task_id: taskId }).first(); assert.equal(bound.member_id, first.memberId); assert.equal(bound.scope_key, first.accountScope);
    assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
  } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

test('unbound preflight may charge a different ready account, but never a changed login under the previous alias', async () => {
  const f = await fixture(); await f.start(); await f.db('tasks').insert({ task_id: 'unlaunched' });
  const registry = f.router(), request = { requestedAgentAlias: 'accounts-codex', requestedModel: f.model, taskId: 'unlaunched', preflightOnly: true, deferOnCapacity: true };
  const first = await registry.begin(request).select();
  assert.equal(Number((await f.db('provider_account_task_bindings').count({ n: 'task_id' }).first())!.n), 0);
  const old = { ...request, pinnedMemberId: first.memberId, pinnedAccountScope: first.physicalAccountScope, pinnedDirectAlias: first.physicalAgentAlias };
  f.used.set(first.physicalAgentAlias, 100);
  await registry.begin(old).assertSubscriptionUsageAvailable();
  const { checkQueuedSubscriptionUsage } = await import('../../../src/jobs/subscriptionUsageDeferral.js');
  await checkQueuedSubscriptionUsage({ data: { agentCapacitySelections: [{ requestedAlias: request.requestedAgentAlias, requestedModel: request.requestedModel,
    directAlias: first.physicalAgentAlias, memberId: first.memberId, accountScope: first.physicalAccountScope }] } },
    [{ agentAlias: request.requestedAgentAlias, model: request.requestedModel }],
    { taskId: request.taskId, loadConfigs: () => loadRoutableAgents(f.db), getRegistry: async () => ({ beginRoutingSession: registry.begin.bind(registry) }) });
  const next = await registry.begin(old).select(); assert.notEqual(next.physicalAgentAlias, first.physicalAgentAlias);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 1);
  f.used.set(first.physicalAgentAlias, 20); f.scopes.set(first.physicalAgentAlias, 'changed-login');
  const moved = await registry.begin(old).select(); assert.equal(moved.physicalAgentAlias, next.physicalAgentAlias);
  f.used.set(next.physicalAgentAlias, 100);
  await assert.rejects(registry.begin(old).select(), /No eligible provider account with verified identity/);
  assert.equal(Number((await f.db('provider_account_task_bindings').count({ n: 'task_id' }).first())!.n), 0);
});

test('all physical provider groups project exact models and rotate when quota is unavailable, including stale monitoring', async () => {
  const { GROUPABLE_ACCOUNT_PROVIDERS } = await import('@propr/shared');
  for (const provider of GROUPABLE_ACCOUNT_PROVIDERS) {
    const f = await fixture();
    const model = provider === 'antigravity' ? 'antigravity-gemini-4-neon' : provider === 'pi' ? 'pi-anthropic/claude-opus-5-6' : 'custom-model';
    for (const account of [f.a, f.b]) { account.type = provider; account.supportedModels = [model]; account.defaultModel = model; }
    f.foreign.type = 'dot'; f.used.clear(); await f.save(); await saveProviderAccountGroups([provider], f.db);
    const begin = () => f.router().begin({ requestedAgentAlias: `accounts-${provider}`, requestedModel: model, requiredTokens: 0 });
    assert.deepEqual((await loadRoutableAgents(f.db))[0].models.map(row => row.id), [model]);
    await begin().assertSubscriptionUsageAvailable(); assert.equal(await f.db('synthetic_routing_cursors').first(), undefined);
    const selected = await Promise.all(Array.from({ length: 4 }, () => begin().select()));
    assert.equal(selected.filter(s => s.physicalAgentAlias === f.a.alias).length, 2, provider);
    assert.equal(selected.filter(s => s.physicalAgentAlias === f.b.alias).length, 2, provider);
    assert.ok(selected.every(s => s.selectionReason.includes('quota unknown')), provider);
    f.a.enabled = false; await f.save();
    assert.equal((await begin().select()).physicalAgentAlias, f.b.alias, provider);
  }
});
test('measured ample and unknown rotate fairly; low measured waits only when measured ample exists', async () => {
  const f = await fixture(); await f.start(); f.used.set('codex-tg', undefined);
  const selected = await Promise.all(Array.from({length: 6}, () => f.group().select()));
  assert.equal(selected.filter(row => row.physicalAgentAlias === 'codex').length, 3);
  f.used.set('codex', 99);
  assert.equal(new Set((await Promise.all([f.group().select(), f.group().select()])).map(row => row.physicalAgentAlias)).size, 2);
});
test('matching copied login contexts cannot earn extra turns or bypass a known exhausted quota', async () => {
  const f = await fixture(); await f.start(); f.accountKeys.set('codex-tg', f.accountKeys.get('codex')!);
  const selected = await Promise.all(Array.from({length: 4}, () => f.group().select()));
  assert.equal(new Set(selected.map(row => row.physicalAgentAlias)).size, 1);
  f.used.set('codex', undefined); f.used.set('codex-tg', 100);
  await assert.rejects(f.group().assertSubscriptionUsageAvailable(), /usage cap reached/);
  await assert.rejects(f.group().select(), /matching credential context usage cap reached/);
  assert.equal((await f.db('synthetic_routing_cursors').first()).cursor, 4);
});
test('known caps refuse native preflight before a cursor or task binding is consumed', async () => {
  const f = await fixture(); await f.start(); f.used.set('codex', 100); f.used.set('codex-tg', 100);
  await assert.rejects(f.group().assertSubscriptionUsageAvailable(), /usage cap reached/);
  assert.equal(await f.db('synthetic_routing_cursors').first(), undefined);
});

test('expanded native provider labels preserve exact namespaced and long model IDs and fail closed when disabled', async t => {
  const { AgentRegistry } = await import('../src/agents/AgentRegistry.js');
  const { resolveLlmLabel } = await import('../src/config/modelLabelResolution.js');
  const { queuedModelLabel } = await import('../src/services/taskPlanning/epicQueueModelLabel.js');
  const { GROUPABLE_ACCOUNT_PROVIDERS } = await import('@propr/shared');
  const registry = AgentRegistry.getInstance();
  let entry: Agent | undefined;
  t.mock.method(registry, 'ensureInitialized', async () => undefined);
  t.mock.method(registry, 'getAgentByAlias', (alias: string) => entry?.config.alias === alias ? entry : undefined);
  t.mock.method(registry, 'getAllAgents', () => entry ? [entry] : []);
  for (const type of GROUPABLE_ACCOUNT_PROVIDERS) {
    const alias = `accounts-${type}`, model = `${type}-namespace/provider:custom-${'abc'.repeat(30)}`;
    entry = { config: { id: `provider-accounts/${type}`, alias, type, enabled: true, supportedModels: [model], defaultModel: model } } as Agent;
    const label = await queuedModelLabel({ agent_alias: alias, model_name: model });
    assert.ok(label?.startsWith('llm-' + alias + '~'));
    assert.deepEqual(await resolveLlmLabel(label!.slice(4)), { agentAlias: alias, model });
    assert.deepEqual(await resolveLlmLabel(alias + ':' + model), { agentAlias: alias, model });
    entry = undefined;
    await assert.rejects(resolveLlmLabel(label!.slice(4)));
    assert.equal(await queuedModelLabel({ agent_alias: alias, model_name: model }), null);
  }
});
