import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import type { Request, Response } from 'express';
import { closeConnection, shutdownQueue, type AgentConfig } from '@propr/core';
import { PI_MODELS, type ModelInfo, type PiDiscoveredModel } from '@propr/shared';
import { createPiModelDiscovery, piCredentialState, PiModelDiscoveryError } from '../services/piModelDiscovery.js';
import { registerPiModelDiscoveryRoutes, setPiModelDiscoveryForTesting } from '../routes/piModelDiscoveryRoutes.js';

after(async () => { await shutdownQueue(); await closeConnection(); });

const pi: AgentConfig = {
  id: 'pi-1', type: 'pi', alias: 'pi', enabled: true, configPath: '/nonexistent/pi/agent', dockerImage: 'propr/agent:test',
  supportedModels: ['pi-openai-codex/gpt-6.2-astra', 'pi-openai-codex/gpt-6-sol'], defaultModel: 'pi-openai-codex/gpt-6.2-astra',
  envVars: { OPENROUTER_API_KEY: 'sk-or-1' },
};

const listed: PiDiscoveredModel[] = [
  { provider: 'openai-codex', model: 'gpt-6-luna', contextWindow: 272_000, maxOutput: 128_000, thinking: true, images: true },
  { provider: 'openai-codex', model: 'gpt-6.2-astra', contextWindow: 1_100_000, maxOutput: 128_000, thinking: true, images: true },
  { provider: 'openrouter', model: 'some-vendor/an-extremely-long-model-name-for-hashing-v2', contextWindow: 131_072, thinking: false, images: false },
];

function harness(overrides: { agents?: AgentConfig[]; state?: () => string; discover?: () => Promise<PiDiscoveredModel[]>; catalog?: () => readonly ModelInfo[] } = {}) {
  let clock = Date.parse('2026-11-28T00:00:00Z');
  let runs = 0;
  const agents = overrides.agents ?? [pi];
  const discovery = createPiModelDiscovery({
    loadAgents: async () => agents,
    loadCatalog: async () => overrides.catalog?.() ?? PI_MODELS,
    createAgent: () => ({ discoverModels: async () => { runs += 1; return (overrides.discover ?? (async () => listed))(); } }),
    credentialState: overrides.state ?? (config => JSON.stringify(config.envVars ?? {})),
    now: () => clock,
    ttlMs: 60_000,
  });
  return {
    discovery,
    runs: () => runs,
    advance: (ms: number) => { clock += ms; },
  };
}

describe('Pi model discovery service', () => {
  test('returns discovered models with ids, labels, names and the credentialed providers', async () => {
    const { discovery } = harness();
    const result = (await discovery('pi-1'))!;
    assert.equal(result.cached, false);
    assert.deepEqual(result.providers, ['openai-codex', 'openrouter']);
    assert.deepEqual(result.providerEnvKeys, { openrouter: { names: ['OPENROUTER_API_KEY'] } });
    const luna = result.models.find(model => model.model === 'gpt-6-luna')!;
    assert.equal(luna.id, 'pi-openai-codex/gpt-6-luna');
    assert.equal(luna.githubLabel, 'llm-pi~pi-openai-codex/gpt-6-luna');
    assert.equal(luna.shortName, 'GPT 6 Luna');
    assert.equal(luna.contextWindowLabel, '272K', "Pi's context window where ProPR has no catalog entry");
    assert.equal(luna.inCatalog, false);
    const astra = result.models.find(model => model.model === 'gpt-6.2-astra')!;
    assert.equal(astra.inCatalog, true);
    assert.equal(astra.contextWindowLabel, '1.05M', 'the catalog keeps its own context window');
    assert.equal(astra.githubLabel, 'llm-pi-gpt62-astra');
    const long = result.models.find(model => model.provider === 'openrouter')!;
    assert.ok(long.githubLabel.length <= 50);
    assert.match(long.githubLabel, /^llm-pi~.+-[0-9a-z]+$/);
  });

  test('reprojects cached account discovery against updated presets without changing provider evidence', async () => {
    let presets = [...PI_MODELS];
    const published = { ...PI_MODELS[0], id: 'pi-openai-codex/gpt-6-luna', name: 'Published Luna',
      shortName: 'Published Luna', shortAlias: 'luna-fixture', contextWindow: '512K', githubLabel: 'llm-pi-luna-fixture' };
    const locked = { ...published, id: 'pi-anthropic/claude-new-fixture', name: 'Published Anthropic fixture' };
    const missing = { ...published, id: 'pi-openai-codex/gpt-not-listed', name: 'Published but not returned' };
    const h = harness({ catalog: () => presets });
    const first = (await h.discovery(pi.id))!;
    assert.equal(first.models.find(model => model.id === published.id)?.inCatalog, false);
    assert.ok(!first.catalog.some(row => row.id === locked.id));
    presets = [...presets, published, locked, missing];

    const current = (await h.discovery(pi.id))!;
    assert.equal(h.runs(), 1);
    assert.equal(current.cached, true);
    assert.deepEqual(current.providers, first.providers);
    assert.deepEqual(current.providerEnvKeys, first.providerEnvKeys);
    assert.deepEqual(current.catalog.filter(row => [published.id, locked.id, missing.id].includes(row.id)), [
      { id: published.id, provider: 'openai-codex', credentialed: true },
      { id: locked.id, provider: 'anthropic', credentialed: false },
      { id: missing.id, provider: 'openai-codex', credentialed: true },
    ]);
    const entry = current.models.find(model => model.id === published.id)!;
    assert.equal(entry.name, published.name);
    assert.equal(entry.githubLabel, published.githubLabel);
    assert.equal(entry.contextWindow, listed[0].contextWindow);
    assert.equal(entry.contextWindowLabel, published.contextWindow);
    assert.equal(entry.inCatalog, true);
    assert.ok(!current.models.some(row => row.id === locked.id || row.id === missing.id));
  });

  test('reports only names of provider keys needed from the agent environment', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-discovery-key-sources-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const auth = path.join(dir, 'auth.json');
    const baseAuth = {
      google: { type: 'api_key', key: '$GEMINI_API_KEY' },
      openrouter: { type: 'api_key', key: 'test-stored-openrouter' },
    };
    fs.writeFileSync(auth, JSON.stringify(baseAuth));
    fs.writeFileSync(path.join(dir, 'models.json'), '{ /* test fixture */ "providers": { "custom": { "apiKey": "$CUSTOM_API_KEY.${CUSTOM_TOKEN}" } } }');
    const config = {
      ...pi,
      configPath: dir,
      envVars: {
        ...pi.envVars,
        GEMINI_API_KEY: 'test-env-google',
        CUSTOM_API_KEY: 'test-env-custom',
        CUSTOM_TOKEN: 'test-env-token',
        FIREWORKS_API_KEY: 'test-env-fireworks',
      },
    };
    const extraModels = ['google', 'custom', 'fireworks'].map(provider => ({ ...listed[0], provider }));
    const h = harness({
      agents: [config],
      state: () => piCredentialState(config),
      discover: async () => [...listed, ...extraModels],
    });

    const result = (await h.discovery(pi.id))!;
    const expected = {
      custom: { names: ['CUSTOM_API_KEY', 'CUSTOM_TOKEN'], requireAll: true },
      fireworks: { names: ['FIREWORKS_API_KEY'] },
      google: { names: ['GEMINI_API_KEY'], requireAll: true },
    };
    assert.deepEqual(result.providerEnvKeys, expected);
    assert.deepEqual((await h.discovery(pi.id))?.providerEnvKeys, expected);
    assert.equal(h.runs(), 1);
    fs.writeFileSync(auth, JSON.stringify({ google: baseAuth.google }));
    assert.deepEqual((await h.discovery(pi.id))?.providerEnvKeys, {
      ...expected, openrouter: { names: ['OPENROUTER_API_KEY'] },
    });
  });

  test('a login removed during discovery does not supply independent credential evidence', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-discovery-pending-login-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const auth = path.join(dir, 'auth.json');
    fs.writeFileSync(auth, '{"openrouter":{"type":"api_key","key":"test-stored-openrouter"}}');
    let finish!: (models: PiDiscoveredModel[]) => void;
    const h = harness({
      agents: [{ ...pi, configPath: dir }],
      discover: () => new Promise(resolve => { finish = resolve; }),
    });
    const pending = h.discovery(pi.id);
    await new Promise(resolve => setImmediate(resolve));
    fs.unlinkSync(auth);
    finish(listed);
    assert.deepEqual((await pending)?.providerEnvKeys, { openrouter: { names: ['OPENROUTER_API_KEY'] } });
  });

  test('flags catalog and configured models whose provider has no credentials', async () => {
    const { discovery } = harness({ agents: [{ ...pi, supportedModels: [...pi.supportedModels, 'pi-mistral/devstral-medium'] }] });
    const result = (await discovery('pi-1'))!;
    const state = Object.fromEntries(result.catalog.map(entry => [entry.id, entry.credentialed]));
    assert.equal(state['pi-anthropic/claude-opus-5-5'], false);
    assert.equal(state['pi-anthropic/claude-sonnet-5-5'], false);
    assert.equal(state['pi-google/gemini-4-argon'], false);
    assert.equal(state['pi-openai-codex/gpt-6.2-astra'], true);
    assert.equal(state['pi-openrouter/mistralai/mistral-medium-3-5'], true);
    assert.equal(state['pi-mistral/devstral-medium'], false);
  });

  test('caches per agent and credential state until the TTL, and refresh always asks Pi again', async () => {
    let state = 'login-1';
    const h = harness({ state: () => state });
    await h.discovery('pi-1');
    const cached = (await h.discovery('pi-1'))!;
    assert.equal(cached.cached, true);
    assert.equal(h.runs(), 1);

    const refreshed = (await h.discovery('pi-1', { refresh: true }))!;
    assert.equal(refreshed.cached, false);
    assert.equal(h.runs(), 2);

    state = 'login-2';
    assert.equal((await h.discovery('pi-1'))!.cached, false, 'a credential change invalidates the cache');
    assert.equal(h.runs(), 3);

    h.advance(59_000);
    assert.equal((await h.discovery('pi-1'))!.cached, true);
    h.advance(2_000);
    assert.equal((await h.discovery('pi-1'))!.cached, false, 'the TTL expires the cache');
    assert.equal(h.runs(), 4);
  });

  test('discovery uses the effective runtime and refreshes the catalog when it changes', async () => {
    let runtime = 'sprites';
    const launched: Array<string | undefined> = [];
    const discover = createPiModelDiscovery({
      loadAgents: async () => [pi],
      loadCatalog: async () => PI_MODELS,
      resolveRuntime: async () => runtime,
      createAgent: config => ({ discoverModels: async () => { launched.push(config.runtime); return listed; } }),
    });

    assert.deepEqual((await discover(pi.id))?.providers, ['openai-codex', 'openrouter']);
    assert.equal((await discover(pi.id))?.cached, true);
    runtime = 'fly-machines';
    assert.equal((await discover(pi.id))?.cached, false);
    assert.deepEqual(launched, ['sprites', 'fly-machines']);
  });

  test('a cached listing serves labels and catalog notices for the current alias and models', async () => {
    const agents: AgentConfig[] = [{ ...pi }];
    const h = harness({ agents });
    const first = (await h.discovery('pi-1'))!;
    assert.equal(first.models.find(model => model.model === 'gpt-6-luna')!.githubLabel, 'llm-pi~pi-openai-codex/gpt-6-luna');
    assert.equal(first.models.find(model => model.model === 'gpt-6.2-astra')!.githubLabel, 'llm-pi-gpt62-astra');
    assert.ok(!first.catalog.some(entry => entry.id === 'pi-mistral/devstral-medium'));

    agents[0] = { ...pi, alias: 'research', supportedModels: [...pi.supportedModels, 'pi-mistral/devstral-medium'] };
    const renamed = (await h.discovery('pi-1'))!;
    assert.equal(renamed.cached, true, 'alias and model edits do not re-run Pi');
    assert.equal(h.runs(), 1);
    assert.equal(renamed.models.find(model => model.model === 'gpt-6-luna')!.githubLabel, 'llm-research~pi-openai-codex/gpt-6-luna');
    assert.equal(renamed.models.find(model => model.model === 'gpt-6.2-astra')!.githubLabel, 'llm-research-gpt62-astra');
    assert.deepEqual(renamed.catalog.find(entry => entry.id === 'pi-mistral/devstral-medium'), { id: 'pi-mistral/devstral-medium', provider: 'mistral', credentialed: false });
    assert.equal(renamed.discoveredAt, first.discoveredAt);
  });

  test('requests sharing one Pi run each get labels for their own config', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const agents: AgentConfig[] = [{ ...pi }];
    const h = harness({ agents, discover: async () => { await gate; return listed; } });
    const before = h.discovery('pi-1');
    await new Promise(resolve => setImmediate(resolve));
    agents[0] = { ...pi, alias: 'research' };
    const later = h.discovery('pi-1');
    release();
    const [old, renamed] = await Promise.all([before, later]);
    assert.equal(h.runs(), 1);
    assert.equal(old!.models.find(model => model.model === 'gpt-6-luna')!.githubLabel, 'llm-pi~pi-openai-codex/gpt-6-luna');
    assert.equal(renamed!.models.find(model => model.model === 'gpt-6-luna')!.githubLabel, 'llm-research~pi-openai-codex/gpt-6-luna');
  });

  test('concurrent requests for one credential state share a single Pi run', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness({ discover: async () => { await gate; return listed; } });
    const pending = [h.discovery('pi-1'), h.discovery('pi-1'), h.discovery('pi-1', { refresh: true })];
    release();
    const results = await Promise.all(pending);
    assert.equal(h.runs(), 1);
    assert.ok(results.every(result => result?.models.length === listed.length));
  });

  test('unknown agents, other agent types and failed runs', async () => {
    const h = harness({ agents: [pi, { ...pi, id: 'codex-1', type: 'codex', alias: 'codex' }] });
    assert.equal(await h.discovery('missing'), undefined);
    await assert.rejects(h.discovery('codex-1'), (error: unknown) => error instanceof PiModelDiscoveryError && error.status === 400);

    const failing = harness({ discover: async () => { throw new Error('pi --list-models could not run (exit code 125): token ghp_abcdefghijklmnopqrstuvwxyz0123456789 refused'); } });
    await assert.rejects(failing.discovery('pi-1'), (error: unknown) => error instanceof PiModelDiscoveryError && error.status === 502
      && !error.message.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
    // A failure is not cached.
    await assert.rejects(failing.discovery('pi-1'));
    assert.equal(failing.runs(), 2);
  });

  test('the credential state changes with the login file and key values, and never contains them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-discovery-state-'));
    try {
      const config = { ...pi, configPath: dir };
      const empty = piCredentialState(config);
      fs.writeFileSync(path.join(dir, 'auth.json'), '{"openai-codex":{"type":"oauth"}}');
      const loggedIn = piCredentialState(config);
      assert.notEqual(empty, loggedIn);
      const keyed = piCredentialState({ ...config, envVars: { OPENROUTER_API_KEY: 'sk-or-2' } });
      assert.notEqual(loggedIn, keyed);
      assert.match(keyed, /^[0-9a-f]{64}$/);
      assert.ok(!keyed.includes('sk-or'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('discovered-models routes', () => {
  type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response) => Promise<void> }> } };

  function handlerFor(method: 'get' | 'post', routePath: string) {
    const stack: Layer[] = [];
    const router = {
      get: (p: string, ...handlers: Array<(req: Request, res: Response) => Promise<void>>) => { stack.push({ route: { path: p, methods: { get: true }, stack: handlers.map(handle => ({ handle })) } }); },
      post: (p: string, ...handlers: Array<(req: Request, res: Response) => Promise<void>>) => { stack.push({ route: { path: p, methods: { post: true }, stack: handlers.map(handle => ({ handle })) } }); },
    };
    registerPiModelDiscoveryRoutes(router as never);
    const route = stack.find(layer => layer.route?.path === routePath && layer.route.methods[method])!.route!;
    assert.equal(route.stack.length, 3, 'manage-agents and demo-viewer guards precede the handler');
    return route.stack[route.stack.length - 1].handle;
  }

  async function call(method: 'get' | 'post', routePath: string, req: Partial<Request>) {
    const res = {
      statusCode: 200, body: undefined as Record<string, unknown> | undefined,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: Record<string, unknown>) { this.body = payload; return this; },
    };
    await handlerFor(method, routePath)(req as Request, res as unknown as Response);
    return res;
  }

  test('GET serves the cache, ?refresh=true and POST refresh ask Pi again, unknown agents are 404', async () => {
    const h = harness();
    setPiModelDiscoveryForTesting(h.discovery);
    try {
      const first = await call('get', '/:agentId/discovered-models', { params: { agentId: 'pi-1' }, query: {} });
      assert.equal(first.statusCode, 200);
      assert.equal(first.body?.cached, false);
      assert.equal((await call('get', '/:agentId/discovered-models', { params: { agentId: 'pi-1' }, query: {} })).body?.cached, true);
      assert.equal((await call('get', '/:agentId/discovered-models', { params: { agentId: 'pi-1' }, query: { refresh: 'true' } })).body?.cached, false);
      assert.equal((await call('post', '/:agentId/discovered-models/refresh', { params: { agentId: 'pi-1' }, query: {} })).body?.cached, false);
      assert.equal(h.runs(), 3);
      assert.equal((await call('get', '/:agentId/discovered-models', { params: { agentId: 'nope' }, query: {} })).statusCode, 404);
    } finally {
      setPiModelDiscoveryForTesting(undefined);
    }
  });
});
