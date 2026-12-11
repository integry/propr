import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import knex from 'knex';
import { up } from '../packages/core/src/db/migrations/20261211020000_account_usage_snapshots.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { comparableUsageBefore } from '../packages/core/src/services/accountUsageDelta.js';

const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
const agents = ['alpha', 'beta'].map(alias => ({ id: alias, alias, type: 'codex', enabled: true, configPath: alias, supportedModels: [], dockerImage: 'agent' } satisfies AgentConfig));
const settings = { mode: 'external' as 'external' | 'bundled' | 'disabled', enabled: true, url: '' };
await mock.module('../packages/core/src/config/configManager.js', { namedExports: { loadAgentTankSettings: async () => ({ ...settings }), loadAgents: async () => agents } });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishUsageUpdate: async () => true }) } });
const clock = () => new Date().toISOString();
let wrongAccount = true;
const hits: string[] = [];
const server = createServer((req, res) => {
  hits.push(req.method + ' ' + req.url);
  res.setHeader('content-type', 'application/json');
  if (req.method === 'POST') { res.end('{}'); return; }
  if (req.url === '/status/alpha') {
    // The raw provider key differs from the canonical account ID. The latter is authoritative.
    res.end(JSON.stringify({ id: 'alpha', provider: 'codex', raw: { name: 'codex' }, last_updated: clock(),
      windows: [{ type: 'five_hour', label: '5h', used_percent: 5, remaining_percent: 95, resets_in_seconds: 600, model: null }] })); return;
  }
  if (req.url === '/status/beta') {
    res.end(JSON.stringify({ name: wrongAccount ? 'alpha' : 'beta', lastUpdated: clock(), usage: { fiveHour: { percentUsed: 70, resetsInSeconds: 100 } } })); return;
  }
  res.statusCode = 404; res.end('{}');
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
settings.url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
after(async () => { await db.destroy(); await new Promise<void>(r => server.close(() => r())); });
const { readAccountUsageForAlias, accountUsageStatus, accountDeltaStatus, configuredUsageHistoryScopes, readAccountUsageForDisplay } =
  await import('../packages/core/src/services/accountUsageSources.js');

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
  let captured: { percent_used: number; account_scope: string } | undefined;
  for (let i = 0; i < 100 && !captured; i++) {
    captured = await db('agent_tank_usage_history').where({ agent: 'alpha' }).first();
    if (!captured) await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(captured?.percent_used, 5);
  assert.equal(captured?.account_scope, a!.account.scope);
  const { AliasSpecificAgentTankSnapshotProvider } = await import('../packages/core/src/services/syntheticUsageSnapshotProvider.js');
  const routed = await new AliasSpecificAgentTankSnapshotProvider().getReading('alpha');
  const costGate = new AliasSpecificAgentTankSnapshotProvider(undefined, 3_600_000, undefined, { refresh: false });
  const manual = (await readAccountUsageForDisplay(settings, false))!;
  assert.equal(manual.alpha.windows?.[0].used_percent, captured?.percent_used);
  assert.equal(routed.snapshot?.sessionPercent, captured?.percent_used, 'router sees exactly the historical/display measurement');
  assert.equal((await costGate.getSnapshot('alpha'))?.sessionPercent, captured?.percent_used, 'cost gate is cache only');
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
