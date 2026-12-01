import {
  PI_PROVIDERS,
  getPiLoginProviders,
  getPiProviderInfo,
  getPiProviderApiKeyEnv,
  isValidAgentLoginProvider,
} from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import type { PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { getModelDisplayName, humanizeModelId } from '../../utils/modelDisplay';
import { storedCredentialAgentId, type AgentFormData } from './agentCredentialSetupUtils';

/** `pi-<provider>/<model>`, or undefined when either part is unusable. */
export function buildPiModelId(provider: string, model: string): string | undefined {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = model.trim().replace(/^\/+/, '');
  if (!isValidAgentLoginProvider(normalizedProvider) || !normalizedModel || /\s/.test(normalizedModel)) return undefined;
  return `pi-${normalizedProvider}/${normalizedModel}`;
}

/** API key variables for the providers the selected models use, plus keys already set. */
export function piApiKeyEnvNames(supportedModels: string[], defaultModel: string | undefined, envVars: Record<string, string>): string[] {
  const names = getPiLoginProviders(supportedModels, defaultModel)
    .map(provider => getPiProviderApiKeyEnv(provider))
    .filter((name): name is string => Boolean(name));
  for (const name of Object.keys(envVars)) {
    if (API_KEY_ENV_NAME.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Provider-key variables only a type's own fields show (Pi's API keys, Vibe's
 * Mistral key). The modal has no generic env-var editor, so these are dropped
 * when the agent changes type: kept, they would stay saved but invisible, and
 * e.g. an ANTHROPIC_API_KEY would make Claude Code bill that key instead of the login.
 */
export function providerKeyEnvNames(
  type: AgentConfig['type'],
  agent: Pick<AgentConfig, 'supportedModels' | 'defaultModel' | 'envVars'>,
): string[] {
  if (type === 'pi') return piApiKeyEnvNames(agent.supportedModels, agent.defaultModel, agent.envVars ?? {});
  if (type === 'vibe') return ['MISTRAL_API_KEY'];
  return [];
}

/** The env vars left after a type change from `previousType`. */
export function envVarsAfterTypeChange(
  previousType: AgentConfig['type'],
  agent: Pick<AgentConfig, 'supportedModels' | 'defaultModel' | 'envVars'>,
): Record<string, string> {
  const dropped = new Set(providerKeyEnvNames(previousType, agent));
  return Object.fromEntries(Object.entries(agent.envVars ?? {}).filter(([name]) => !dropped.has(name)));
}

const API_KEY_ENV_NAME = /_(API_KEY|TOKEN)$/;

/** Providers the agent's models use first, then the rest of the catalog. */
export function piLoginProviderChoices(agent: Pick<AgentConfig, 'supportedModels' | 'defaultModel'>): string[] {
  const fromModels = getPiLoginProviders(agent.supportedModels, agent.defaultModel);
  return [...fromModels, ...PI_PROVIDERS.map(provider => provider.id).filter(id => !fromModels.includes(id))];
}

export function piProviderLabel(provider: string): string {
  return getPiProviderInfo(provider)?.label ?? humanizeModelId(provider);
}

/**
 * A readable description of a `pi-<provider>/<model>` id: the model's
 * catalog or humanized name and the provider's label, never the raw id.
 */
export function describePiModel(modelId: string): string {
  const match = /^pi-([^/]+)\/(.+)$/.exec(modelId);
  if (!match) return getModelDisplayName(modelId);
  const [, provider, model] = match;
  return `${getModelDisplayName(model)} via ${piProviderLabel(provider)}`;
}

export interface PiDiscoveredProviderGroup<T extends { provider: string; id: string; model: string; name: string }> {
  provider: string;
  label: string;
  models: T[];
}

/**
 * Discovered models grouped by provider (catalog label first, then Pi's id),
 * filtered by a case-insensitive search over the provider, model id and name.
 */
export function groupPiDiscoveredModels<T extends { provider: string; id: string; model: string; name: string }>(
  models: readonly T[],
  query: string,
): PiDiscoveredProviderGroup<T>[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, T[]>();
  for (const model of models) {
    const label = piProviderLabel(model.provider);
    const haystack = `${model.provider} ${label} ${model.model} ${model.name}`.toLowerCase();
    if (!terms.every(term => haystack.includes(term))) continue;
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups.entries()]
    .map(([provider, entries]) => ({ provider, label: piProviderLabel(provider), models: entries }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function piModelProvider(modelId: string): string | undefined {
  return getPiLoginProviders([modelId])[0];
}

export function isPiModelReady(
  modelId: string | undefined,
  envVars: Record<string, string> | undefined,
  discoveredProviders: readonly string[] = [],
): boolean {
  const provider = modelId && piModelProvider(modelId);
  if (!provider) return false;
  const keyName = getPiProviderApiKeyEnv(provider);
  return discoveredProviders.includes(provider) || Boolean(keyName && envVars?.[keyName]?.trim());
}

const PI_DEFAULT_CREDENTIALS_ERROR = 'Select a default model from a provider with credentials.';

export function getPiDiscoveryFormState(
  formData: AgentFormData,
  agent: AgentConfig | null,
  result: PiModelDiscoveryResult | null,
  errors: Record<string, string>,
) {
  const pi = formData.type === 'pi';
  const agentId = pi && formData.configPath === agent?.configPath
    ? storedCredentialAgentId(agent, 'pi')
    : undefined;
  const discovery = result?.agentId === agentId ? result : null;
  const { defaultModel, envVars, supportedModels } = formData;
  const defaultReady = pi && isPiModelReady(defaultModel, envVars, discovery?.providers);
  const defaultModelError = pi && discovery && supportedModels.length > 0
    && (!defaultModel || (!defaultReady && defaultModel !== agent?.defaultModel))
    ? PI_DEFAULT_CREDENTIALS_ERROR
    : undefined;
  const modelErrors = defaultReady && errors.supportedModels === PI_DEFAULT_CREDENTIALS_ERROR
    ? { ...errors, supportedModels: '' }
    : errors;
  return { agentId, discovery, defaultModelError, modelErrors };
}

export function updatePiApiKey(
  formData: AgentFormData,
  name: string,
  value: string,
  discoveredProviders?: readonly string[],
): AgentFormData {
  const envVars = { ...formData.envVars, [name]: value };
  const defaultModel = formData.defaultModel
    ?? formData.supportedModels.find(id => isPiModelReady(id, envVars, discoveredProviders));
  return { ...formData, envVars, defaultModel };
}
