import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import knex from 'knex';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { persistedUsageAgents, up } from './helpers/accountUsageSnapshots.js';

// A valid synthetic fingerprint root is required for bundled account identity.
// Do not depend on host secrets or the parent's environment for this fixture.
const priorFingerprintRoot = process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY;
process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('hex');
after(() => {
  if (priorFingerprintRoot === undefined) delete process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY = priorFingerprintRoot;
});

const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(db);
await (await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'propr-synthetic-probe-'));
after(async () => { await db.destroy(); await rm(fixtureRoot, { recursive: true, force: true }); });
const accounts: AgentConfig[] = ['primary', 'fallback'].map(alias => ({
  id: alias, alias, enabled: true, type: 'codex', configPath: path.join(fixtureRoot, alias), dockerImage: 'agent', supportedModels: ['gpt-5-mini'],
}));
for (const account of accounts) {
  await mkdir(account.configPath);
  await writeFile(path.join(account.configPath, 'auth.json'), JSON.stringify({ fixture: account.alias }));
}
let probe: () => Promise<number>;
let mode: 'bundled' | 'external';
const previousTimeout = process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS;
const previousAliasLimits = process.env.PROPR_AGENT_RUN_ALIAS_LIMITS;
beforeEach(async () => {
  await db('account_usage_snapshots').del();
  probe = async () => 10;
  mode = 'bundled';
  process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '8000';
  // Use real admission helpers without computing per-alias occupancy or connecting to Redis.
  delete process.env.PROPR_AGENT_RUN_ALIAS_LIMITS;
});
afterEach(() => {
  if (previousTimeout === undefined) delete process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS;
  else process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = previousTimeout;
  if (previousAliasLimits === undefined) delete process.env.PROPR_AGENT_RUN_ALIAS_LIMITS;
  else process.env.PROPR_AGENT_RUN_ALIAS_LIMITS = previousAliasLimits;
});
await mock.module('../packages/core/src/services/agents/agentRunTrigger.js', { namedExports: {
  loadConfiguredDefaultAgentAlias: async () => null,
} });
const loadTestAgents = await persistedUsageAgents(db, () => accounts);
const loadTestSyntheticAgents = async () => [];
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
  loadAgents: loadTestAgents, loadSyntheticAgents: loadTestSyntheticAgents, getConfig: async () => undefined,
  loadAgentTankSettings: async () => ({ mode, enabled: true, url: 'https://tank.invalid' }),
} });
// The cost gate reads agent configuration through its specific modules, not the config facade.
await mock.module('../packages/core/src/config/configManagerAgents.js', { namedExports: { loadAgents: loadTestAgents } });
await mock.module('../packages/core/src/config/configManagerSyntheticAgents.js', { namedExports: { loadSyntheticAgents: loadTestSyntheticAgents } });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
const updates = new EventEmitter();
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: {
  getEventPublisher: () => ({ publishUsageUpdate: async () => updates.emit('published') }),
} });

// The caller may return before the history write. Drain it before changing or closing SQLite.
async function withPublication<T>(read: () => Promise<T>): Promise<T> {
  const [, result] = await Promise.all([once(updates, 'published'), read()]);
  return result;
}
await mock.module('../packages/core/src/services/agentTankBundledRunner.js', { namedExports: {
  probeBundledUsageAccount: async ({ alias }: AgentConfig) => ({
    name: alias, usage: { fiveHour: { percentUsed: await probe() } }, lastUpdated: new Date().toISOString(),
  }),
} });
await mock.module('../packages/core/src/utils/tokenCalculation.js', { namedExports: { estimateTokens: () => 1 } });
const { SyntheticRoutingService } =
  await import('../packages/core/src/services/syntheticRoutingService.js');
const { eligiblePanelCandidates } = await import('../packages/core/src/services/syntheticReviewerPool.js');

function selectPanel() {
  return eligiblePanelCandidates([{
    agentAlias: 'fallback', model: 'gpt-5-mini', label: 'fallback:gpt-5-mini', providerFamily: 'openai', usageLimits: { sessionMaxPercent: 80 },
  }]);
}

function route(aliases: string[], failPrimary?: () => Promise<void>) {
  const members = aliases.map(alias => ({
    id: alias, directAgentAlias: alias, enabled: true, model: 'gpt-5-mini', priority: alias === 'primary' ? 100 : 1,
    usageLimits: alias === 'fallback' ? { sessionMaxPercent: 80 } : undefined,
  }));
  return new SyntheticRoutingService({
    loadSyntheticConfigs: async () => [{ id: 'pool', alias: 'pool', enabled: true, defaultModel: 'smart',
      models: [{ id: 'smart', enabled: true, strategy: 'usage_based', members }] }],
    getDirectAgent: alias => ({
      config: accounts.find(account => account.alias === alias)!,
      goalCapable: false, healthCheck: async () => true,
      executeTask: async () => { throw new Error('unexpected task launch'); },
      async analyze() {
        if (alias === 'primary') { await failPrimary?.(); throw new Error('retryable provider failure'); }
        return { success: true, response: alias, executionTimeMs: 1, modelUsed: 'gpt-5-mini' };
      },
    }),
  }).begin({ requestedAgentAlias: 'pool' });
}

test('a failed refresh preserves a recent cost brake but cannot authorize capped routing', async () => {
  const { evaluateProviderCapacity } = await import('../packages/core/src/services/agents/agentRunCostGate.js');
  const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
  const capacity = () => evaluateProviderCapacity('fallback', 90);
  let probes = 0;
  probe = async () => { probes++; return 95; };
  await withPublication(() => readAccountUsageForAlias('fallback'));
  await db('account_usage_snapshots').update({ measured_at: Date.now() - 2 * 60_000 });
  probe = async () => { probes++; throw new Error('probe failed'); };
  const failed = await withPublication(() => readAccountUsageForAlias('fallback', { force: true, afterCall: true }));
  assert.equal(failed?.sample, undefined);
  assert.deepEqual(await capacity(), { status: 'near_limit', provider: 'codex', sessionPercent: 95, telemetryState: 'error' });
  await assert.rejects(route(['fallback']).select(), /fresh alias-specific usage data unavailable .*error/);
  await db('account_usage_snapshots').update({ measured_at: Date.now() - 61 * 60_000 });
  assert.deepEqual(await capacity(), { status: 'unknown', provider: 'codex', telemetryState: 'error' });
  assert.equal(probes, 2, 'cache-only checks and failed-probe backoff must not start a new probe');
});

test('execution waits for a global probe slot and concurrent selectors share the winning probe', { timeout: 5000 }, async () => {
  const now = Date.now();
  await db('account_usage_snapshots').insert(['a', 'b'].map(scope => ({
    scope, touched_at: now, lease_owner: scope, lease_until: now + 30_000,
  })));
  let starts = 0;
  probe = async () => { starts++; return 20; };
  const release = delay(250).then(() => db('account_usage_snapshots').where({ scope: 'a' }).update({ lease_owner: null, lease_until: 0 }));
  try {
    const selections = await withPublication(() => Promise.all([route(['fallback']).select(), route(['fallback']).select()]));
    assert.deepEqual(selections.map(selection => selection.physicalAgentAlias), ['fallback', 'fallback']);
    assert.equal(starts, 1);
  } finally { await release; }
});

test('mid-call failover waits beyond the queue preflight deadline for the same slow account probe', { timeout: 12_000 }, async () => {
  const fallback = () => route(['fallback']);
  // Start with a usable fallback, then let its measurement expire during the primary call.
  await withPublication(() => fallback().assertSubscriptionUsageAvailable());
  let starts = 0;
  let queued!: Promise<void>;
  const session = route(['primary', 'fallback'], async () => {
    await db('account_usage_snapshots').update({ measured_at: Date.now() - 6 * 60_000 });
    probe = async () => { starts++; await delay(3_000); return 12; };
    queued = assert.rejects(fallback().assertSubscriptionUsageAvailable(), { name: 'SubscriptionUsageWaitError' });
  });
  const result = await withPublication(() => session.analyze('hello'));
  await queued;
  assert.equal(result.response, 'fallback');
  assert.equal(starts, 1, 'preflight and execution share a single refresh');
});

test('a cold review panel shares the execution probe beyond the brief preflight wait', { timeout: 12_000 }, async () => {
  let starts = 0;
  probe = async () => { starts++; await delay(3_000); return 12; };
  const [panel, selection] = await withPublication(() => Promise.all([selectPanel(), route(['fallback']).select()]));
  assert.equal(selection.physicalAgentAlias, 'fallback');
  assert.deepEqual(panel.map(member => member.agentAlias), ['fallback']);
  assert.deepEqual(await selectPanel(), panel, 'cold and cached admissions agree');
  assert.equal(starts, 1);
});

test('a panel refuses a genuinely timed-out probe until its late measurement is available', { timeout: 5000 }, async () => {
  let starts = 0;
  probe = async () => { starts++; await delay(1_000); return 12; };
  process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '150';
  await withPublication(() => assert.rejects(selectPanel(), /No eligible reviewers/));
  assert.deepEqual((await selectPanel()).map(member => member.agentAlias), ['fallback']);
  assert.equal(starts, 1);
});

test('a configured probe timeout fails closed, without cancelling the late capped measurement', { timeout: 5000 }, async () => {
  let starts = 0;
  probe = async () => { starts++; await delay(1_000); return 95; };
  process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '150';
  await assert.rejects(route(['fallback']).select(), /fresh alias-specific usage data unavailable .*unknown/);
  process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '8000';
  // Use real admission helpers without computing per-alias occupancy or connecting to Redis.
  delete process.env.PROPR_AGENT_RUN_ALIAS_LIMITS;
  await withPublication(() => assert.rejects(route(['fallback']).select(), /session usage cap reached/));
  assert.equal(starts, 1, 'a timed-out caller leaves the active lease alone');
});

test('cold selection uses the external HTTP deadline, not the bundled timeout or preflight wait', async t => {
  mode = 'external';
  process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '50';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push((init?.method ?? 'GET') + ' ' + url);
    if (init?.method === 'POST') return Response.json({});
    await delay(3_000);
    return Response.json({ name: 'fallback', lastUpdated: new Date().toISOString(), usage: { fiveHour: { percentUsed: 20 } } });
  });
  const selection = await withPublication(() => route(['fallback']).select());
  assert.equal(selection.physicalAgentAlias, 'fallback');
  assert.deepEqual(calls, ['POST https://tank.invalid/refresh/fallback', 'GET https://tank.invalid/status/fallback']);
});
