import {
  getManagedAgentConfigPath,
  getAntigravityCompatibilityRoute, PI_PROVIDERS,
  isAgentLoginSupported, isManagedAgentConfigPath,
  supportsPastedAgentCredentials,
  type AgentExecutionRuntimeCapability,
  type ReasoningLevel,
} from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import {
  AGENT_DEFAULTS,
  type AgentType,
} from '../../config/modelDefinitions';

export type AgentFormData = Omit<AgentConfig, 'id'> & { id?: string };
export type CredentialSetup = 'login' | 'paste' | 'existing' | 'custom' | 'api-key';
export type PiApiKeyDraft = { name: string; value: string };

function usablePiApiKey(key: PiApiKeyDraft | undefined): key is PiApiKeyDraft {
  return Boolean(key?.value.trim()) && PI_PROVIDERS.some(provider => provider.apiKeyEnv === key?.name);
}

/** A custom remote path names a directory visible to the worker, not a local browser path. */
export function validCustomConfigPath(input: string): boolean {
  const path = input.trim();
  if (!path.startsWith('/') || /[:\r\n\0]/.test(path)) return false;
  const depth = path.split('/').reduce((count, segment) =>
    segment === '..' ? Math.max(0, count - 1) : !segment || segment === '.' ? count : count + 1, 0,
  );
  return depth > 0;
}

function requiresExistingConfig(form: AgentFormData, setup: CredentialSetup, editing: boolean): boolean {
  if (editing) return form.enabled && form.type !== 'pi' && form.type !== 'vibe';
  return setup === 'existing' && isAgentLoginSupported(form.type);
}

export function credentialSetupState(
  form: AgentFormData, runtime: AgentExecutionRuntimeCapability | undefined,
  { agent, setup, modelsOnly, key }: { agent: AgentConfig | null; setup: CredentialSetup; modelsOnly?: boolean; key?: PiApiKeyDraft },
) {
  const refusal = runtime?.existingConfigRefusals?.[form.type];
  // On Edit, login is only explicit once the operator changes to a different managed path.
  const repairing = agent && setup === 'login' && isManagedAgentConfigPath(form.configPath) && form.configPath !== agent.configPath;
  const activeSetup = agent && !repairing ? 'existing' : setup;
  const existingRequired = requiresExistingConfig(form, activeSetup, Boolean(agent));
  const invalidDefault = !!refusal && existingRequired && form.configPath.trim() === AGENT_DEFAULTS[form.type].configPath;
  const invalidCustom = activeSetup === 'custom' && !validCustomConfigPath(form.configPath);
  const piKeySetup = !agent && form.type === 'pi' && activeSetup === 'api-key';
  return {
    existingConfigRefusal: refusal, activeSetup, piKeySetup,
    invalidExistingConfig: !modelsOnly && (invalidDefault || invalidCustom),
    needsPiApiKey: piKeySetup && !usablePiApiKey(key),
  };
}

export function setupNeedsManagedPath(setup: CredentialSetup): boolean {
  return setup === 'login' || setup === 'paste' || setup === 'api-key';
}

export function setupAfterAgentTypeChange(current: CredentialSetup, type: AgentType): CredentialSetup {
  if (current === 'custom' || current === 'api-key') return 'login';
  return current === 'paste' && !supportsPastedAgentCredentials(type) ? 'login' : current;
}

export function credentialSetupConfigPath(form: AgentFormData, setup: CredentialSetup): string {
  if (setup === 'custom') return validCustomConfigPath(form.configPath) ? form.configPath : '';
  if (setupNeedsManagedPath(setup) && isAgentLoginSupported(form.type)) return getManagedAgentConfigPath(form.id!, form.type);
  return AGENT_DEFAULTS[form.type].configPath;
}

export function applyCredentialSetup(form: AgentFormData, setup: CredentialSetup, key: PiApiKeyDraft | undefined): AgentFormData {
  if (setup === 'custom') return { ...form, configPath: form.configPath.trim() };
  if (setup === 'api-key' && form.type === 'pi' && usablePiApiKey(key)) return { ...form, envVars: { ...form.envVars, [key.name]: key.value } };
  return form;
}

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
  if (!formData.configPath) errors.configPath = 'Config path is required';
  if (!allowEmptyModels && formData.supportedModels.length === 0) errors.supportedModels = 'At least one model is required';
  return errors;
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

export function shouldLoginAfterSave(credentialSetup: CredentialSetup, type: AgentType): boolean {
  return credentialSetup === 'login' && isAgentLoginSupported(type);
}

export function getAgentSubmitLabel(
  saving: boolean,
  isEditing: boolean,
  credentialSetup: CredentialSetup,
  type: AgentType,
): string {
  if (saving) return 'Saving…';
  const login = shouldLoginAfterSave(credentialSetup, type);
  if (isEditing) return login ? 'Save & Log In' : 'Save Changes';
  return login ? 'Add Agent & Log In' : 'Add Agent';
}
