import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig } from '@propr/core';
import { DOT_MODEL_ID } from '@propr/shared';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';
const configFixtureDir = mkdtempSync(join(tmpdir(), 'propr-dot-settings-'));
process.env.DATA_DIR = configFixtureDir;
delete process.env.DB_FILENAME;

const dot = { id: 'dot-fixture', type: 'dot', alias: 'dot', enabled: false,
  configPath: '', dockerImage: '', supportedModels: [DOT_MODEL_ID], defaultModel: DOT_MODEL_ID };

after(async () => {
  const { db } = await import('@propr/core');
  await db.destroy();
  rmSync(configFixtureDir, { recursive: true, force: true });
});

test('accepts a disabled Dot agent without touching the CLI or image preparer', async () => {
  const { prepareAgentsUpdate } = await import('../routes/configRoutesAgentsPreparation.js');
  const deps = {
    resolveVersion: mock.fn(async () => 'not applicable'),
    computeContentHash: mock.fn(() => 'not applicable'),
    generateAgentBundleImageTag: mock.fn(() => 'not applicable'),
  };
  assert.deepEqual(await prepareAgentsUpdate([dot], deps), { processedAgents: [{ ...dot, cliVersion: undefined, modelReasoningLevels: undefined }] });
  for (const fn of Object.values(deps)) assert.equal(fn.mock.callCount(), 0);
});

test('rejects a runner, local credentials, CLI, or Codex model on Dot', async () => {
  const { prepareAgentsUpdate } = await import('../routes/configRoutesAgentsPreparation.js');
  for (const override of [{ runtime: 'docker' }, { configPath: '~/.codex' }, { configPath: 123 }, { cliVersionType: 'default' },
    { envVars: { TEST_ONLY: 'fixture' } }, { supportedModels: ['gpt-6.3-astra'] }]) {
    const result = await prepareAgentsUpdate([{ ...dot, ...override }]);
    assert.equal(result.status, 400, JSON.stringify(override));
  }
});

test('Dot subagent fields are normalized, optional, bounded and only valid on Dot agents', async () => {
  const { prepareAgentsUpdate } = await import('../routes/configRoutesAgentsPreparation.js');
  const prepared = await prepareAgentsUpdate([{ ...dot, dotSubagentDefaults: { model: ' fixture-model-v2 ', reasoningEffort: 'xhigh' } }]);
  assert.deepEqual(prepared.processedAgents?.[0].dotSubagentDefaults, { model: 'fixture-model-v2', reasoningEffort: 'xhigh' });
  assert.equal(prepared.processedAgents?.[0].defaultModel, DOT_MODEL_ID);
  const cleared = await prepareAgentsUpdate([{ ...dot, dotSubagentDefaults: { model: '   ' } }]);
  assert.ok(cleared.processedAgents && !('dotSubagentDefaults' in cleared.processedAgents[0]));
  const credential = 'sk-fixture-not-a-real-secret';
  for (const value of [null, [], { command: 'pretend' }, { model: 'Wrong-Case' }, { model: 'a'.repeat(65) },
    { model: 'https://example.invalid' }, { model: credential }, { reasoningEffort: 'ultra' }]) {
    const rejected = await prepareAgentsUpdate([{ ...dot, dotSubagentDefaults: value as never }]);
    assert.equal(rejected.status, 400);
    assert.ok(!rejected.error?.includes(credential));
  }
  const rejected = await prepareAgentsUpdate([{ ...dot, type: 'codex', configPath: '~/.codex', dotSubagentDefaults: { model: 'fixture' } }]);
  assert.equal(rejected.status, 400);
  assert.match(rejected.error ?? '', /Only Dot agents/);
});


test('agent settings save and reload keeps the stock Dot projected and leaves real defaults alone', async (t) => {
  const { applyAgentsUpdate } = await import('../routes/configRoutesAgents.js');
  const configStore = await import('@propr/core');
  const { db, saveConfig, getConfig, loadAgents, STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY: stockKey } = configStore;
  const previousWorkers = process.env.PROPR_DOT_WORKERS;
  t.after(() => {
    if (previousWorkers === undefined) delete process.env.PROPR_DOT_WORKERS;
    else process.env.PROPR_DOT_WORKERS = previousWorkers;
  });
  process.env.PROPR_DOT_WORKERS = JSON.stringify([{ id: 'dot-fixture', tokenSha256: 'a'.repeat(64), repositories: ['fixture/repo'] }]);
  await db.schema.createTable('system_configs', table => {
    table.string('key').primary(); table.text('value'); table.timestamps();
  });
  await saveConfig('repos_to_monitor', [{ name: 'fixture/repo', enabled: true }]);
  const readAgents = () => loadAgents({ fresh: true });
  let registryRead: AgentConfig[] = [];
  let appliedDefault: string | null = null;
  let failRefresh = false;
  const update = (agents: AgentConfig[], preprocessed = false) => applyAgentsUpdate({
    agents, ...(preprocessed && { processedAgents: agents }), configStore, database: db,
    publishConfigUpdate: async () => undefined, logActivityHelper: async () => undefined,
    registry: {
      refresh: async () => {
        if (failRefresh) {
          failRefresh = false;
          throw new Error('test-only registry failure');
        }
        registryRead = await readAgents();
      },
      setDefaultAgentAlias: alias => { appliedDefault = alias; },
    },
  });
  const [stock] = await readAgents();
  const defaults = { model: 'fixture-v1', reasoningEffort: 'high' as const };
  assert.ok(stock?.type === 'dot');
  assert.equal((await update([{ ...stock, dotSubagentDefaults: defaults }])).status, 200);
  assert.deepEqual(await getConfig('agents', [], { fresh: true }), []);
  assert.deepEqual(await getConfig(stockKey, null, { fresh: true }), defaults);
  assert.deepEqual(registryRead[0].dotSubagentDefaults, defaults);
  assert.deepEqual((await readAgents())[0].dotSubagentDefaults, defaults);
  assert.equal(appliedDefault, null);

  // Registry refresh failure must restore both the persisted preference and provenance.
  failRefresh = true;
  assert.equal((await update([{ ...stock, dotSubagentDefaults: { reasoningEffort: 'max' } }])).status, 500);
  assert.deepEqual((await readAgents())[0].dotSubagentDefaults, defaults);
  assert.deepEqual(await getConfig('agents', [], { fresh: true }), []);

  assert.equal((await update([stock])).status, 200);
  assert.deepEqual((await readAgents())[0].dotSubagentDefaults, defaults);
  assert.deepEqual(await getConfig('agents', [], { fresh: true }), []);
  assert.equal((await update([{ ...stock, dotSubagentDefaults: {} }])).status, 200);
  assert.ok(!('dotSubagentDefaults' in (await readAgents())[0]));
  assert.equal(await getConfig(stockKey, null, { fresh: true }), null);

  await saveConfig('settings', { default_agent_alias: 'default' });
  assert.equal((await update([{ ...stock, dotSubagentDefaults: defaults }])).status, 200);
  assert.deepEqual(await getConfig('agents', [], { fresh: true }), []);
  assert.deepEqual(await getConfig('settings', {}, { fresh: true }), { default_agent_alias: 'default' });
  assert.equal(appliedDefault, 'default');

  const explicit: AgentConfig = { id: 'direct-fixture', type: 'codex', alias: 'my-default', enabled: true,
    dockerImage: 'fixture', configPath: 'fixture', supportedModels: [] };
  await saveConfig('agents', [explicit]);
  for (const alias of [explicit.alias, stock.alias]) {
    await saveConfig('settings', { default_agent_alias: alias });
    const [existing, projected] = await readAgents();
    assert.equal((await update([existing, { ...projected, dotSubagentDefaults: defaults }], true)).status, 200);
    assert.deepEqual(await getConfig('agents', [], { fresh: true }), [explicit]);
    assert.deepEqual(await getConfig('settings', {}, { fresh: true }), { default_agent_alias: alias });
    assert.equal(appliedDefault, alias);
  }

  // An older full replacement preserves an existing explicit Dot row too.
  const custom: AgentConfig = { ...stock, id: 'my-worker', alias: 'my-worker' };
  await saveConfig('agents', [{ ...custom, dotSubagentDefaults: defaults }]);
  assert.equal((await update([custom])).status, 200);
  assert.deepEqual((await readAgents())[0].dotSubagentDefaults, defaults);
  const cleared = await update([{ ...custom, dotSubagentDefaults: {} }]);
  assert.equal(cleared.status, 200);
  assert.ok(!('dotSubagentDefaults' in (cleared.body.agents ?? [])[0]));
  assert.ok(!('dotSubagentDefaults' in (await readAgents())[0]));

  // Neither another agent type with the same id nor a different id inherits this preference.
  await saveConfig('agents', [{ ...custom, dotSubagentDefaults: defaults }]);
  const switched = await update([{ ...explicit, id: custom.id }], true);
  assert.equal(switched.status, 200);
  assert.ok(!('dotSubagentDefaults' in (await readAgents())[0]));
  await saveConfig('agents', [{ ...custom, dotSubagentDefaults: defaults }]);
  const replacement = await update([{ ...custom, id: 'replacement-worker' }]);
  assert.equal(replacement.status, 200);
  const [replaced] = await readAgents();
  assert.equal(replaced.id, 'replacement-worker');
  assert.ok(!('dotSubagentDefaults' in replaced));
});
