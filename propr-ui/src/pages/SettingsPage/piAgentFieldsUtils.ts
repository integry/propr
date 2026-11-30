import {
  PI_PROVIDERS,
  getPiLoginProviders,
  getPiProviderInfo,
  getPiProviderApiKeyEnv,
  isValidAgentLoginProvider,
} from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import { getModelDisplayName, humanizeModelId } from '../../utils/modelDisplay';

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

/**
 * The env vars a new agent saves under its selected credential setup. Pi's
 * provider keys are entered only for the API-key setup; with a login or an
 * existing config dir they are hidden, and if saved they would still reach the
 * container and override the selected credentials. Other variables stay, and
 * keys typed earlier are kept in the form, so switching back restores them.
 */
export function envVarsForCredentialSetup(
  agent: Pick<AgentConfig, 'type' | 'supportedModels' | 'defaultModel' | 'envVars'>,
  credentialSetup: 'login' | 'paste' | 'existing' | 'apiKey',
): Record<string, string> {
  const envVars = agent.envVars ?? {};
  if (agent.type !== 'pi' || credentialSetup === 'apiKey') return envVars;
  const dropped = new Set(providerKeyEnvNames('pi', agent));
  return Object.fromEntries(Object.entries(envVars).filter(([name]) => !dropped.has(name)));
}

const API_KEY_ENV_NAME = /_(API_KEY|TOKEN)$/;

/**
 * Whether a Pi model can authenticate with the entered keys: its provider's
 * catalog variable is set. A provider outside the catalog accepts any entered
 * key variable, since ProPR does not know which one Pi reads for it; a catalog
 * provider without a key variable (an account-only one) never does.
 */
export function piModelHasEnteredApiKey(modelId: string, envVars: Record<string, string> | undefined): boolean {
  const provider = getPiLoginProviders([modelId])[0];
  if (!provider) return false;
  const entered = (name: string) => Boolean(envVars?.[name]?.trim());
  if (!getPiProviderInfo(provider)) return Object.keys(envVars ?? {}).some(name => API_KEY_ENV_NAME.test(name) && entered(name));
  const keyEnv = getPiProviderApiKeyEnv(provider);
  return keyEnv !== undefined && entered(keyEnv);
}

/**
 * The default model a Pi agent set up with API keys saves: the chosen default
 * when its provider has an entered key, else the first selected model whose
 * provider has one. Undefined when no selected model can use the keys.
 */
export function piApiKeyDefaultModel(
  agent: Pick<AgentConfig, 'supportedModels' | 'defaultModel' | 'envVars'>,
): string | undefined {
  const candidates = agent.defaultModel ? [agent.defaultModel, ...agent.supportedModels] : agent.supportedModels;
  return candidates.find(model => agent.supportedModels.includes(model) && piModelHasEnteredApiKey(model, agent.envVars));
}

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

/**
 * Readable detail for a discovered model ref that its short name does not
 * cover: the vendor path and variant of e.g. an OpenRouter ref
 * (`qwen/qwen3-coder:free` → `Qwen / Qwen3 Coder Free`). Undefined for a bare
 * model name, whose short name already says it all.
 */
export function describePiDiscoveredModelRef(model: string): string | undefined {
  if (!/[/:]/.test(model)) return undefined;
  return model.split('/').filter(Boolean).map(segment => humanizeModelId(segment)).join(' / ');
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
    const label = getPiProviderInfo(model.provider)?.label ?? model.provider;
    const haystack = `${model.provider} ${label} ${model.model} ${model.name}`.toLowerCase();
    if (!terms.every(term => haystack.includes(term))) continue;
    groups.set(model.provider, [...(groups.get(model.provider) ?? []), model]);
  }
  return [...groups.entries()]
    .map(([provider, entries]) => ({ provider, label: getPiProviderInfo(provider)?.label ?? provider, models: entries }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Notices for configured or catalog Pi models whose provider the agent has no credentials for. */
export function piNeedsLoginNotices(catalog: readonly { id: string; credentialed: boolean }[] | undefined): Record<string, string> {
  return Object.fromEntries((catalog ?? []).filter(entry => !entry.credentialed).map(entry => [entry.id, 'needs login']));
}

export interface ModelDetail {
  /** Context window badge for a model the static catalog does not list. */
  contextWindow?: string;
  /** A warning badge, e.g. `needs login`. */
  notice?: string;
}

/** Per-model details from a discovery: Pi's context window and "needs login" for uncredentialed providers. */
export function piModelDetails(
  discovery: { models: readonly { id: string; contextWindowLabel: string }[]; catalog: readonly { id: string; credentialed: boolean }[] } | null | undefined,
): Record<string, ModelDetail> {
  const details: Record<string, ModelDetail> = {};
  for (const model of discovery?.models ?? []) if (model.contextWindowLabel) details[model.id] = { contextWindow: model.contextWindowLabel };
  for (const [id, notice] of Object.entries(piNeedsLoginNotices(discovery?.catalog))) details[id] = { ...details[id], notice };
  return details;
}
