import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import express, { type Request, type Response } from 'express';
import type { AddressInfo } from 'node:net';
import { ApiClient } from '../../cli/src/api/client.js';
import { setAgentRuntime } from '../../cli/src/api/agents.js';
import type { ConfigManager } from '../../cli/src/config/ConfigManager.js';
import { createAgentConfigRouteEntries } from '../agentConfigRouteRegistry.js';
import { registerRouteEntries } from '../routeRegistry.js';
import knex from 'knex';
import { closeConnection, getConfigWithClient, saveConfig, type AgentConfig } from '@propr/core';
import { createAgentsRoutes } from '../routes/configRoutesAgents.js';
import { SETTINGS_CONFIG_LOCK_KEY, withConfigLock } from '../routes/configHelpers.js';
import { DEFAULT_PREPARATION_DEPS, prepareAgentsUpdate } from '../routes/configRoutesAgentsPreparation.js';

after(closeConnection);

const first: AgentConfig = {
  id: 'fixture-first', alias: 'first', type: 'claude', enabled: false, dockerImage: 'fixture-before', configPath: '/tmp/fixture',
  supportedModels: ['claude-opus-5-5'], cliVersionType: 'specific', cliVersion: '2.1.1', cliVersionResolved: '2.1.1',
  runtime: 'docker', envVars: { FIXTURE_KEY: 'not-a-real-secret' },
};
const second: AgentConfig = { ...first, id: 'fixture-second', alias: 'second', runtime: ['flym4', 'docker'] };
const settings = { default_agent_alias: 'another-pool', arbitrarySetting: { kept: true } };

async function fixture(t: TestContext, options: { unavailable?: boolean; failRefresh?: boolean; failPublish?: boolean } = {}) {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  await database.schema.createTable('system_configs', table => {
    table.string('key').primary();
    table.text('value');
    table.timestamp('created_at');
    table.timestamp('updated_at');
  });
  await saveConfig('agents', [first, second], database);
  await saveConfig('settings', settings, database);
  const published: string[] = [], refreshes: unknown[] = [];
  const readAgents = () => getConfigWithClient<AgentConfig[]>('agents', [], database, true);
  let owningToken: string | undefined;
  const redisClient = {
    async set(key: string, value: string) {
      assert.equal(key, SETTINGS_CONFIG_LOCK_KEY);
      if (owningToken) return null;
      owningToken = value;
      return 'OK';
    },
    async eval(script: string, opts: { keys: string[]; arguments: string[] }) {
      assert.deepEqual(opts.keys, [SETTINGS_CONFIG_LOCK_KEY]);
      if (opts.arguments[0] !== owningToken) return 0;
      if (script.includes('"del"')) owningToken = undefined;
      return 1;
    },
  } as never;
  const routes = createAgentsRoutes({
    redisClient, database,
    configStore: {
      loadAgents: async options => { assert.equal(options?.fresh, true); assert.ok(owningToken); return readAgents(); },
      loadSettings: async () => assert.fail('the runtime mutation must not read settings'),
      handleSettingsSaveSideEffects: async () => assert.fail('runtime-only update must not save settings'),
    },
    registry: {
      refresh: async reloadOptions => {
        refreshes.push(reloadOptions);
        if (reloadOptions?.runtimeOnly && refreshes.length === 1 && options.failRefresh) throw new Error('fixture refresh failure');
      },
      setDefaultAgentAlias: () => assert.fail('a runtime write must not set the default agent'),
    },
    preparationDeps: {
      knownAgentRunnerIds: async () => options.unavailable ? undefined : ['docker', 'sprites', 'flym4', 'opensuse-runner'],
      resolveVersion: async () => assert.fail('runtime-only update must not resolve other agents’ CLI versions'),
      computeContentHash: () => assert.fail('runtime-only update must not rebuild agent image config'),
    },
    publishConfigUpdate: async subtype => {
      if (options.failPublish) throw new Error('fixture publish failure');
      published.push(subtype);
    },
    logActivityHelper: async () => undefined,
  });
  const patch = async (alias: string, body: unknown) => {
    const record: { status?: number; body?: unknown } = {};
    const response = {
      status(code: number) { record.status = code; return response; },
      json(body: unknown) { record.body = body; return response; },
    } as unknown as Response;
    await routes.patchAgentRuntime({ params: { alias }, body } as Request, response);
    return record;
  };
  return { database, patch, readAgents, published, refreshes, redisClient, routes };
}

test('runtime patch uses the shared lock and changes only the fresh target runtime', async t => {
  const h = await fixture(t);
  const gate = Promise.withResolvers<void>(), locked = Promise.withResolvers<void>();
  const independentlyEdited = { ...second, enabled: true, defaultModel: 'updated-by-other-editor' };
  const competing = withConfigLock(h.redisClient, SETTINGS_CONFIG_LOCK_KEY, async lock => {
    locked.resolve();
    await gate.promise;
    await saveConfig('agents', [first, independentlyEdited], h.database);
    lock.markCommitted();
    return { status: 200, body: {} };
  });
  await locked.promise;
  try {
    assert.equal((await h.patch('FIRST', { runtime: 'flym4,docker' })).status, 409);
  } finally {
    gate.resolve();
    await competing;
  }
  const result = await h.patch('FIRST', { runtime: ' OpenSUSE-runner , flym4,opensuse-runner,Docker ' });
  const runtime = ['opensuse-runner', 'flym4', 'docker'];
  assert.deepEqual(result, { status: 200, body: { success: true, alias: 'first', runtime } });
  assert.deepEqual(await h.readAgents(), [{ ...first, runtime }, independentlyEdited]);
  assert.deepEqual(await getConfigWithClient('settings', {}, h.database, true), settings);
  assert.deepEqual(h.refreshes, [{ afterConfigWrite: true, runtimeOnly: true }]);
  assert.deepEqual(h.published, ['agent_runtime_update']);
  assert.ok(!JSON.stringify(result).includes(first.envVars!.FIXTURE_KEY));
});

test('CLI runtime client reaches the registered PATCH using just agent management permission', async t => {
  const h = await fixture(t);
  const app = express();
  app.use(express.json());
  const seen: string[] = [];
  app.use((req, _res, next) => {
    seen.push(`${req.method} ${req.path}`);
    req.authorization = { role: 'member', permissions: ['instance.manage_agents'], source: 'implicit' };
    next();
  });
  registerRouteEntries(app, createAgentConfigRouteEntries({
    getModelCatalog: () => assert.fail(), applyModelCatalog: () => assert.fail(),
    ...h.routes, getSyntheticAgents: () => assert.fail('unrelated read'),
    postSyntheticAgents: () => assert.fail('unrelated write'),
    getDotWakeEmail: () => assert.fail('unrelated read'),
    putDotWakeEmail: () => assert.fail('unrelated write'),
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const client = new ApiClient({} as ConfigManager, { baseUrl: `http://127.0.0.1:${port}`, token: 'fixture' });
  assert.deepEqual(await setAgentRuntime('first', ['flym4', 'docker'], client), {
    success: true, alias: 'first', runtime: ['flym4', 'docker'],
  });
  assert.deepEqual(seen, ['PATCH /api/config/agents/first/runtime']);
  assert.deepEqual(await h.readAgents(), [{ ...first, runtime: ['flym4', 'docker'] }, second]);
});

test('invalid, unknown, missing and unverifiable runtime changes never save', async t => {
  const healthy = await fixture(t);
  for (const [alias, runtime] of [['first', []], ['first', 'bad/path'], ['first', undefined], ['first', ['docker', 5]]]) {
    assert.equal((await healthy.patch(String(alias), { runtime })).status, 400);
  }
  assert.equal((await healthy.patch('first', { runtime: 'docker', enabled: true })).status, 400);
  assert.equal((await healthy.patch('missing', { runtime: 'docker' })).status, 404);
  const unknown = await healthy.patch('first', { runtime: 'flym4,missing-runner' });
  assert.equal(unknown.status, 400);
  assert.match(JSON.stringify(unknown.body), /unknown runner 'missing-runner'.*available: docker, sprites, flym4/);
  assert.deepEqual(await healthy.readAgents(), [first, second]);
  assert.equal(healthy.refreshes.length, 0);
  const unavailable = await fixture(t, { unavailable: true });
  assert.equal((await unavailable.patch('first', { runtime: 'flym4' })).status, 503);
  assert.deepEqual(await unavailable.readAgents(), [first, second]);
  assert.equal(unavailable.refreshes.length, 0);
});

test('runtime refresh failure rolls back; publish failure truthfully reports an already committed change', async t => {
  const rolledBack = await fixture(t, { failRefresh: true });
  assert.equal((await rolledBack.patch('first', { runtime: 'sprites' })).status, 500);
  assert.deepEqual(await rolledBack.readAgents(), [first, second]);
  assert.deepEqual(rolledBack.refreshes, [
    { afterConfigWrite: true, runtimeOnly: true }, { afterConfigWrite: true, runtimeOnly: true },
  ]);
  assert.deepEqual(rolledBack.published, []);

  const committed = await fixture(t, { failPublish: true });
  const result = await committed.patch('first', { runtime: 'flym4' });
  assert.equal(result.status, 500);
  assert.match(JSON.stringify(result.body), /"committed":true/);
  assert.deepEqual(await committed.readAgents(), [{ ...first, runtime: 'flym4' }, second]);
});

test('explicit CLI add rejects unavailable inventory without changing legacy full-add preparation', async () => {
  const deps = { ...DEFAULT_PREPARATION_DEPS, knownAgentRunnerIds: async () => undefined,
    computeContentHash: () => 'fixture', generateAgentBundleImageTag: () => 'fixture-image' };
  const explicit = await prepareAgentsUpdate([first], deps, true);
  assert.equal(explicit.status, 503);
  const legacy = await prepareAgentsUpdate([first], deps);
  assert.equal(legacy.processedAgents?.[0].runtime, 'docker');
});
