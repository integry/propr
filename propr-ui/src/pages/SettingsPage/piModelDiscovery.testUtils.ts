import { getManagedAgentConfigPath } from '@propr/shared';
import type { PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';

export const piAgent = {
  id: 'pi-1', type: 'pi' as const, alias: 'pi', enabled: true, dockerImage: 'propr/agent:test',
  configPath: getManagedAgentConfigPath('pi-1', 'pi'),
  supportedModels: ['pi-openai-codex/gpt-6.2-astra', 'pi-anthropic/claude-sonnet-5-5'],
  defaultModel: 'pi-openai-codex/gpt-6.2-astra',
};

export const entry = (provider: string, model: string, shortName: string, contextWindowLabel: string, inCatalog = false) => ({
  id: `pi-${provider}/${model}`, provider, model, name: `Pi ${shortName}`, shortName, contextWindowLabel,
  thinking: true, images: provider !== 'openrouter', githubLabel: `llm-pi~pi-${provider}/${model}`, inCatalog,
});

export const discovery: PiModelDiscoveryResult = {
  agentId: 'pi-1',
  models: [
    entry('openai-codex', 'gpt-6-luna', 'GPT 6 Luna', '272K'),
    entry('openai-codex', 'gpt-6.2-astra', 'GPT-6.2 Astra', '1.05M', true),
    entry('openrouter', 'qwen/qwen3-coder', 'Qwen3 Coder', '262K'),
    entry('openrouter', 'mistralai/mistral-medium-3-5', 'Mistral Medium 3.5', '262K', true),
  ],
  providers: ['openai-codex', 'openrouter'],
  providerEnvKeys: {},
  catalog: [
    { id: 'pi-anthropic/claude-opus-5-5', provider: 'anthropic', credentialed: false },
    { id: 'pi-anthropic/claude-sonnet-5-5', provider: 'anthropic', credentialed: false },
    { id: 'pi-openai-codex/gpt-6.2-astra', provider: 'openai-codex', credentialed: true },
    { id: 'pi-google/gemini-4-argon', provider: 'google', credentialed: false },
    { id: 'pi-openrouter/mistralai/mistral-medium-3-5', provider: 'openrouter', credentialed: true },
  ],
  discoveredAt: '2026-11-28T00:00:00.000Z',
  expiresAt: '2026-11-28T00:05:00.000Z',
  cached: false,
};

export const argon = entry('google', 'gemini-4-argon', 'Gemini 4 Argon', '1M', true);
export const googleDiscovery: PiModelDiscoveryResult = {
  ...discovery,
  models: [argon, entry('google', 'gemini-custom', 'Gemini Custom', '1M'), ...discovery.models],
  providers: ['google', ...discovery.providers],
  providerEnvKeys: { google: { names: ['GEMINI_API_KEY'] } },
  catalog: discovery.catalog.map(model => model.provider === 'google' ? { ...model, credentialed: true } : model),
};
export const keyedAgent = {
  ...piAgent,
  supportedModels: [argon.id, piAgent.defaultModel],
  envVars: { GEMINI_API_KEY: 'test-saved-key' },
};
