import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import knex from 'knex';
import { up } from './helpers/accountUsageSnapshots.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { comparableUsageBefore } from '../packages/core/src/services/accountUsageDelta.js';

const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
const agents: AgentConfig[] = ['alpha', 'beta'].map(alias => ({ id: alias, alias, type: 'codex', enabled: true, configPath: alias, supportedModels: [], dockerImage: 'agent' } satisfies AgentConfig));
const settings = { mode: 'external' as 'external' | 'bundled' | 'disabled', enabled: true, url: '' };
await mock.module('../packages/core/src/config/configManager.js', { namedExports: { loadAgentTankSettings: async () => ({ ...settings }), loadAgents: async () => agents } });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishUsageUpdate: async () => true }) } });
const clock = () => new Date().toISOString();
let failDisplayRefresh = false;
let wrongAccount = true;
let exactAgy: 'supported' | 'missing' | 'wrong' = 'supported';
let includeSession = false;
const hits: string[] = [];
const server = createServer((req, res) => {
  hits.push(req.method + ' ' + req.url);
  res.setHeader('content-type', 'application/json');
  if (req.url === '/status') {
    // The aggregate endpoint may have unbound rows or an outdated value for a configured account.
    res.end(JSON.stringify({ standalone: { name: 'standalone', usage: { session: { percent: 18 } } },
      display: { name: 'display', usage: { session: { percent: 99 } } } })); return;
  }
  if (req.url === '/refresh/display' && failDisplayRefresh) { res.statusCode = 503; res.end('{}'); return; }
  if (req.url === '/status/display') {
    res.end(JSON.stringify({ name: 'display', lastUpdated: clock(), usage: { session: { percent: 42 } } })); return;
  }
  if (req.url === '/refresh/antigravity' && exactAgy === 'missing') { res.statusCode = 404; res.end('{}'); return; }
  if (req.method === 'POST') { res.end('{}'); return; }
  if (req.url === '/status/alpha') {
    // The raw provider key differs from the canonical account ID. The latter is authoritative.
    res.end(JSON.stringify({ id: 'alpha', provider: 'codex', raw: { name: 'codex' }, last_updated: clock(),
      windows: [{ type: 'five_hour', label: '5h', used_percent: 5, remaining_percent: 95, resets_in_seconds: 600, model: null }] })); return;
  }
  if (req.url === '/status/beta') {
    res.end(JSON.stringify({ name: wrongAccount ? 'alpha' : 'beta', lastUpdated: clock(), usage: { fiveHour: { percentUsed: 70, resetsInSeconds: 100 } } })); return;
  }
  if (req.url === '/status/antigravity' || req.url === '/status/agy') {
    const id = req.url === '/status/agy' || exactAgy === 'wrong' ? 'agy' : 'antigravity';
    res.end(JSON.stringify({ id, provider: 'antigravity', raw: { name: 'antigravity' }, last_updated: clock(),
      windows: [{ type: 'session', model: null, used_percent: id === 'agy' ? 3 : 95 }] })); return;
  }
  if (req.url === '/status/grok-work' || req.url === '/status/grok-other') {
    res.end(JSON.stringify({ id: 'grok-work', provider: 'grok', last_updated: clock(), windows: [
      { type: 'weekly', model: null, used_percent: 8 }, { type: 'monthly', model: null, used_percent: 62 },
    ] })); return;
  }
  if (req.url === '/status/go-work' || req.url === '/status/go-other') {
    res.end(JSON.stringify({ id: 'go-work', provider: 'opencode', last_updated: clock(), windows: [
      { type: 'five_hour', model: null, used_percent: 5 }, { type: 'weekly', model: null, used_percent: 8 },
      { type: 'monthly', model: null, used_percent: 62 },
    ] })); return;
  }
  if (req.url === '/status/partial') {
    res.end(JSON.stringify({ id: 'partial', provider: 'codex', last_updated: clock(), windows: [
      { type: 'weekly', model: null, used_percent: 30 }, { type: 'session', model: 'one-model', used_percent: 1 },
      ...(includeSession ? [{ type: 'five_hour', model: null, used_percent: 7 }] : []),
    ] })); return;
  }
  res.statusCode = 404; res.end('{}');
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
settings.url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
after(async () => { await db.destroy(); await new Promise<void>(r => server.close(() => r())); });
const { readAccountUsageForAlias, accountUsageStatus, accountDeltaStatus, configuredUsageHistoryScopes, readAccountUsageForDisplay } =
  await import('../packages/core/src/services/accountUsageSources.js');

async function recordedUsage(alias: string) {
  let captured: { percent_used: number; account_scope: string } | undefined;
  for (let i = 0; i < 100 && !captured; i++) {
    captured = await db('agent_tank_usage_history').where({ agent: alias }).first();
    if (!captured) await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(captured, 'the worker recorded the measured account in history');
  return captured;
}

test('configured external accounts use exact endpoint and ID, share fresh data, reject wrong account, and recover independently', async () => {
  const unknown = await readAccountUsageForAlias('alpha', { refresh: false });
  assert.equal(unknown?.state, 'unknown');
  assert.equal(hits.length, 0, 'cache-only cost gate must not refresh');
  const [a, b] = await Promise.all(['alpha', 'beta'].map(alias => readAccountUsageForAlias(alias)));
  assert.equal(a?.state, 'fresh'); assert.equal(a?.sample?.windows[0].used_percent, 5);
  assert.equal(b?.state, 'error'); assert.equal(b?.sample, undefined);
  const a2 = await readAccountUsageForAlias('alpha');
  assert.deepEqual(a2, a);
  assert.equal(hits.length, 4, 'fresh reads never probe');
  assert.equal(await readAccountUsageForAlias('codex'), undefined, 'provider name is not an alias');
  assert.equal((await configuredUsageHistoryScopes(settings)).get('alpha'), a?.account.scope);
  const status = accountUsageStatus(a!);
  assert.equal(JSON.stringify(status).includes(a!.account.scope), false);
  assert.equal(status.name, 'alpha'); assert.equal(status.accountProvider, 'codex');
  // No UI/history read has occurred. The worker's successful probe alone records the exact capture.
  const captured = await recordedUsage('alpha');
  assert.equal(captured.percent_used, 5);
  assert.equal(captured.account_scope, a!.account.scope);
  const { AliasSpecificAgentTankSnapshotProvider } = await import('../packages/core/src/services/syntheticUsageSnapshotProvider.js');
  const routed = await new AliasSpecificAgentTankSnapshotProvider().getReading('alpha');
  // The reader's cached settings can still say bundled after an editor switched the actual source to external.
  const staleSettings = new AliasSpecificAgentTankSnapshotProvider(undefined, 3_600_000, undefined, { refresh: false, loadSettings: async () => ({ enabled: true, mode: 'bundled' }) });
  const externalSample = await staleSettings.getSnapshot('alpha');
  assert.equal(externalSample?.directAgentAlias, 'alpha');
  assert.equal(externalSample?.accountScope, undefined, 'an external sample must never prove a native group login');
  assert.equal(externalSample?.tankIdentity, undefined, 'external telemetry cannot authorize a native group quota');

  const costGate = new AliasSpecificAgentTankSnapshotProvider(undefined, 3_600_000, undefined, { refresh: false });
  const manual = (await readAccountUsageForDisplay(settings, false))!;
  assert.equal(manual.alpha.windows?.[0].used_percent, captured.percent_used);
  assert.equal(routed.snapshot?.sessionPercent, captured.percent_used, 'router sees exactly the historical/display measurement');
  assert.equal((await costGate.getSnapshot('alpha'))?.sessionPercent, captured.percent_used, 'cost gate is cache only');
  assert.equal((await costGate.getReading('beta')).state, 'error');
  assert.equal(hits.length, 4, 'consumer comparisons did not trigger a new probe');
  const original = accountDeltaStatus(a!);
  assert.deepEqual(comparableUsageBefore(original, original), original.usage);
  wrongAccount = false;
  await db('account_usage_snapshots').where({ scope: b!.account.scope }).update({ retry_after: 0 });
  const corrected = await readAccountUsageForAlias('beta');
  assert.equal(corrected?.state, 'fresh'); assert.equal(corrected?.sample?.windows[0].used_percent, 70);
  assert.equal(comparableUsageBefore(original, accountDeltaStatus(corrected!)), undefined, 'never compare sibling accounts');
  const later = accountDeltaStatus({ ...a!, sample: { ...a!.sample!, measuredAt: a!.sample!.measuredAt + 601000 } });
  assert.deepEqual(comparableUsageBefore(original, later), {}, 'never subtract across a reset');
  agents[0].configPath = 'replacement';
  assert.equal((await readAccountUsageForAlias('alpha', { refresh: false }))?.state, 'unknown');
  settings.mode = 'disabled';
  assert.equal(await readAccountUsageForAlias('alpha'), undefined);
});

test('exact Antigravity IDs win; a legacy agy fallback is isolated from a newly configured sibling', async () => {
  const { AliasSpecificAgentTankSnapshotProvider } = await import('../packages/core/src/services/syntheticUsageSnapshotProvider.js');
  const { inspectSubscriptionLimits } = await import('../packages/core/src/services/syntheticSubscriptionReadiness.js');
  settings.mode = 'external';
  const reader = new AliasSpecificAgentTankSnapshotProvider();
  const agent: AgentConfig = { ...agents[0], type: 'antigravity', alias: 'antigravity', id: 'main' };
  const member = (directAgentAlias: string) => ({ id: 'member', directAgentAlias, model: 'gemini', priority: 1, enabled: true,
    usageLimits: { sessionMaxPercent: 80 } });
  agents.push(agent);
  exactAgy = 'missing';
  hits.length = 0;
  assert.equal((await reader.getSnapshot('antigravity'))?.sessionPercent, 3);
  assert.deepEqual(hits, ['POST /refresh/antigravity', 'POST /refresh/agy', 'GET /status/agy']);
  agents.push({ ...agent, id: 'other', alias: 'agy', enabled: false });
  assert.equal((await readAccountUsageForAlias('antigravity', { refresh: false }))?.state, 'unknown');
  hits.length = 0;
  assert.equal((await reader.getSnapshot('antigravity')), null, 'even a disabled sibling owns its id');
  assert.deepEqual(hits, ['POST /refresh/antigravity']);
  agents.at(-1)!.enabled = true;
  exactAgy = 'supported';
  agent.id = 'main-2';
  hits.length = 0;
  assert.deepEqual(await inspectSubscriptionLimits(member('antigravity'), reader), { refusal: 'session usage cap reached', quota: { resetTimestamp: undefined } });
  assert.deepEqual(hits, ['POST /refresh/antigravity', 'GET /status/antigravity']);
  assert.ok('headroom' in await inspectSubscriptionLimits(member('agy'), reader));
  assert.equal((await reader.getSnapshot('agy'))?.sessionPercent, 3);
  assert.equal((await reader.getSnapshot('antigravity'))?.sessionPercent, 95);
  exactAgy = 'wrong';
  agent.id = 'main-3';
  assert.equal(await reader.getSnapshot('antigravity'), null, 'a successful response with a sibling ID cannot authorize a run');
});

test('external Grok usage requires the exact account ID and never falls back to another login', async t => {
  settings.mode = 'external';
  const work: AgentConfig = { ...agents[0], type: 'grok', alias: 'grok-work', id: 'work' };
  const oldAgents = agents.splice(0, agents.length, work, { ...work, alias: 'grok-other', id: 'other' });
  t.after(() => { agents.splice(0, agents.length, ...oldAgents); });
  hits.length = 0;
  const reading = await readAccountUsageForAlias('grok-work');
  assert.equal(reading?.state, 'fresh');
  assert.deepEqual(reading?.sample?.windows.map(w => [w.type, w.used_percent]), [['weekly', 8], ['monthly', 62]]);
  assert.equal((await recordedUsage('grok-work')).account_scope, reading?.account.scope);
  const sibling = await readAccountUsageForAlias('grok-other');
  assert.equal(sibling?.state, 'error');
  assert.equal(sibling?.sample, undefined);
  assert.deepEqual(hits, ['POST /refresh/grok-work', 'GET /status/grok-work', 'POST /refresh/grok-other', 'GET /status/grok-other']);
});

test('missing account window gets coalesced retries before the full TTL without invalidating weekly-only readers', async () => {
  const { AliasSpecificAgentTankSnapshotProvider } = await import('../packages/core/src/services/syntheticUsageSnapshotProvider.js');
  const { inspectSubscriptionLimits } = await import('../packages/core/src/services/syntheticSubscriptionReadiness.js');
  settings.mode = 'external';
  agents.push({ ...agents[0], id: 'partial', alias: 'partial', type: 'codex' });
  hits.length = 0;
  const reader = new AliasSpecificAgentTankSnapshotProvider();
  const session = { id: 'm', directAgentAlias: 'partial', model: 'gpt', priority: 1, enabled: true, usageLimits: { sessionMaxPercent: 80 } };
  const weekly = { ...session, usageLimits: { weeklyMaxPercent: 80 } };
  const wait = { refusal: 'session usage is unavailable', state: 'unknown' };
  assert.deepEqual(await inspectSubscriptionLimits(session, reader), wait);
  assert.ok('headroom' in await inspectSubscriptionLimits(weekly, reader));
  assert.deepEqual(await inspectSubscriptionLimits(session, reader), wait);
  assert.equal(hits.length, 2, 'a partial reading is throttled, not continuously polled');
  const partial = (await readAccountUsageForAlias('partial', { refresh: false }))!;
  const advance = () => db('account_usage_snapshots').where({ scope: partial.account.scope }).update({ touched_at: Date.now() - 16_000 });
  await advance();
  assert.ok('headroom' in await inspectSubscriptionLimits(weekly, reader));
  assert.equal(hits.length, 2, 'weekly readers do not need a refresh');
  assert.deepEqual(await inspectSubscriptionLimits(session, reader), wait);
  assert.equal(hits.length, 4);
  assert.deepEqual(await inspectSubscriptionLimits(session, reader), wait);
  assert.equal(hits.length, 4, 'second partial result has its own cooldown');
  await advance();
  includeSession = true;
  const admitted = await Promise.all([reader, new AliasSpecificAgentTankSnapshotProvider()].map(p => inspectSubscriptionLimits(session, p)));
  assert.ok(admitted.every(result => 'headroom' in result));
  assert.equal(hits.length, 6, 'concurrent readers only start one recovery probe');
  assert.equal((await reader.getSnapshot('partial'))?.sessionPercent, 7);
});

test('external OpenCode usage requires an exact account ID even when two aliases share the provider', async t => {
  settings.mode = 'external';
  const work: AgentConfig = { ...agents[0], type: 'opencode', alias: 'go-work', id: 'work' };
  const oldAgents = agents.splice(0, agents.length, work, { ...work, alias: 'go-other', id: 'other' });
  t.after(() => { agents.splice(0, agents.length, ...oldAgents); });
  hits.length = 0;
  const reading = await readAccountUsageForAlias('go-work');
  assert.equal(reading?.state, 'fresh');
  assert.deepEqual(reading?.sample?.windows.map(w => [w.type, w.used_percent]), [['five_hour', 5], ['weekly', 8], ['monthly', 62]]);
  assert.equal((await recordedUsage('go-work')).account_scope, reading?.account.scope);
  const sibling = await readAccountUsageForAlias('go-other');
  assert.equal(sibling?.state, 'error');
  assert.equal(sibling?.sample, undefined);
  assert.deepEqual(hits, ['POST /refresh/go-work', 'GET /status/go-work', 'POST /refresh/go-other', 'GET /status/go-other']);
});

test('external display retains failed samples without admitting them and never probes unsupported accounts', async t => {
  const unexpected = () => { throw Error('external usage must not start a bundled probe'); };
  await mock.module('../packages/core/src/services/agentTankBundledRunner.js', { namedExports: {
    getBundledStatusForAlias: unexpected, getBundledStatusesForDelta: unexpected, isBundledRefreshDeferred: unexpected,
    readBundledStatusesWithoutWaiting: unexpected, refreshBundledStatuses: unexpected, scheduleBundledRefresh: unexpected,
  } });
  const { getAllStatuses } = await import('../packages/core/src/services/agentTankService.js');
  const { setCredentialRecoveryIssueStore } = await import('../packages/core/src/services/credentialRecoveryIssues.js');
  const { AliasSpecificAgentTankSnapshotProvider } = await import('../packages/core/src/services/syntheticUsageSnapshotProvider.js');
  const { inspectSubscriptionLimits } = await import('../packages/core/src/services/syntheticSubscriptionReadiness.js');
  setCredentialRecoveryIssueStore(null);
  const oldMode = settings.mode;
  settings.mode = 'external';
  const display: AgentConfig = { ...agents[0], type: 'claude', id: 'display', alias: 'display' };
  const oldAgents = agents.splice(0, agents.length, display,
    { ...display, type: 'pi', id: 'other', alias: 'other' },
    { ...display, type: 'vibe', id: 'spare', alias: 'spare' });
  t.after(() => {
    agents.splice(0, agents.length, ...oldAgents);
    settings.mode = oldMode;
    failDisplayRefresh = false;
    setCredentialRecoveryIssueStore(undefined);
  });
  hits.length = 0;
  const first = (await getAllStatuses({ refresh: true }))!;
  assert.deepEqual(Object.keys(first).sort(), ['display', 'standalone']);
  assert.deepEqual(hits, ['POST /refresh/display', 'GET /status/display', 'GET /status']);
  assert.equal(first.display.accountState, 'fresh');
  assert.equal(first.display.windows?.[0].used_percent, 42);
  assert.deepEqual(first.standalone.usage, { session: { percent: 18 } });
  const reader = new AliasSpecificAgentTankSnapshotProvider();
  const member = { id: 'member', directAgentAlias: 'display', model: 'test', priority: 1, enabled: true,
    usageLimits: { sessionMaxPercent: 80 } };
  assert.ok('headroom' in await inspectSubscriptionLimits(member, reader));

  failDisplayRefresh = true;
  hits.length = 0;
  const failed = (await getAllStatuses({ refresh: true }))!.display;
  assert.equal(failed.accountState, 'error');
  assert.equal(failed.lastUpdated, first.display.lastUpdated);
  assert.deepEqual(failed.windows, first.display.windows);
  assert.match(failed.error ?? '', /probe/);
  assert.deepEqual(await inspectSubscriptionLimits(member, reader),
    { refusal: 'fresh alias-specific usage data unavailable (error)', state: 'error' });
  assert.deepEqual(hits, ['POST /refresh/display', 'GET /status'], 'failed probes back off, even during admission');

  display.enabled = false;
  hits.length = 0;
  assert.deepEqual(await readAccountUsageForDisplay(settings, true), undefined);
  assert.equal(await readAccountUsageForAlias('spare'), undefined);
  assert.equal((await configuredUsageHistoryScopes(settings)).size, 0);
  assert.deepEqual((await getAllStatuses())?.standalone.usage, { session: { percent: 18 } });
  assert.deepEqual(hits, ['GET /status'], 'daemon-native reporting still works when no configured account is measurable');
});
