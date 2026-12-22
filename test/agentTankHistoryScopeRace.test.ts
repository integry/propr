import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentTankHistoryAgent } from '@propr/shared';

let login = 'A';
let started!: () => void;
let finish!: (value: AgentTankHistoryAgent[]) => void;
const reading = new Promise<void>(resolve => { started = resolve; });

await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
  loadAgentTankSettings: async () => ({ mode: 'bundled', enabled: true, url: '' }),
} });
await mock.module('../packages/core/src/services/accountUsageSources.js', { namedExports: {
  configuredUsageHistoryScopes: async () => new Map([['claude', login]]),
} });
await mock.module('../packages/core/src/services/accountUsageIdentity.js', { namedExports: {
  accountUsageViewRevision: async (scopes: ReadonlyMap<string, string>) => 'opaque-fixture-' + scopes.get('claude'),
} });
await mock.module('../packages/core/src/services/agentTankUsageHistory.js', { namedExports: {
  readLocalAgentTankUsageHistory: () => {
    started();
    return new Promise(resolve => { finish = resolve; });
  },
} });
await mock.module('../packages/core/src/services/agentTankService.js', { namedExports: { getAllStatuses: async () => ({}) } });

const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');

test('discards a delayed old account history result and communicates the new opaque version', async () => {
  const scopeA = readAgentTankUsageHistory({ since: 0, until: 1, agents: ['claude'] });
  await reading;
  login = 'B';
  finish([{ agent: 'claude', series: [{ key: 'session', label: 'Session', model: null, cycle: 'session',
    points: [{ t: '2026-12-18T00:00:00Z', percent: 84 }] }] }]);
  assert.deepEqual(await scopeA, { enabled: true, agents: [], scopeRevision: 'opaque-fixture-B' });
});
