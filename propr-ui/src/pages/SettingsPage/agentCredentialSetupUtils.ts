import { submittedDotSubagentDefaults, validateDotSubagentModel } from './dotSubagentDefaults';
import {
  DOT_MODEL_ID,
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

export type AgentFormData = Omit<AgentConfig, 'id'> & { id?: string };
export type CredentialSetup = 'login' | 'paste' | 'existing';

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
    { value: 'login', label: type === 'pi' ? 'Log in to a provider' : 'Log in to a new account' },
    ...(supportsPastedAgentCredentials(type) ? [{ value: 'paste' as const, label: 'Paste a key or token' }] : []),
    { value: 'existing', label: 'Use existing config' },
  ];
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
  allowEmptyModels = false,
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!formData.alias) errors.alias = 'Alias is required';
  else if (!/^[a-z0-9-]+$/.test(formData.alias)) {
    errors.alias = 'Alias must only contain lowercase letters, numbers, and hyphens';
  } else if (formData.alias !== originalAlias && existingAliases.includes(formData.alias)) {
    errors.alias = 'This alias is already in use';
  }
  if (formData.type !== 'dot' && !formData.configPath) errors.configPath = 'Config path is required';
  Object.assign(errors, validateDotSubagentModel(formData));
  if (!allowEmptyModels && formData.type !== 'dot' && formData.supportedModels.length === 0) errors.supportedModels = 'At least one model is required';
  return errors;
}

export function buildAgentConfig(formData: AgentFormData): AgentConfig {
  const primaryDotRoute = formData.type === 'dot' ? { supportedModels: [DOT_MODEL_ID], defaultModel: DOT_MODEL_ID } : undefined;
  const supportedModels = primaryDotRoute?.supportedModels ?? formData.supportedModels;
  const modelCustomLabels = Object.fromEntries(
    Object.entries(formData.modelCustomLabels || {})
      .map(([modelId, label]) => [modelId, label?.trim()])
      .filter(([modelId, label]) => label && supportedModels.includes(
        formData.type === 'antigravity' ? getAntigravityCompatibilityRoute(modelId)?.model ?? modelId : modelId,
      )),
  );
  const modelReasoningLevels = Object.fromEntries(
    Object.entries(formData.modelReasoningLevels || {})
      .filter(([modelId, level]) => level && supportedModels.includes(modelId)),
  );
  const envVars = Object.fromEntries(
    Object.entries(formData.envVars || {})
      .map(([key, value]) => [key, value?.trim()])
      .filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  const cliVersionType = formData.cliVersionType || 'default';
  return {
    ...formData,
    ...primaryDotRoute,
    id: formData.id || crypto.randomUUID(),
    dotSubagentDefaults: submittedDotSubagentDefaults(formData),
    modelCustomLabels: Object.keys(modelCustomLabels).length > 0 ? modelCustomLabels : undefined,
    modelReasoningLevels: Object.keys(modelReasoningLevels).length > 0 ? modelReasoningLevels : undefined,
    envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
    cliVersionType: formData.type === 'dot' ? undefined : cliVersionType,
    cliVersionResolved: formData.type === 'dot' ? undefined : formData.cliVersionResolved,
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
