import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { DOT_MODEL_ID } from '@propr/shared';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';

const dot = { id: 'dot-fixture', type: 'dot', alias: 'dot', enabled: false,
  configPath: '', dockerImage: '', supportedModels: [DOT_MODEL_ID], defaultModel: DOT_MODEL_ID };

after(async () => {
  const { db } = await import('@propr/core');
  await db.destroy();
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
