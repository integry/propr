import {
  getManagedAgentConfigPath,
  getAntigravityCompatibilityRoute,
  isAgentLoginSupported,
  supportsPastedAgentCredentials,
  type ReasoningLevel,
} from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import {
  AGENT_DEFAULTS,
  type AgentType,
} from '../../config/modelDefinitions';
import { piApiKeyDefaultModel } from './piAgentFieldsUtils';

export type AgentFormData = Omit<AgentConfig, 'id'> & { id?: string };
/**
 * paste: a pasted key or token written to the agent's credential store;
 * apiKey: provider API keys in the agent's environment variables (Pi).
 */
export type CredentialSetup = 'login' | 'paste' | 'existing' | 'apiKey';

/** The pasted-credential section shows on every edit and on a new agent set up by pasting. */
export function showsPastedCredentials(type: AgentType, isEditing: boolean, credentialSetup: CredentialSetup): boolean {
  return supportsPastedAgentCredentials(type) && (isEditing || credentialSetup === 'paste');
}

/** Stored credentials belong to the saved agent only while its type is unchanged. */
export function storedCredentialAgentId(agent: AgentConfig | null, type: AgentType): string | undefined {
  return agent && agent.type === type ? agent.id : undefined;
}

/** Credential setups a new agent of this type can choose. */
export function credentialSetupOptions(type: AgentType): { value: CredentialSetup; label: string }[] {
  if (!isAgentLoginSupported(type)) return [];
  return [
    { value: 'login', label: 'Log in to a new account' },
    ...(supportsPastedAgentCredentials(type) ? [{ value: 'paste' as const, label: 'Paste a key or token' }] : []),
    { value: 'existing', label: 'Use existing config' },
    ...(type === 'pi' ? [{ value: 'apiKey' as const, label: 'Use API keys' }] : []),
  ];
}

/** Pi reads provider keys from `<NAME>_API_KEY`-style variables. */
export function hasProviderApiKey(envVars: Record<string, string> | undefined): boolean {
  return Object.entries(envVars || {}).some(([name, value]) => /_(API_KEY|TOKEN)$/.test(name) && Boolean(value?.trim()));
}

export function updateModelReasoningLevel(
  formData: AgentFormData,
  modelId: string,
  level: ReasoningLevel | '',
): AgentFormData {
  const modelReasoningLevels = { ...formData.modelReasoningLevels };
  if (level) modelReasoningLevels[modelId] = level;
  else delete modelReasoningLevels[modelId];
  return { ...formData, modelReasoningLevels };
}

export function validateAgentFormData(
  formData: AgentFormData,
  existingAliases: string[],
  originalAlias?: string,
  credentialSetup?: CredentialSetup,
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!formData.alias) errors.alias = 'Alias is required';
  else if (!/^[a-z0-9-]+$/.test(formData.alias)) {
    errors.alias = 'Alias must only contain lowercase letters, numbers, and hyphens';
  } else if (formData.alias !== originalAlias && existingAliases.includes(formData.alias)) {
    errors.alias = 'This alias is already in use';
  }
  if (!formData.configPath) errors.configPath = 'Config path is required';
  if (formData.supportedModels.length === 0) errors.supportedModels = 'At least one model is required';
  if (credentialSetup === 'apiKey' && !hasProviderApiKey(formData.envVars)) {
    errors.apiKeys = 'Enter an API key for at least one provider';
  } else if (credentialSetup === 'apiKey' && formData.type === 'pi' && formData.supportedModels.length > 0
    && !piApiKeyDefaultModel(formData)) {
    // The saved default model must be one the entered keys can authenticate.
    errors.apiKeys = 'Enter the API key of a selected model’s provider, or add a model for a provider whose key you entered';
  }
  return errors;
}

/**
 * The form a new agent saves under its credential setup. With API keys, a Pi
 * agent's default model is one whose provider has an entered key (see
 * {@link piApiKeyDefaultModel}), so its first task and health check use them.
 */
export function formDataForNewAgentCredentialSetup(
  formData: AgentFormData,
  credentialSetup: CredentialSetup,
  envVars: Record<string, string>,
): AgentFormData {
  const next = { ...formData, envVars };
  if (credentialSetup !== 'apiKey' || formData.type !== 'pi') return next;
  return { ...next, defaultModel: piApiKeyDefaultModel(next) ?? next.defaultModel };
}

export function buildAgentConfig(formData: AgentFormData): AgentConfig {
  const modelCustomLabels = Object.fromEntries(
    Object.entries(formData.modelCustomLabels || {})
      .map(([modelId, label]) => [modelId, label?.trim()])
      .filter(([modelId, label]) => label && formData.supportedModels.includes(
        formData.type === 'antigravity' ? getAntigravityCompatibilityRoute(modelId)?.model ?? modelId : modelId,
      )),
  );
  const modelReasoningLevels = Object.fromEntries(
    Object.entries(formData.modelReasoningLevels || {})
      .filter(([modelId, level]) => level && formData.supportedModels.includes(modelId)),
  );
  const envVars = Object.fromEntries(
    Object.entries(formData.envVars || {})
      .map(([key, value]) => [key, value?.trim()])
      .filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  const cliVersionType = formData.cliVersionType || 'default';
  return {
    ...formData,
    id: formData.id || crypto.randomUUID(),
    modelCustomLabels: Object.keys(modelCustomLabels).length > 0 ? modelCustomLabels : undefined,
    modelReasoningLevels: Object.keys(modelReasoningLevels).length > 0 ? modelReasoningLevels : undefined,
    envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
    cliVersionType,
    cliVersion: cliVersionType === 'default' ? undefined : formData.cliVersion,
  };
}

export function createNewAgentFormData(): AgentFormData {
  const id = crypto.randomUUID();
  return {
    id,
    type: 'claude',
    alias: AGENT_DEFAULTS.claude.defaultAlias,
    enabled: true,
    dockerImage: AGENT_DEFAULTS.claude.dockerImage,
    configPath: getManagedAgentConfigPath(id, 'claude'),
    supportedModels: AGENT_DEFAULTS.claude.defaultModels,
    defaultModel: AGENT_DEFAULTS.claude.defaultModels[0],
    modelCustomLabels: {},
    modelReasoningLevels: {},
    envVars: {},
    cliVersionType: 'default',
    cliVersion: undefined,
    cliVersionResolved: AGENT_DEFAULTS.claude.defaultCliVersion,
  };
}

export function shouldLoginAfterSave(
  isEditing: boolean,
  credentialSetup: CredentialSetup,
  type: AgentType,
): boolean {
  return !isEditing
    && credentialSetup === 'login'
    && isAgentLoginSupported(type);
}

export function getAgentSubmitLabel(
  saving: boolean,
  isEditing: boolean,
  credentialSetup: CredentialSetup,
  type: AgentType,
): string {
  if (saving) return 'Saving…';
  if (isEditing) return 'Save Changes';
  return shouldLoginAfterSave(false, credentialSetup, type)
    ? 'Add Agent & Log In'
    : 'Add Agent';
}
