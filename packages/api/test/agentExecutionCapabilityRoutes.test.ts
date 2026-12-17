import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
import { buildAgentExecutionCapabilities, closeConnection, getConfigWithClient, saveConfig, type AgentConfig } from '@propr/core';
import type { AgentExecutionCapabilities } from '@propr/shared';
import { createAgentExecutionCapabilityRoutes } from '../routes/agentExecutionCapabilityRoutes.js';

after(closeConnection);

const codex: AgentConfig = {
  id: 'codex', type: 'codex', alias: 'codex', enabled: true,
  dockerImage: 'propr/agent:test', configPath: '/tmp/codex', supportedModels: [],
};

const openPolicy = { mode: 'open' as const, enforced: false, allow: [], ignoreRepositoryAllow: false };

test('the beta condition uses the deployment or any configured remote runtime', () => {
  assert.equal(buildAgentExecutionCapabilities([codex], 'docker', {}).flyBeta, false);
  assert.equal(buildAgentExecutionCapabilities([codex], 'docker', { FLY_APP_NAME: 'fixture' }).flyBeta, true);
  assert.equal(buildAgentExecutionCapabilities([], 'sprites', {}).flyBeta, true);
  const summary = buildAgentExecutionCapabilities([codex, { ...codex, id: 'fly-agent', runtime: 'fly-machines', enabled: false }], 'docker', {});
  assert.equal(summary.flyBeta, true);
  assert.deepEqual(summary.activeRuntimes, ['docker']);
  assert.equal(summary.agents[1]?.runtime, 'fly-machines');
});

test('agent capabilities use the current instance policy for Sprites MCP guidance', async () => {
  let mode: 'open' | 'restricted' = 'open';
  const routes = createAgentExecutionCapabilityRoutes({
    load: async () => [{ ...codex, runtime: 'sprites' }],
    defaultRuntime: async () => 'docker',
    loadPolicy: async () => ({ ...openPolicy, mode }),
    readDismissal: async () => false,
    environment: { PROPR_SPRITES_MCP_URL: 'http://propr.example.com/api/mcp' },
  });
  const request = { user: { id: 'user-a' } } as Request;
  let payload: AgentExecutionCapabilities | undefined;
  const response = {
    setHeader() {},
    json(value: AgentExecutionCapabilities) { payload = value; },
  } as unknown as Response;
  const getGuidance = async () => {
    await routes.get(request, response);
    assert.ok(payload);
    assert.deepEqual(payload.activeRuntimes, ['sprites']);
    return payload.runtimes.find(runtime => runtime.runtime === 'sprites')?.mcpUnavailable;
  };

  assert.equal(await getGuidance(), undefined);
  mode = 'restricted';
  assert.equal(await getGuidance(), 'Set PROPR_SPRITES_MCP_URL to a public HTTPS MCP URL.');
});

test('Fly.io beta dismissal is persisted per authenticated caller', async () => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await database.schema.createTable('system_configs', t => {
      t.string('key').primary();
      t.text('value');
      t.timestamps();
    });
    const routes = () => createAgentExecutionCapabilityRoutes({
      load: async () => [codex],
      defaultRuntime: async () => 'fly-machines',
      loadPolicy: async () => openPolicy,
      readDismissal: key => getConfigWithClient(key, false, database, true),
      saveDismissal: key => saveConfig(key, true, database),
    });
    let payload: AgentExecutionCapabilities;
    let status = 200;
    const response = {
      setHeader() {},
      json(value: AgentExecutionCapabilities) { payload = value; },
      status(code: number) { status = code; return this; },
    } as unknown as Response;
    const request = (id: string) => ({ user: { id } }) as Request;
    const get = async (id: string) => {
      await routes().get(request(id), response);
      return payload;
    };
    await routes().dismiss({} as Request, response);
    assert.equal(status, 401);
    assert.equal((await get('user-a')).flyBetaDismissed, false);
    await routes().dismiss(request('user-a'), response);
    await routes().dismiss(request('user-a'), response);
    assert.equal((await get('user-a')).flyBetaDismissed, true);
    assert.equal((await get('user-b')).flyBetaDismissed, false);
  } finally {
    await database.destroy();
  }
});

test('the Coding Agents endpoint only refuses portable existing config that cannot resolve on a remote runner', async () => {
  const request = { user: { id: 'fixture' } } as Request;
  async function get(environment: NodeJS.ProcessEnv) {
    let payload: AgentExecutionCapabilities | undefined;
    const routes = createAgentExecutionCapabilityRoutes({
      load: async () => [], defaultRuntime: async () => 'sprites', loadPolicy: async () => openPolicy,
      readDismissal: async () => false, environment,
    });
    await routes.get(request, { setHeader() {}, json(value: AgentExecutionCapabilities) { payload = value; } } as unknown as Response);
    assert.ok(payload);
    return payload.runtimes;
  }
  const runtimes = await get({ PROPR_CONTAINERIZED: '1' });
  assert.match(runtimes.find(runtime => runtime.runtime === 'sprites')?.existingConfigRefusals?.opencode ?? '', /Sprites.*managed OpenCode login/);
  assert.match(runtimes.find(runtime => runtime.runtime === 'fly-machines')?.existingConfigRefusals?.claude ?? '', /Fly Machines.*managed Claude login/);
  const vibe = runtimes.find(runtime => runtime.runtime === 'sprites')?.existingConfigRefusals?.vibe ?? '';
  assert.match(vibe, /Sprites.*Mistral API key.*directory the worker can read/);
  assert.doesNotMatch(vibe, /managed .*login|HOST_VIBE_DIR/);
  assert.equal(runtimes.find(runtime => runtime.runtime === 'docker')?.existingConfigRefusals, undefined);
  const mapped = await get({ PROPR_CONTAINERIZED: '1', HOST_OPENCODE_XDG_DIR: '/fixture/worker-mapping' });
  assert.equal(mapped.find(runtime => runtime.runtime === 'sprites')?.existingConfigRefusals?.opencode, undefined);
  assert.doesNotMatch(JSON.stringify(mapped), /\/fixture\/worker-mapping/);
});
