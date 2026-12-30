import { reservedAccountAlias } from '@propr/shared';
import { accountGroupLabel, savedSelectionLabel } from '../../utils/accountGroupLabel';
import { formatModelName } from '../../utils/modelDisplay';
import { describePiModel } from './piAgentFieldsUtils';
import { AgentConfig } from '../../api/proprApi';
import type { InstanceCatalogAgent } from '@propr/shared';
import {
  AgentType,
  AGENT_MODELS,
  MODEL_INFO_MAP,
  ModelInfo,
  buildDynamicLlmLabel,
  MAX_GITHUB_LABEL_LENGTH,
} from '../../config/modelDefinitions';

export interface ModelOption {
  value: string;
  label: string;
  enabled: boolean;
  isRecommended?: boolean;
}

export interface AgentOption {
  value: string;
  label: string;
  isRecommended: boolean;
}

// Models recommended for summarization (cost-effective options)
const RECOMMENDED_SUMMARIZATION_ALIASES = ['haiku55', 'gpt56-luna', 'hydrogen', 'big-pickle'];

// Models recommended for context analysis (fast, cost-effective options)
const RECOMMENDED_CONTEXT_ANALYSIS_ALIASES = ['haiku55', 'gpt56-luna', 'hydrogen', 'big-pickle'];

// Models recommended for plan generation (high capability options)
const RECOMMENDED_PLAN_GENERATION_ALIASES = ['opus56', 'fable52', 'sonnet56', 'astra', 'hydrogen', 'argon', 'mistral'];

// Models recommended for implementation (high capability options)
const RECOMMENDED_IMPLEMENTATION_ALIASES = ['claude'];

// Models recommended for PR review (high capability options)
const RECOMMENDED_PR_REVIEW_ALIASES = ['opus56', 'fable52', 'sonnet56', 'astra', 'hydrogen', 'argon', 'mistral'];

function formatFallbackModelName(modelId: string): string {
  const gptMatch = modelId.match(/^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i);
  if (!gptMatch) return formatModelName(modelId);
  const suffix = gptMatch[2]
    ? ` ${gptMatch[2].split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')}`
    : '';
  return `GPT-${gptMatch[1]}${suffix}`;
}

export function getModelLabel(agentAlias: string, modelId: string): string {
  const info = MODEL_INFO_MAP[modelId];
  return `${agentAlias} - ${info?.name || formatFallbackModelName(modelId)}`;
}

export function getModelGithubLabel(agentType: AgentType, agentAlias: string, model: ModelInfo): string {
  const effectiveAlias = agentAlias || agentType;
  const dynamicPrefix = `llm-${agentType}~`;
  if (model.githubLabel.startsWith(dynamicPrefix)) {
    return buildDynamicLlmLabel(effectiveAlias, model.id);
  }

  const staticPrefix = `llm-${agentType}-`;
  if (model.githubLabel.startsWith(staticPrefix)) {
    const staticLabel = `llm-${effectiveAlias}-${model.githubLabel.slice(staticPrefix.length)}`;
    return staticLabel.length <= MAX_GITHUB_LABEL_LENGTH
      ? staticLabel
      : buildDynamicLlmLabel(effectiveAlias, model.id);
  }

  return model.githubLabel;
}

function isRecommendedFor(modelId: string, aliases: string[]): boolean {
  const info = MODEL_INFO_MAP[modelId];
  return !!info && aliases.includes(info.shortAlias);
}

export type ModelSelectionAgent = Pick<AgentConfig, 'alias' | 'enabled' | 'supportedModels'>
  | InstanceCatalogAgent;

function buildSortedModelOptions(agents: ModelSelectionAgent[], recommendedAliases: string[]): ModelOption[] {
  return agents.flatMap(agent =>
    agent.supportedModels.map(model => ({
      value: `${agent.alias}:${model}`,
      label: getModelLabel(accountGroupLabel(agent) ?? agent.alias, model),
      enabled: agent.enabled,
      isRecommended: isRecommendedFor(model, recommendedAliases)
    }))
  ).sort((a, b) => {
    if (a.isRecommended && !b.isRecommended) return -1;
    if (!a.isRecommended && b.isRecommended) return 1;
    return 0;
  });
}

export function buildAllModelOptions(agents: ModelSelectionAgent[]): ModelOption[] {
  return agents.flatMap(agent =>
    agent.supportedModels.map(model => ({
      value: `${agent.alias}:${model}`,
      label: getModelLabel(accountGroupLabel(agent) ?? agent.alias, model),
      enabled: agent.enabled
    }))
  );
}

export function buildSummarizationOptions(enabledAgents: ModelSelectionAgent[]): ModelOption[] {
  return buildSortedModelOptions(enabledAgents, RECOMMENDED_SUMMARIZATION_ALIASES);
}

export function buildContextAnalysisOptions(enabledAgents: ModelSelectionAgent[]): ModelOption[] {
  return buildSortedModelOptions(enabledAgents, RECOMMENDED_CONTEXT_ANALYSIS_ALIASES);
}

export function buildPlanGenerationOptions(enabledAgents: ModelSelectionAgent[]): ModelOption[] {
  return buildSortedModelOptions(enabledAgents, RECOMMENDED_PLAN_GENERATION_ALIASES);
}

export function buildPrReviewOptions(enabledAgents: ModelSelectionAgent[]): ModelOption[] {
  return buildSortedModelOptions(enabledAgents, RECOMMENDED_PR_REVIEW_ALIASES);
}

function toTitleCase(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(part => {
      const upper = part.toUpperCase();
      if (upper === 'GPT') return 'GPT';
      if (upper === 'OPENAI') return 'OpenAI';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function buildSyntheticGithubLabel(agentType: AgentType, modelId: string): string {
  // Dynamic models (OpenCode, Pi discovery) use the `llm-<agent>~<model>` label resolveLlmLabel routes back.
  if (agentType === 'opencode' || agentType === 'pi') return buildDynamicLlmLabel(agentType, modelId);
  return `llm-${agentType}-${modelId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
}

function buildSyntheticModel(agentType: AgentType, modelId: string): ModelInfo {
  const piModel = agentType === 'pi' ? /^pi-([^/]+)\/(.+)$/.exec(modelId) : null;
  if (piModel) {
    // `pi-<provider>/<model>`: the model's readable name, the provider as Pi names it.
    const leaf = piModel[2].slice(piModel[2].lastIndexOf('/') + 1);
    return {
      id: modelId,
      name: describePiModel(modelId),
      shortName: formatModelName(leaf),
      shortAlias: leaf.toLowerCase().replace(/[^a-z0-9-]+/g, ''),
      githubLabel: buildSyntheticGithubLabel(agentType, modelId),
      contextWindow: '',
      maxTokens: 0,
      openRouterId: piModel[1] === 'openrouter' ? piModel[2] : '',
    };
  }
  const providerSeparator = modelId.includes('/') ? '/' : modelId.includes(':') ? ':' : '';
  const [provider, rawName] = providerSeparator ? modelId.split(providerSeparator, 2) : ['', modelId];
  const shortAlias = (rawName || modelId).toLowerCase().replace(/[^a-z0-9-]+/g, '');
  const providerPrefix = provider ? `${toTitleCase(provider)} ` : '';

  return {
    id: modelId,
    name: `${providerPrefix}${formatModelName(rawName || modelId)}`,
    shortName: formatModelName(rawName || modelId),
    shortAlias,
    githubLabel: buildSyntheticGithubLabel(agentType, modelId),
    contextWindow: '',
    maxTokens: 0,
    openRouterId: modelId,
  };
}

export function buildSelectableModels(agentType: AgentType, modelIds: string[], includeCatalog = true): ModelInfo[] {
  const staticModels = includeCatalog ? AGENT_MODELS[agentType] || [] : [];
  const modelMap = new Map<string, ModelInfo>();
  for (const model of staticModels) modelMap.set(model.id, model);
  for (const modelId of modelIds) {
    if (!modelMap.has(modelId)) {
      modelMap.set(modelId, MODEL_INFO_MAP[modelId] || buildSyntheticModel(agentType, modelId));
    }
  }
  return Array.from(modelMap.values());
}

/** The rows and the bulk-selection action must operate on the same inventory. */
export function buildStandardSelectableModels(
  agentType: AgentType,
  availableModelIds: readonly string[],
  supportedModels: readonly string[],
  defaultModel?: string,
  installed?: readonly ModelInfo[],
): ModelInfo[] {
  const ids = [...availableModelIds, ...supportedModels, ...(defaultModel ? [defaultModel] : [])];
  if (!installed) return buildSelectableModels(agentType, ids);
  const merged = new Map(installed.map(row => [row.id, row]));
  for (const row of buildSelectableModels(agentType, ids, false)) {
    if (!merged.has(row.id)) merged.set(row.id, row);
  }
  return [...merged.values()];
}

/** A draft edited before version evidence arrived must be rechecked at save time. */
export function incompatibleDraftModel(
  inventory: readonly ModelInfo[], selected: readonly string[], targetDefault: string | undefined,
  original: AgentConfig | null, blocked: (row: ModelInfo) => boolean,
): ModelInfo | undefined {
  return inventory.find(row => blocked(row) && (
    (selected.includes(row.id) && !original?.supportedModels.includes(row.id))
    || (targetDefault === row.id && original?.defaultModel !== row.id)
  ));
}

export function buildImplementationAgentOptions(enabledAgents: ModelSelectionAgent[]): AgentOption[] {
  return enabledAgents.map(agent => ({
    value: agent.alias,
    label: accountGroupLabel(agent) ?? agent.alias,
    isRecommended: !accountGroupLabel(agent) && RECOMMENDED_IMPLEMENTATION_ALIASES.some(alias =>
      agent.alias.toLowerCase().includes(alias.toLowerCase())
    )
  })).sort((a, b) => {
    if (a.isRecommended && !b.isRecommended) return -1;
    if (!a.isRecommended && b.isRecommended) return 1;
    return 0;
  });
}

export function buildFallbackSummarizationOptions(
  options: ReturnType<typeof buildSummarizationOptions>,
  allOptions: ReturnType<typeof buildSummarizationOptions>,
  fallbackValue: string,
  catalogOptions: ReturnType<typeof buildAllModelOptions>
): ReturnType<typeof buildSummarizationOptions> {
  if (!fallbackValue || options.some(opt => opt.value === fallbackValue)) return options;
  const unavailableGroup = reservedAccountAlias(fallbackValue.split(':')[0]);
  const selectedOption = allOptions.find(opt => opt.value === fallbackValue) || {
    value: fallbackValue,
    label: (catalogOptions.find(opt => opt.value === fallbackValue)?.label ?? savedSelectionLabel(fallbackValue)) + (unavailableGroup ? " (unavailable)" : ""),
    enabled: !unavailableGroup
  };
  return [selectedOption, ...options];
}
