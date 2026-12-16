import { describe, expect, it, vi } from 'vitest';
import { DOT_MODEL_ID } from '@propr/shared';
import { prepareAgentsUpdate } from '../routes/configRoutesAgentsPreparation.js';

const dot = { id: 'dot-fixture', type: 'dot', alias: 'dot', enabled: false,
  configPath: '', dockerImage: '', supportedModels: [DOT_MODEL_ID], defaultModel: DOT_MODEL_ID };

describe('Dot agent configuration', () => {
  it('keeps an explicit disabled Dot agent without using CLI or image preparation', async () => {
    const deps = { resolveVersion: vi.fn(), computeContentHash: vi.fn(), generateAgentBundleImageTag: vi.fn() };
    expect(await prepareAgentsUpdate([dot], deps)).toEqual({ processedAgents: [dot] });
    for (const fn of Object.values(deps)) expect(fn).not.toHaveBeenCalled();
  });

  it.each([{ runtime: 'docker' }, { configPath: '~/.codex' }, { cliVersionType: 'default' },
    { envVars: { TEST_ONLY: 'fixture' } }, { supportedModels: ['gpt-6.3-astra'] }])(
    'rejects incompatible Dot fields %j', async (override) => {
      expect(await prepareAgentsUpdate([{ ...dot, ...override }])).toMatchObject({ status: 400 });
    },
  );
});
