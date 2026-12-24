import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import knex from 'knex';
import { persistedUsageAgents, up } from './helpers/accountUsageSnapshots.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

const originalCredentialRoot = process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY;
const fixtureCredentialRoot = 'synthetic-bundled-usage-proof-instance-root';
process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY = fixtureCredentialRoot;
const root = await mkdtemp(path.join(tmpdir(), 'propr-usage-switch-'));
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(db);
await db.schema.createTable('system_configs', t => {
  t.string('key').primary(); t.text('value'); t.timestamp('created_at'); t.timestamp('updated_at');
});
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
const agents: AgentConfig[] = ['claude', 'codex'].map(type => ({ id: type, alias: type, type: type as 'claude' | 'codex',
  enabled: true, configPath: path.join(root, type), supportedModels: [], dockerImage: 'fixture' }));
for (const agent of agents) await mkdir(agent.configPath);
const claude = (login: string, access = login) => writeFile(path.join(agents[0].configPath, '.credentials.json'),
  JSON.stringify({ claudeAiOauth: { refreshToken: login, accessToken: access } }));
const codex = (login: string) => writeFile(path.join(agents[1].configPath, 'auth.json'), JSON.stringify({ fixture: login }));
await claude('fixture-A'); await codex('fixture-codex-A');

const loadUsageAgents = await persistedUsageAgents(db, () => agents);
const events: unknown[] = [];
await mock.module('../packages/core/src/config/configManager.js', { namedExports: { loadAgentTankSettings: async () => ({ ...settings }), loadAgents: loadUsageAgents } });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishUsageUpdate: async (event?: unknown) => { events.push(event); return true; } }) } });
const waiters = new Map<string, () => Promise<number>>();
let probeCount = 0;
const mismatchedAccounts = new Set<string>();
const emptyProbeAccounts = new Set<string>();
const probe = async (agent: AgentConfig) => {
  probeCount++;
  if (mismatchedAccounts.has(agent.alias)) return { name: agent.alias, identityUnverified: true, usage: {} };
  if (emptyProbeAccounts.has(agent.alias)) return;
  const percent = await (waiters.get(agent.alias)?.() ?? Promise.resolve(agent.alias === 'claude' ? 65 : 42));
  return { name: agent.alias, lastUpdated: new Date().toISOString(), windows: [{ type: 'weekly', label: 'Weekly', used_percent: percent, model: null }], usage: {} };
};
await mock.module('../packages/core/src/services/agentTankBundledRunner.js', { namedExports: { probeBundledUsageAccount: probe } });
await mock.module('../packages/core/src/services/agentTankService.js', { namedExports: { getAllStatuses: async () => ({}) } });
const { readAccountUsageForAlias, readAccountUsageForDisplay, verifiedBundledUsageIdentity } = await import('../packages/core/src/services/accountUsageSources.js');
const { noteUsageCredentialChange } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');

async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('condition did not settle');
}

test('a same-directory Claude login hides its previous quota, ignores an old probe, and keeps independent Codex data', async () => {
  const previous = await readAccountUsageForAlias('claude');
  assert.equal(previous?.sample?.windows[0].used_percent, 65);
  const { createProviderAccountFingerprint } = await import('../packages/core/src/services/providerAccountFingerprint.js');
  const { usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
  const identity = await usageCredentialIdentity(agents[0], agents[0].configPath);
  assert.ok(previous);
  assert.equal(verifiedBundledUsageIdentity(previous), createProviderAccountFingerprint({ PROPR_CREDENTIAL_ENCRYPTION_KEY: fixtureCredentialRoot })!('tank-proof', identity.scope), 'native routing proof describes the same fixture login as the bundled probe');
  assert.equal((await readAccountUsageForAlias('codex'))?.sample?.windows[0].used_percent, 42);

  // An ordinary access-token rotation does not change the already pinned account.
  await claude('fixture-A', 'renewed-access');
  assert.equal((await readAccountUsageForAlias('claude', { refresh: false }))?.account.scope, previous?.account.scope);
  let finishOld!: (n: number) => void; let finishNew!: (n: number) => void;
  waiters.set('claude', () => new Promise(resolve => { finishOld = resolve; }));
  const old = readAccountUsageForAlias('claude', { force: true, waitMs: 2000 });
  await eventually(() => !!finishOld);
  await claude('fixture-B');
  await noteUsageCredentialChange(agents[0]);
  waiters.set('claude', () => new Promise(resolve => { finishNew = resolve; }));
  const pending = await readAccountUsageForDisplay(settings, false);
  assert.equal(pending?.claude.accountState, 'unknown');
  assert.equal(pending?.claude.lastUpdated, undefined);
  assert.deepEqual(pending?.claude.windows, []);
  assert.equal(pending?.codex.windows?.[0].used_percent, 42);
  assert.ok(events.some(event => (event as { accountChanged?: boolean } | undefined)?.accountChanged));
  finishOld(99);
  assert.equal((await old)?.sample, undefined);
  await eventually(() => !!finishNew);
  finishNew(11);
  await eventually(async () => (await readAccountUsageForAlias('claude', { refresh: false }))?.sample?.windows[0].used_percent === 11);
  await eventually(async () => (await db('agent_tank_usage_history').where({ agent: 'claude', percent_used: 11 })).length > 0);
  assert.equal((await db('agent_tank_usage_history').where({ agent: 'claude', percent_used: 99 })).length, 0);
  assert.notEqual((await readAccountUsageForAlias('claude', { refresh: false }))?.account.scope, previous?.account.scope);
  waiters.delete('claude');
});

test('a Codex CLI changes a visible login without the ProPR UI; the old number and measurement time are gone', async () => {
  const first = await readAccountUsageForAlias('codex', { refresh: false });
  await codex('fixture-codex-B');
  const held = await readAccountUsageForAlias('codex', { refresh: false });
  assert.equal(held?.state, 'unknown');
  assert.equal(held?.sample, undefined);
  assert.notEqual(held?.account.scope, first?.account.scope);
  const started = probeCount;
  waiters.set('codex', () => Promise.resolve(7));
  const read = await readAccountUsageForAlias('codex');
  assert.equal(read?.sample?.windows[0].used_percent, 7);
  assert.equal(probeCount, started + 1);
  waiters.delete('codex');
});

test('a bundled manual refresh advances the same visible Claude and Codex accounts', async () => {
  const prior = await readAccountUsageForDisplay(settings, false);
  assert.equal(prior?.claude.windows?.[0].used_percent, 11);
  assert.equal(prior?.codex.windows?.[0].used_percent, 7);
  const started = probeCount;
  waiters.set('claude', () => Promise.resolve(21));
  waiters.set('codex', () => Promise.resolve(17));
  const result = await readAccountUsageForDisplay(settings, true);
  assert.equal(result?.claude.windows?.[0].used_percent, 21);
  assert.equal(result?.codex.windows?.[0].used_percent, 17);
  assert.equal(result?.claude.operatorRefreshVerified, true);
  assert.equal(result?.codex.operatorRefreshVerified, true);
  assert.equal(JSON.stringify(result).includes('operatorRefreshVerified'), false);
  assert.equal((await readAccountUsageForDisplay(settings, false))?.claude.operatorRefreshVerified, undefined);
  assert.equal(probeCount, started + 2);
  assert.equal((await readAccountUsageForDisplay(settings, false))?.claude.windows?.[0].used_percent, 21);
  waiters.clear();
});

test('Codex display normalization only removes JSON whitespace between tokens', async () => {
  const { compactCodexUsageInput } = await import('../packages/core/src/services/codexUsageFormatting.js');
  const compact = String.raw`{"value":"kept \" spaces \\ ","n":1.00,"n":1,"unicode":"\u0020"}`;
  const pretty = compact.replace(',"n"', ',\r\n\t"n"') + ' ';
  assert.equal(compactCodexUsageInput(Buffer.from(pretty))?.toString(), compact);
  assert.equal(compactCodexUsageInput(Buffer.from(compact)), undefined);
  for (const malformed of ['{"value":t rue}', '{"value":1 2}', 'null ', '["not a login"]']) {
    assert.equal(compactCodexUsageInput(Buffer.from(malformed)), undefined);
  }
  assert.equal(compactCodexUsageInput(Buffer.from([123, 32, 34, 255, 34, 58, 49, 125])), undefined);
});

test('Codex formatting preserves the gauge and chart but each probe stays bound to its exact input', async () => {
  const agent: AgentConfig = { ...agents[1], id: 'formatted', alias: 'formatted', configPath: path.join(root, 'formatted') };
  await mkdir(agent.configPath);
  agents.push(agent);
  const credentials = { tokens: { account_id: 'same-id', access_token: 'fixture with spaces', refresh_token: 'fixture' } };
  const file = path.join(agent.configPath, 'auth.json');
  const { usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
  const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');
  const historical = () => readAgentTankUsageHistory({ since: Date.now() - 3_600_000, until: Date.now() + 1000, agents: [agent.alias] });
  try {
    await writeFile(file, JSON.stringify(credentials));
    const original = await usageCredentialIdentity(agent, agent.configPath);
    assert.equal((await readAccountUsageForAlias(agent.alias, { force: true }))?.sample?.windows[0].used_percent, 42);
    await eventually(async () => (await historical()).agents.length === 1);
    await writeFile(file, JSON.stringify(credentials, null, 2) + '\n');
    const reformatted = await usageCredentialIdentity(agent, agent.configPath);
    assert.equal(reformatted.scope, original.scope);
    assert.notEqual(reformatted.probe, original.probe);
    if (original.proof) assert.notEqual(reformatted.proof?.digest, original.proof.digest);
    assert.equal((await readAccountUsageForDisplay(settings, false, true))?.[agent.alias].windows?.[0].used_percent, 42);
    assert.equal((await historical()).agents.length, 1);
    credentials.tokens.access_token = 'fixturewithspaces';
    await writeFile(file, JSON.stringify(credentials, null, 2));
    assert.deepEqual((await readAccountUsageForDisplay(settings, false, true))?.[agent.alias].windows, []);
    assert.equal((await historical()).agents.length, 0);
  } finally { agents.pop(); }
});

test('if the login revision cannot be saved, invalidate the UI and never return the prior account', async () => {
  const captured = (await readAccountUsageForAlias('codex', { refresh: false }))?.sample?.measuredAt;
  assert.ok(captured);
  await db.raw("CREATE TRIGGER refuse_usage_switch BEFORE INSERT ON system_configs BEGIN SELECT RAISE(FAIL, 'fixture read-only revision'); END");
  const announcements = events.length;
  await assert.rejects(() => noteUsageCredentialChange(agents[1]), /fixture read-only revision/);
  assert.equal(events.slice(announcements).some(event => (event as { accountChanged?: boolean } | undefined)?.accountChanged), true);
  const withheld = await readAccountUsageForDisplay(settings, false);
  assert.equal(withheld?.codex.accountState, 'unknown');
  assert.equal(withheld?.codex.lastUpdated, undefined);
  assert.deepEqual(withheld?.codex.windows, []);
  assert.equal(withheld?.claude.windows?.[0].used_percent, 21);
});

test('a split Docker bind cannot be identified by a same-named local file or a stable Codex task key', async () => {
  const hostDir = path.join(root, 'host-only-codex');
  await mkdir(hostDir);
  await writeFile(path.join(hostDir, 'auth.json'), '{"fixture":"unrelated local login"}');
  const split = { ...agents[1], alias: 'unreadable', id: 'opaque-codex', configPath: '~/.codex',
    envVars: { CODEX_API_KEY: 'synthetic-task-key' } };
  const names = ['HOST_CODEX_DIR', 'CODEX_CONFIG_PATH', 'PROPR_CONTAINERIZED', 'DOCKER_HOST'] as const;
  const prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
  delete process.env.CODEX_CONFIG_PATH;
  process.env.HOST_CODEX_DIR = hostDir;
  process.env.PROPR_CONTAINERIZED = '1';
  process.env.DOCKER_HOST = 'unix:///nonexistent-propr-fixture.sock';
  agents.push(split);
  const started = probeCount;
  try {
    const result = await readAccountUsageForAlias('unreadable', { force: true });
    assert.equal(result?.state, 'unknown');
    assert.equal(result?.sample, undefined);
    const status = (await readAccountUsageForDisplay(settings, true, true))?.unreadable;
    assert.equal(status?.identityUnverified, true);
    assert.equal(status?.error, 'ProPR can’t verify the active account from this credential store.');
    assert.equal(status?.lastUpdated, undefined);
    assert.equal(probeCount, started);
  } finally {
    agents.pop();
    for (const name of names) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
  }
});

test('Claude, Codex and Grok task keys do not stand in for the subscription login used by the probe', async () => {
  const types = [['claude', 'ANTHROPIC_API_KEY'], ['codex', 'CODEX_API_KEY'], ['grok', 'XAI_API_KEY']] as const;
  for (const [type, key] of types) {
    const location = path.join(root, type + '-no-probe-login');
    await mkdir(location);
    if (type === 'claude') await writeFile(path.join(location, 'settings.json'), JSON.stringify({ env: { [key]: 'fixture-task-key' } }));
    const config: AgentConfig = { id: 'subscription-' + type, alias: 'subscription-' + type, type, configPath: location,
      enabled: true, supportedModels: [], envVars: { [key]: 'fixture-task-key' }, dockerImage: 'fixture' };
    const started = probeCount;
    agents.push(config);
    try {
      const reading = await readAccountUsageForAlias(config.alias, { force: true });
      assert.equal(reading?.identityUnverified, true, type);
      assert.equal(reading?.sample, undefined);
      assert.equal(probeCount, started);
    } finally { agents.pop(); }
  }
});

test('only OpenCode auth.json and the Antigravity OAuth token can establish those quota scopes', async () => {
  const { usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
  const oc = path.join(root, 'open-code'), agy = path.join(root, 'agy');
  for (const dir of [oc, path.join(agy, 'antigravity-cli', 'cache')]) await mkdir(dir, { recursive: true });
  const a = { ...agents[1], type: 'opencode', alias: 'open-code' } as AgentConfig;
  const b = { ...agents[1], type: 'antigravity', alias: 'agy' } as AgentConfig;
  await writeFile(path.join(oc, 'account.json'), '{}');
  await writeFile(path.join(agy, 'antigravity-cli', 'cache', 'onboarding.json'), '{}');
  await assert.rejects(usageCredentialIdentity(a, oc), /not visible/);
  await assert.rejects(usageCredentialIdentity(b, agy), /not visible/);
  await writeFile(path.join(oc, 'auth.json'), '{}');
  await writeFile(path.join(agy, 'antigravity-cli', 'antigravity-oauth-token'), 'synthetic-usage-login');
  assert.ok((await usageCredentialIdentity(a, oc)).scope);
  assert.ok((await usageCredentialIdentity(b, agy)).scope);
});

test('Claude Docker probe scope follows configured token then pasted token then file, and remote uses only the file', async () => {
  const { usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
  const { setBundledTransportDependencies } = await import('../packages/core/src/services/agentTankBundledTransport.js');
  const store = path.join(root, 'claude-selection');
  await mkdir(store);
  const oldContainerized = process.env.PROPR_CONTAINERIZED;
  process.env.PROPR_CONTAINERIZED = '0';
  const base = { ...agents[0], alias: 'claude-selection', id: 'selection', configPath: store };
  const writeSettings = (value: string) => writeFile(path.join(store, 'settings.json'),
    JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: value, ANTHROPIC_API_KEY: 'unrelated-fixture-api-key' } }));
  const withToken = (token: string) => ({ ...base, envVars: { CLAUDE_CODE_OAUTH_TOKEN: token } });
  try {
    setBundledTransportDependencies({ dockerAvailable: () => true });
    const first = await usageCredentialIdentity(withToken('fixture-configured-a'), store);
    assert.equal(first.proof?.kind, 'configured', 'explicit OAuth token-only works on Docker');
    await writeSettings('fixture-pasted-a');
    const pastedA = await usageCredentialIdentity(base, store);
    assert.equal(pastedA.proof?.kind, 'pasted', 'pasted OAuth-only works on Docker');
    assert.equal((await usageCredentialIdentity(withToken('fixture-configured-a'), store)).scope, first.scope);
    await writeSettings('fixture-pasted-b');
    const pastedB = await usageCredentialIdentity(base, store);
    assert.notEqual(pastedB.scope, pastedA.scope);
    assert.notEqual((await usageCredentialIdentity(withToken('fixture-configured-b'), store)).scope, first.scope);
    await writeFile(path.join(store, '.credentials.json'), '{"claudeAiOauth":{"refreshToken":"fixture-file-a"}}');
    assert.equal((await usageCredentialIdentity(base, store)).scope, pastedB.scope, 'pasted token outranks the mounted file');
    setBundledTransportDependencies({ dockerAvailable: () => false });
    const remote = await usageCredentialIdentity(withToken('fixture-configured-b'), store);
    assert.equal(remote.proof, undefined);
    await writeSettings('fixture-pasted-c');
    assert.equal((await usageCredentialIdentity(withToken('fixture-configured-c'), store)).scope, remote.scope);
    assert.notEqual(remote.scope, pastedB.scope);
  } finally {
    setBundledTransportDependencies();
    if (oldContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
    else process.env.PROPR_CONTAINERIZED = oldContainerized;
  }
});

test('a Docker identity mismatch clears the old sample and its history without a login-file change visible to the API', async () => {
  const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');
  const store = path.join(root, 'mismatched-bind');
  const primary = { ...agents[1], type: 'grok', alias: 'mismatched-bind', id: 'mismatched-bind', configPath: store } as AgentConfig;
  await mkdir(store);
  await writeFile(path.join(store, 'auth.json'), 'fixture-unchanged-API-visible-auth');
  agents.push(primary);
  try {
    assert.equal((await readAccountUsageForAlias(primary.alias, { force: true }))?.state, 'fresh');
    const query = { since: 0, until: Date.now() + 60_000, agents: [primary.alias] };
    await eventually(async () => (await readAgentTankUsageHistory(query)).agents.length > 0);
    const old = await readAgentTankUsageHistory(query);
    assert.ok(old.scopeRevision);

    mismatchedAccounts.add(primary.alias);
    const rejected = await readAccountUsageForAlias(primary.alias, { force: true });
    assert.equal(rejected?.identityUnverified, true);
    assert.equal(rejected?.sample, undefined);
    const row = (await readAccountUsageForDisplay(settings, false, true))?.[primary.alias];
    assert.equal(row?.identityUnverified, true);
    assert.equal(row?.lastUpdated, undefined);
    const current = await readAgentTankUsageHistory(query);
    assert.deepEqual(current.agents, []);
    assert.ok(current.scopeRevision);
    assert.notEqual(current.scopeRevision, old.scopeRevision);

    // A different alias triggers normal snapshot GC after this account's
    // regular snapshot TTL, but before its earlier history expires.
    const sibling = { ...primary, alias: 'another-measured-account', id: 'another-measured-account' };
    agents.push(sibling);
    try {
      await db('account_usage_snapshots').where({ scope: rejected?.account.scope })
        .update({ touched_at: Date.now() - 2 * 24 * 60 * 60_000 });
      assert.equal((await readAccountUsageForAlias(sibling.alias, { force: true }))?.state, 'fresh');
      const marker = await db('account_usage_snapshots').where({ scope: rejected?.account.scope }).first();
      assert.equal(marker?.failure_kind, 'identity_unverified');
      assert.deepEqual((await readAgentTankUsageHistory(query)).agents, []);
    } finally { agents.pop(); }


    // Advance the specific fixture account past the persisted throttle. An
    // empty probe still says nothing about who holds the mounted login.
    await db('account_usage_snapshots').where({ scope: rejected?.account.scope }).update({ retry_after: 0 });
    mismatchedAccounts.delete(primary.alias);
    emptyProbeAccounts.add(primary.alias);
    assert.equal((await readAccountUsageForAlias(primary.alias, { force: true }))?.identityUnverified, true);
    assert.deepEqual((await readAgentTankUsageHistory(query)).agents, []);
    assert.equal((await readAgentTankUsageHistory(query)).scopeRevision, current.scopeRevision);

    await db('account_usage_snapshots').where({ scope: rejected?.account.scope }).update({ retry_after: 0 });
    emptyProbeAccounts.delete(primary.alias);
    assert.equal((await readAccountUsageForAlias(primary.alias, { force: true }))?.state, 'fresh');
    assert.equal((await readAgentTankUsageHistory(query)).scopeRevision, old.scopeRevision);
  } finally {
    agents.pop();
    mismatchedAccounts.delete(primary.alias);
    emptyProbeAccounts.delete(primary.alias);
  }
});

after(async () => {
  if (originalCredentialRoot === undefined) delete process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY = originalCredentialRoot;
  await db.destroy(); await rm(root, { force: true, recursive: true });
});
