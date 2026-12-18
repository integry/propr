import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import type { Request, Response } from 'express';
import { DOT_PLAYGROUND_REFUSAL, type SyntheticAgentConfig } from '@propr/shared';

process.env.NODE_ENV = 'test';
const actualCore = await import('@propr/core');
const analyzeDot = mock.fn(async () => assert.fail('Dot must not receive a repository-free prompt'));
const analyzeClaude = mock.fn(async () => ({ success: true, response: 'local', modelUsed: 'opus' }));
const dot = { config: { id: 'dot-id', type: 'dot', alias: 'worker-dot', enabled: true,
  supportedModels: ['dot-gpt-6.3-astra'], defaultModel: 'dot-gpt-6.3-astra' }, analyze: analyzeDot };
const claude = { config: { id: 'claude-id', type: 'claude', alias: 'local', enabled: true,
  supportedModels: ['opus'], defaultModel: 'opus' }, analyze: analyzeClaude };
const poolConfig: SyntheticAgentConfig = {
  id: '00000000-0000-4000-8000-000000000001', alias: 'pool', enabled: true, defaultModel: 'mixed',
  models: [{ id: 'mixed', enabled: true, strategy: 'round_robin', members: [
    { id: '00000000-0000-4000-8000-000000000002', directAgentAlias: 'local', model: 'opus', enabled: true, priority: 100 },
    { id: '00000000-0000-4000-8000-000000000003', directAgentAlias: 'worker-dot', model: 'dot-gpt-6.3-astra', enabled: true, priority: 0 },
  ] }],
};
// The facade was registered before Dot joined its pool; selection fetches the newer configuration.
const stalePool = { ...poolConfig, models: poolConfig.models.map(model => ({ ...model, members: model.members.slice(0, 1) })) };
const checkCapacity = mock.fn(async () => assert.fail('a refused route must not check capacity'));
const pool = new actualCore.SyntheticAgent(stalePool, new actualCore.SyntheticRoutingService({
  loadSyntheticConfigs: async () => [poolConfig],
  getDirectAgent: alias => [dot, claude].find(agent => agent.config.alias === alias) as
    ReturnType<ConstructorParameters<typeof actualCore.SyntheticRoutingService>[0]['getDirectAgent']>,
  aliasCapacity: checkCapacity,
}));
const loadAgents = mock.fn(async () => assert.fail('These fixture agents are already registered'));
const registry = {
  ensureInitialized: async () => {},
  getAgentById: (id: string) => [dot, claude, pool].find(agent => agent.config.id === id),
  getAgentByAlias: (alias: string) => [dot, claude, pool].find(agent => agent.config.alias === alias),
};
mock.module('@propr/core', { namedExports: { ...actualCore, getAgentRegistry: () => registry, loadAgents } });
const { createAgentRoutes } = await import('../packages/api/routes/agentRoutes.ts');
after(() => actualCore.closeConnection());

type RouteLayer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{
  handle: (req: Request, res: Response) => Promise<void>;
}> } };

test('Playground refuses Dot and Dot pools without invoking or rerouting, while a normal query still runs', async () => {
  const { router } = createAgentRoutes() as unknown as { router: { stack: RouteLayer[] } };
  const route = router.stack.find(layer => layer.route?.path === '/chat' && layer.route.methods.post)!.route!;
  const handler = route.stack[route.stack.length - 1].handle;
  const res = { statusCode: 200, body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; } };
  await handler({ body: { prompt: 'Synthetic fixture', queries: [
    { agentId: 'dot-id', model: 'dot-gpt-6.3-astra' },
    { agentId: poolConfig.id, syntheticConfigId: poolConfig.id, model: 'mixed' },
    { agentId: 'claude-id', model: 'opus' },
  ] } } as unknown as Request, res as unknown as Response);

  assert.equal(res.statusCode, 200);
  const { results } = res.body as { results: Array<Record<string, unknown>> };
  assert.deepEqual(results.slice(0, 2).map(({ durationMs: _duration, ...result }) => result), [
    { agentId: 'dot-id', model: 'dot-gpt-6.3-astra', agentAlias: 'worker-dot', error: DOT_PLAYGROUND_REFUSAL },
    { agentId: poolConfig.id, syntheticConfigId: poolConfig.id, model: 'mixed', agentAlias: 'pool', error: DOT_PLAYGROUND_REFUSAL },
  ]);
  assert.equal(results[2].response, 'local');
  assert.equal(analyzeDot.mock.callCount(), 0);
  assert.equal(checkCapacity.mock.callCount(), 0);
  assert.equal(analyzeClaude.mock.callCount(), 1);
});
