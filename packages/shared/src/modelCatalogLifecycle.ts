import type { AgentType } from './modelDefinitions.js';

// Legacy models remain selectable; retired models are not catalog entries.
const LEGACY_MODEL_IDS: Partial<Record<AgentType, ReadonlySet<string>>> = {
  claude: new Set([
    'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8',
    'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
    'claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001',
  ]),
  codex: new Set([
    'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol',
    'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.4-mini', 'gpt-5.4-nano',
    'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2', 'gpt-5-mini', 'gpt-5-nano',
  ]),
  vibe: new Set(['zai-glm-5-3']),
  pi: new Set(['pi-anthropic/claude-opus-5-5', 'pi-anthropic/claude-sonnet-5-5', 'pi-openai-codex/gpt-6.2-astra']),
};

export const isLegacyCatalogModel = (agentType: AgentType, modelId: string) =>
  LEGACY_MODEL_IDS[agentType]?.has(modelId) ?? false;
