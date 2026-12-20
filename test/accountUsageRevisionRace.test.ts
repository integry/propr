import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

const root = await mkdtemp(path.join(tmpdir(), 'propr-usage-revision-race-'));
await writeFile(path.join(root, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: 'login-fixture' } }));
after(() => rm(root, { force: true, recursive: true }));

let current = '';
const saves: Array<(success: boolean) => void> = [];
let invalidations = 0;
await mock.module('../packages/core/src/config/configStore.js', { namedExports: {
  getConfigStrict: async () => current,
  saveConfig: (_key: string, value: string) => new Promise(resolve => {
    saves.push(success => { if (success) current = value; resolve(success); });
  }),
} });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: {
  getEventPublisher: () => ({ publishUsageUpdate: async () => { invalidations++; return true; } }),
} });
const { noteUsageCredentialChange, usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
const agent = { id: 'alice', alias: 'claude', type: 'claude', enabled: true, configPath: root, supportedModels: [] } as AgentConfig;

test('an older successful invalidation cannot clear a newer pending or failed credential change', async () => {
  const prior = await usageCredentialIdentity(agent, root);
  const a = noteUsageCredentialChange(agent);
  const b = noteUsageCredentialChange(agent);
  const bFailed = assert.rejects(b, /invalidate previous agent usage/);
  assert.equal(saves.length, 2);
  saves[0](true);
  await a;
  await assert.rejects(usageCredentialIdentity(agent, root), /not verified/);
  saves[1](false);
  await bFailed;
  await assert.rejects(usageCredentialIdentity(agent, root), /not verified/);
  assert.equal(invalidations, 2);

  const c = noteUsageCredentialChange(agent);
  saves[2](true);
  await c;
  assert.notEqual((await usageCredentialIdentity(agent, root)).scope, prior.scope);
});
