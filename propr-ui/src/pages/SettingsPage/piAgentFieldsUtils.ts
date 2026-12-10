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

function getPiProviderEnvKeys(result: PiModelDiscoveryResult | null | undefined, provider: string) {
  const keys = result?.providerEnvKeys;
  return keys && Object.prototype.hasOwnProperty.call(keys, provider) ? keys[provider] : undefined;
}

export function isPiModelReady(
  modelId: string | undefined,
  envVars: Record<string, string> | undefined,
  savedEnvVars: Record<string, string> | undefined,
  discovery?: PiModelDiscoveryResult | null,
): boolean {
  const provider = modelId && piModelProvider(modelId);
  if (!provider) return false;
  const discovered = discovery?.providers.includes(provider) ?? false;
  const savedKeys = getPiProviderEnvKeys(discovery, provider);
  const hasKey = (name: string) => Boolean(envVars?.[name]?.trim());
  if (savedKeys?.requireAll) return discovered && savedKeys.names.every(hasKey);
  const keyName = getPiProviderApiKeyEnv(provider);
  if (keyName) {
    const draftKey = envVars?.[keyName]?.trim();
    if (draftKey && draftKey !== savedEnvVars?.[keyName]?.trim()) return true;
  }
  return discovered && (!savedKeys || savedKeys.names.some(hasKey));
}

export interface DefaultModelContext {
  agent: AgentConfig | null;
  discovery: PiModelDiscoveryResult | null;
  explicitDefault?: string;
}

/** The agent's saved default when it is still enabled, treated like a default the user chose until it is unchecked. */
export function savedDefaultChoice(agent: AgentConfig | null): string | undefined {
  const saved = agent?.defaultModel;
  return saved && agent.supportedModels.includes(saved) ? saved : undefined;
}

/**
 * The default model after the enabled models or provider keys change. An enabled default is kept;
 * otherwise the first enabled model is used. On Pi, a default the user chose (`explicitDefault`,
 * which starts as the saved default) stays selected even while its provider isn't ready, so the
 * credentials error shows until the key is restored or another default is chosen. A default the form
 * picked automatically gives way to the first enabled model whose provider is ready.
 */
export function resolveDefaultModel(
  formData: AgentFormData,
  supportedModels: string[],
  { agent, discovery, explicitDefault }: DefaultModelContext,
): string | undefined {
  const { defaultModel, envVars, type } = formData;
  const current = defaultModel && supportedModels.includes(defaultModel) ? defaultModel : undefined;
  if (type !== 'pi') return current ?? supportedModels[0];
  const isReady = (id: string) => isPiModelReady(id, envVars, agent?.envVars, discovery);
  if (current && (current === explicitDefault || isReady(current))) return current;
  return supportedModels.find(isReady) ?? current ?? supportedModels[0];
}

const PI_DEFAULT_CREDENTIALS_ERROR = 'Select a default model from a provider with credentials.';

function getPiDefaultModelError(
  formData: AgentFormData,
  agent: AgentConfig | null,
  discovery: PiModelDiscoveryResult | null,
  removedKeys: string[],
) {
  const { defaultModel, envVars, supportedModels } = formData;
  if ((!supportedModels.length && !defaultModel) || isPiModelReady(defaultModel, envVars, agent?.envVars, discovery)) return;
  // An unchanged saved Pi default can be kept while credentials are unconfirmed.
  if (!defaultModel || agent?.type !== 'pi' || defaultModel !== agent.defaultModel) return PI_DEFAULT_CREDENTIALS_ERROR;
  if (!discovery && removedKeys.length) return PI_DEFAULT_CREDENTIALS_ERROR;

  const provider = piModelProvider(defaultModel);
  if (!provider) return;
  const keyName = getPiProviderApiKeyEnv(provider);
  if (getPiProviderEnvKeys(discovery, provider) || (keyName && removedKeys.includes(keyName))) {
    return PI_DEFAULT_CREDENTIALS_ERROR;
  }
}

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
  const removedKeys = pi ? piApiKeyEnvNames([], undefined, agent?.envVars ?? {})
    .filter(name => agent?.envVars?.[name]?.trim() && !formData.envVars?.[name]?.trim()) : [];
  // An older server may list providers without reporting the source of their credentials.
  const discovery = agentId && result?.agentId === agentId && (result.providerEnvKeys || !removedKeys.length)
    ? result : null;
  const waitingForKeyEvidence = !discovery && removedKeys.length > 0;
  const defaultModelError = pi ? getPiDefaultModelError(formData, agent, discovery, removedKeys) : undefined;
  const modelErrors = !defaultModelError && errors.supportedModels === PI_DEFAULT_CREDENTIALS_ERROR
    ? { ...errors, supportedModels: '' }
    : errors;
  return { agentId, discovery, waitingForKeyEvidence, defaultModelError, modelErrors };
}

export function updatePiApiKey(formData: AgentFormData, name: string, value: string, context: DefaultModelContext): AgentFormData {
  const next = { ...formData, envVars: { ...formData.envVars, [name]: value } };
  const { defaultModel } = formData;
  if (defaultModel && defaultModel === context.explicitDefault) return next;
  return { ...next, defaultModel: resolveDefaultModel(next, next.supportedModels, context) };
}
