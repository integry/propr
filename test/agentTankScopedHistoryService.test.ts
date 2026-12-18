import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const scopes = new Map([['claude', 'current-scope']]);
const local = { key: 'session', label: 'Session', cycle: 'session', model: null, points: [{ t: '2026-10-10', percent: 31 }] };
let aggregateReads = 0;
await mock.module('../packages/core/src/config/configManager.js', {
  namedExports: { loadAgentTankSettings: async () => ({ mode: 'external', url: 'http://tank.test' }) },
});
await mock.module('../packages/core/src/services/accountUsageIdentity.js', {
  namedExports: { accountUsageViewRevision: async () => 'fixture-browser-version' },
});
await mock.module('../packages/core/src/services/accountUsageSources.js', {
  namedExports: { configuredUsageHistoryScopes: async () => scopes },
});
await mock.module('../packages/core/src/services/agentTankService.js', {
  namedExports: { getAllStatuses: async () => { aggregateReads++; return { claude: {}, codex: {} }; } },
});
await mock.module('../packages/core/src/services/agentTankUsageHistory.js', {
  namedExports: { readLocalAgentTankUsageHistory: async (_query: unknown, _db: unknown, current?: Map<string,string>) =>
    current?.get('claude') === 'current-scope' ? [{ agent: 'claude', series: [local] }] : [] },
});
const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');

test('configured history never launches a probe or reads another subscription; unbound daemon history still works', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return Response.json({ store: 'sqlite', series: [{ ...local, points: [{ t: '2026-10-10', percent: 94 }] }] });
  });
  const query = { since: 0, until: Date.now() };
  const only = await readAgentTankUsageHistory({ ...query, agents: ['claude'] });
  assert.equal(only.agents[0].series[0].points[0].percent, 31);
  assert.equal(aggregateReads, 0);
  assert.deepEqual(calls, []);
  const both = await readAgentTankUsageHistory(query);
  assert.deepEqual(both.agents.map(row => [row.agent, row.series[0].points[0].percent]), [['claude', 31], ['codex', 94]]);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/history\/codex\?/);
});
