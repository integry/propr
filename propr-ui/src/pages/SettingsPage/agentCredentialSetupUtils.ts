import { submittedDotSubagentDefaults, validateDotSubagentModel } from './dotSubagentDefaults';
import {
  DOT_MODEL_ID,
  getManagedAgentConfigPath,
  getAntigravityCompatibilityRoute,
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

/** The runner ids of an agent's `runtime` (one id, a comma-separated list or an array), in order of preference. */
export const agentRuntimeIds = (runtime: AgentConfig['runtime']): string[] =>
  (Array.isArray(runtime) ? runtime : (runtime ?? '').split(',')).map(id => id.trim().toLowerCase()).filter(Boolean);
export type CredentialSetup = 'login' | 'paste' | 'existing' | 'custom';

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
  { agent, setup, modelsOnly }: { agent: AgentConfig | null; setup: CredentialSetup; modelsOnly?: boolean },
) {
  const refusal = runtime?.existingConfigRefusals?.[form.type];
  // On Edit, login is only explicit once the operator changes to a different managed path.
  const repairing = agent && setup === 'login' && isManagedAgentConfigPath(form.configPath) && form.configPath !== agent.configPath;
  const activeSetup = agent && !repairing ? 'existing' : setup;
  const existingRequired = requiresExistingConfig(form, activeSetup, Boolean(agent));
  const invalidDefault = !!refusal && existingRequired && form.configPath.trim() === AGENT_DEFAULTS[form.type].configPath;
  const invalidCustom = activeSetup === 'custom' && !validCustomConfigPath(form.configPath);
  // A changed type/runtime may make a stock Add choice unavailable. Do not
  // accept a prior path while the modal resets; custom mode is an explicit choice.
  const resetRefusedAddSetup = !agent && existingRequired && !!refusal;
  return {
    existingConfigRefusal: refusal, activeSetup, resetRefusedAddSetup,
    invalidExistingConfig: !modelsOnly && (invalidDefault || invalidCustom || resetRefusedAddSetup),
  };
}

export function setupNeedsManagedPath(setup: CredentialSetup): boolean {
  return setup === 'login' || setup === 'paste';
}

export function setupAfterAgentTypeChange(current: CredentialSetup, type: AgentType): CredentialSetup {
  if (current === 'custom') return 'login';
  return current === 'paste' && !supportsPastedAgentCredentials(type) ? 'login' : current;
}

export function credentialSetupConfigPath(form: AgentFormData, setup: CredentialSetup): string {
  if (setup === 'custom') return validCustomConfigPath(form.configPath) ? form.configPath : '';
  if (setupNeedsManagedPath(setup) && isAgentLoginSupported(form.type)) return getManagedAgentConfigPath(form.id!, form.type);
  return AGENT_DEFAULTS[form.type].configPath;
}

export function applyCredentialSetup(form: AgentFormData, setup: CredentialSetup): AgentFormData {
  return setup === 'custom' ? { ...form, configPath: form.configPath.trim() } : form;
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

export function createNewAgentFormData(type: AgentType = 'claude', existingAliases: string[] = []): AgentFormData {
  const id = crypto.randomUUID();
  const defaults = AGENT_DEFAULTS[type];
  let alias = defaults.defaultAlias;
  for (let suffix = 2; existingAliases.includes(alias); suffix++) alias = defaults.defaultAlias + '-' + suffix;
  const models = type === 'pi' ? [] : defaults.defaultModels;
  return {
    id,
    type,
    alias,
    enabled: type !== 'dot',
    dockerImage: defaults.dockerImage,
    configPath: isAgentLoginSupported(type) ? getManagedAgentConfigPath(id, type) : defaults.configPath,
    supportedModels: models,
    defaultModel: models[0],
    modelCustomLabels: {},
    modelReasoningLevels: {},
    envVars: {},
    cliVersionType: 'default',
    cliVersion: undefined,
    cliVersionResolved: defaults.defaultCliVersion,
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
