import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection, shutdownQueue, type AgentConfig } from '@propr/core';
import { createAgentHealthCheck } from '../services/agentHealthCheck.js';

const config: AgentConfig = {
  id: 'codex', type: 'codex', alias: 'codex', enabled: true,
  configPath: '~/.codex', dockerImage: 'propr/agent:test',
  supportedModels: ['gpt-6-astra', 'gpt-6-luna'], defaultModel: 'gpt-6-astra',
};

after(async () => { await shutdownQueue(); await closeConnection(); });

test('Dot health distinguishes setup states without implying remote liveness or sending a probe', async () => {
  for (const [setup, status, guidance] of [
    ['worker_not_configured', 'error', 'PROPR_DOT_WORKERS'],
    ['repository_not_configured', 'error', 'Enable a repository'],
    ['unavailable', 'error', 'Could not check'],
    ['configured', 'ready', 'has not verified a live worker connection'],
  ] as const) {
    const check = createAgentHealthCheck({
      loadAgents: async () => [{ ...config, type: 'dot', supportedModels: ['dot-gpt-6.3-astra'] }],
      readDotWorkerSetupStatus: async () => setup,
      createAgent: () => { throw new Error('Dot setup must not execute a probe'); },
    });
    const result = await check(config.id, true);
    assert.equal(result?.dotSetupStatus, setup);
    assert.equal(result?.status, status);
    assert.ok((result?.error || result?.detail || '').includes(guidance), JSON.stringify(result));
  }
});

test('Dot health adds checklist statuses without converting registration into a live connection claim', async () => {
  const checks = { mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'not_verified' } as const;
  const check = createAgentHealthCheck({
    loadAgents: async () => [{ ...config, type: 'dot' }],
    readDotSetup: async () => ({ dotSetupStatus: 'configured', dotSetupChecks: checks }),
    createAgent: () => { throw new Error('Dot setup must not trigger a provider probe'); },
  });
  const result = await check(config.id, true);
  assert.deepEqual(result?.dotSetupChecks, checks);
  assert.equal(result?.dotSetupStatus, 'configured');
  assert.match(result?.detail ?? '', /has not verified a live worker connection/);
  const disabled = createAgentHealthCheck({
    loadAgents: async () => [{ ...config, type: 'dot', enabled: false }],
    readDotSetup: async () => ({ dotSetupStatus: 'configured', dotSetupChecks: checks }),
    createAgent: () => { throw new Error('Disabled Dot must not execute a probe either'); },
  });
  assert.deepEqual(await disabled(config.id), { agentId: config.id, status: 'disabled', dotSetupChecks: checks });
});
