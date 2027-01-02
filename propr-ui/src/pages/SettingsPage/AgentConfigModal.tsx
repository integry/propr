import { useAgentExecutionCapabilities } from '../../hooks/useAgentExecutionCapabilities';
import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import { AgentConfig, CliVersionType } from '../../api/proprApi';
import { AgentType, AGENT_DEFAULTS } from '../../config/modelDefinitions';
import {
  DOT_MODEL_ID,
  getManagedAgentConfigPath,
  isAgentLoginSupported,
  isManagedAgentConfigPath,
  type ReasoningLevel,
} from '@propr/shared';
import { getAgentVersions, AvailableVersionsResponse } from '../../api/agentVersionApi';
import AgentCredentialSetup from './AgentCredentialSetup';
import { AgentConfigDialog } from './AgentConfigDialog';
import { DotConfigFields } from './DotConfigFields';
import type { AgentHealthState } from './useAgentHealth';
import AgentPastedCredentials, { type PendingAgentCredential } from './AgentPastedCredentials';
import AgentEnabledToggle from './AgentEnabledToggle';
import MistralApiKeyField from './MistralApiKeyField';
import {
  createNewAgentFormData, buildAgentConfig,
  getAgentSubmitLabel,
  shouldLoginAfterSave,
  showsPastedCredentials, storedCredentialAgentId, agentRuntimeIds,
  updateModelReasoningLevel,
  applyCredentialSetup, credentialSetupConfigPath, credentialSetupState, setupAfterAgentTypeChange, setupNeedsManagedPath,
  validateAgentFormData,
  type AgentFormData, type CredentialSetup,
} from './agentCredentialSetupUtils';
import AgentTypeSelector from './AgentTypeSelector';
import { AgentRunnerOrderPicker } from './AgentRunnerOrderPicker';
import { agentRuntimeValue } from './agentRunnerOptions';
import CliVersionSelector from './CliVersionSelector';
import ModelSelector, { type ModelSelectorProps } from './ModelSelector';
import { PiModelEditor } from './PiModelDiscovery';
import type { PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import {
  envVarsAfterTypeChange, getPiDiscoveryFormState, isPiModelReady, resolveDefaultModel, savedDefaultChoice, updatePiApiKey,
} from './piAgentFieldsUtils';
import { buildStandardSelectableModels, incompatibleDraftModel } from './modelSelectionHelpers';
import { useCatalogSelection, modelNeedsUpgrade } from './CatalogInventoryContext';
import { runtimeFormState } from './agentEditorRuntime';
import { useOpenCodeModelDiscovery } from './useOpenCodeModelDiscovery';

interface AgentConfigModalProps {
  agent: AgentConfig | null;
  initialType?: AgentType;
  onboarding?: boolean;
  existingAliases: string[];
  onClose: () => void;
  getReturnFocusFallback?: () => HTMLElement | null;
  onSave: (agent: AgentConfig, options?: { loginAfterSave: boolean; credential?: PendingAgentCredential }) => void;
  saving?: boolean;
  modelsOnly?: boolean;
  refreshPiModels?: boolean;
  onStoredCredentialRemoved?: (agentId: string) => void;
  dotHealth?: AgentHealthState;
  onDotRecheck?: () => void;
}

const getCliVersionType = (agent: AgentFormData): CliVersionType => agent.cliVersionType || 'default';

function editAgentFormData(agent: AgentConfig): AgentFormData {
  const { runtime, ...config } = agent;
  const cliVersionType = getCliVersionType(agent);
  return {
    ...config,
    // One runner id, or the ordered list of runner ids the picker edits.
    ...(runtime && { runtime: agentRuntimeValue(agentRuntimeIds(runtime)) }),
    defaultModel: agent.type === 'pi' ? agent.defaultModel : agent.defaultModel || agent.supportedModels[0],
    modelCustomLabels: agent.modelCustomLabels || {},
    modelReasoningLevels: agent.modelReasoningLevels || {},
    envVars: agent.envVars || {},
    cliVersionType,
    cliVersion: cliVersionType === 'default' ? undefined : agent.cliVersion,
    cliVersionResolved: agent.cliVersionResolved || AGENT_DEFAULTS[agent.type].defaultCliVersion,
  };
}

function getDialogTitle(agent: AgentConfig | null, modelsOnly?: boolean) {
  if (modelsOnly) return `Edit models for ${agent?.alias}`;
  return agent ? 'Edit agent' : 'Add new agent';
}

function getModelFields(type: AgentType, isEditing: boolean, modelsOnly?: boolean) {
  if (type === 'dot') return;
  if (type === 'pi') return isEditing ? 'pi' : undefined;
  if (!modelsOnly) return 'standard';
}

function getAvailableModelIds(agent: AgentConfig | null, type: AgentType, discoveredOpenCodeModels: string[]) {
  // Keep the original default in the inventory even if the draft clears it or changes the default.
  const savedDefault = agent?.type === type ? agent.defaultModel : undefined;
  return [
    ...(type === 'opencode' ? discoveredOpenCodeModels : []),
    ...(savedDefault ? [savedDefault] : []),
  ];
}

// Keep shared form/validation and both presentation modes under the same dialog owner.
const AgentConfigModal: React.FC<AgentConfigModalProps> = ({
  agent, initialType, onboarding = false, existingAliases, onClose, getReturnFocusFallback, onSave, saving, onStoredCredentialRemoved, modelsOnly, refreshPiModels, dotHealth, onDotRecheck,
}) => { // eslint-disable-line complexity
  const isEditing = agent !== null;
  const formId = useId();
  const instanceRuntimeData = useAgentExecutionCapabilities();

  const [formData, setFormData] = useState<AgentFormData>(() => agent ?? createNewAgentFormData(initialType, onboarding ? existingAliases : []));
  // A newly selected Dot starts disabled, but its untouched local counterpart
  // would start enabled. Preserve that default until the operator explicitly
  // toggles Enabled or transitions through an actual local draft.
  const enabledBeforeDot = useRef<boolean | undefined>(!agent && initialType === 'dot' ? true : undefined);
  const [credentialSetup, setCredentialSetup] = useState<CredentialSetup>('login');
  const [pendingCredential, setPendingCredential] = useState<PendingAgentCredential | null>(null);

  const [advanced, setAdvanced] = useState(!onboarding || initialType === 'dot');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [versionData, setVersionData] = useState<AvailableVersionsResponse | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const { models: discoveredOpenCodeModels, notice: openCodeDiscoveryNotice } = useOpenCodeModelDiscovery(formData.type, formData.id);
  const runtimeData = formData.type === 'dot' ? undefined : instanceRuntimeData;
  const { runtime, typeUnsupported, pinnedVersion, cliRestriction, refusal } = runtimeFormState(runtimeData, formData, agent);
  const [piDiscovery, setPiDiscovery] = useState<PiModelDiscoveryResult | null>(null);
  const [explicitDefaultModel, setExplicitDefaultModel] = useState(() => savedDefaultChoice(agent));
  const pi = formData.type === 'pi';
  const dot = formData.type === 'dot';
  const modelFields = getModelFields(formData.type, isEditing, modelsOnly);
  const { agentId: piAgentId, discovery, waitingForKeyEvidence, defaultModelError, modelErrors } =
    getPiDiscoveryFormState(formData, agent, piDiscovery, errors);
  const defaultModelContext = { agent, discovery, explicitDefault: explicitDefaultModel };

  const loadVersionData = useCallback(async (agentType: AgentType) => {
    setVersionLoading(true);
    try {
      const data = await getAgentVersions(agentType);
      setVersionData(data);
    } catch (error) {
      console.error('Failed to load version data:', error);
      setVersionData(null);
    } finally {
      setVersionLoading(false);
    }
  }, []);

  useEffect(() => {
    if (formData.type !== 'dot' && !cliRestriction) void loadVersionData(formData.type);
  }, [cliRestriction, formData.type, loadVersionData]);

  useEffect(() => {
    enabledBeforeDot.current = !agent && initialType === 'dot' ? true : undefined;
    if (!agent) return;
    setCredentialSetup('existing');
    setExplicitDefaultModel(savedDefaultChoice(agent));
    setFormData(editAgentFormData(agent));
  }, [agent, initialType]);

  const handleTypeChange = (newType: AgentType) => {
    if (newType === formData.type) return;
    // Dot starts disabled for safety without changing the prior local draft.
    if (newType === 'dot') enabledBeforeDot.current = formData.enabled;
    const enabled = newType !== 'dot' && (enabledBeforeDot.current ?? formData.enabled);
    if (newType !== 'dot') enabledBeforeDot.current = undefined;
    setErrors(current => ({ ...current, dotSubagentModel: '' }));
    if (newType === 'dot') setAdvanced(true);
    const defaults = AGENT_DEFAULTS[newType];
    const prevDefaults = AGENT_DEFAULTS[formData.type];
    setPendingCredential(null);
    const nextSetup = setupAfterAgentTypeChange(credentialSetup, newType);
    const usesManagedPath = setupNeedsManagedPath(nextSetup);
    // A custom Add draft belongs to the previous provider, unlike a saved Edit path.
    const resetCustomPath = !isEditing && credentialSetup === 'custom';
    if (resetCustomPath) setErrors(previous => ({ ...previous, configPath: '' }));
    setPiDiscovery(null);
    setExplicitDefaultModel(undefined);
    setCredentialSetup(nextSetup);
    setFormData(prev => ({
      ...prev,
      type: newType,
      dotSubagentDefaults: undefined,
      enabled,
      runtime: newType === 'dot' ? undefined : prev.runtime,
      alias: prev.alias === prevDefaults.defaultAlias ? defaults.defaultAlias : prev.alias,
      dockerImage: defaults.dockerImage, // Docker image is predefined and not editable
      configPath: newType === 'dot' ? '' : (
        (!isEditing && usesManagedPath)
        || isManagedAgentConfigPath(prev.configPath)
      ) && isAgentLoginSupported(newType)
        ? getManagedAgentConfigPath(prev.id!, newType)
        : (resetCustomPath || prev.configPath === prevDefaults.configPath || isManagedAgentConfigPath(prev.configPath))
          ? defaults.configPath
          : prev.configPath,
      supportedModels: newType === 'pi' ? [] : defaults.defaultModels,
      defaultModel: newType === 'pi' ? undefined : defaults.defaultModels[0],
      envVars: envVarsAfterTypeChange(prev.type, prev),
      cliVersionType: 'default',
      cliVersion: undefined,
      cliVersionResolved: defaults.defaultCliVersion
    }));
  };

  const handleEnabledChange = (enabled: boolean) => {
    // An explicit toggle supersedes the automatic, reversible Dot default.
    enabledBeforeDot.current = undefined;
    setFormData(prev => ({ ...prev, enabled }));
  };

  const handleCredentialSetupChange = useCallback((next: CredentialSetup) => {
    setCredentialSetup(next);
    setErrors(prev => ({ ...prev, configPath: '' }));
    setFormData(prev => ({ ...prev, configPath: credentialSetupConfigPath(prev, next) }));
  }, []);

  const handleVersionTypeChange = (versionType: CliVersionType) => {
    const defaults = AGENT_DEFAULTS[formData.type];
    setFormData(prev => ({
      ...prev,
      cliVersionType: versionType,
      cliVersion: versionType === 'default' ? undefined : prev.cliVersion,
      cliVersionResolved: versionType === 'default' ? defaults.defaultCliVersion : prev.cliVersionResolved
    }));
  };

  const handleVersionChange = (version: string) => {
    setFormData(prev => ({
      ...prev,
      cliVersion: version,
      cliVersionResolved: undefined
    }));
  };

  const updateModelSelection = (modelId: string, selected: boolean) => {
    const explicitDefault = !selected && modelId === explicitDefaultModel ? undefined : explicitDefaultModel;
    setExplicitDefaultModel(explicitDefault);
    setFormData(prev => {
      const supportedModels = selected ? [...new Set([...prev.supportedModels, modelId])] : prev.supportedModels.filter(id => id !== modelId);
      return { ...prev, supportedModels, defaultModel: resolveDefaultModel(prev, supportedModels, { ...defaultModelContext, explicitDefault }) };
    });
  };

  const handlePiEnvVarChange = (name: string, value: string) => {
    setFormData(prev => updatePiApiKey(prev, name, value, defaultModelContext));
  };

  const handleDefaultModelChange = (modelId: string) => {
    if (pi && !isPiModelReady(modelId, formData.envVars, agent?.envVars, discovery)) return;
    setExplicitDefaultModel(modelId);
    setFormData(prev => ({
      ...prev,
      defaultModel: modelId,
      supportedModels: pi && !prev.supportedModels.includes(modelId)
        ? [...prev.supportedModels, modelId]
        : prev.supportedModels,
    }));
  };

  const { catalogRows, effectiveVersion } = useCatalogSelection(agent, formData, runtime);
  const availableModelIds = getAvailableModelIds(agent, formData.type, discoveredOpenCodeModels);
  const handleSelectAllModels = () => {
    const allModels = buildStandardSelectableModels(
      formData.type, availableModelIds, formData.supportedModels, formData.defaultModel, catalogRows,
    ).filter(model => formData.supportedModels.includes(model.id) || !modelNeedsUpgrade(model, effectiveVersion)).map(model => model.id);
    setFormData(prev => ({ ...prev, supportedModels: allModels, defaultModel: resolveDefaultModel(prev, allModels, defaultModelContext) }));
  };

  const handleReasoningLevelChange = (modelId: string, level: ReasoningLevel | '') => {
    setFormData(prev => updateModelReasoningLevel(prev, modelId, level));
  };

  const validateForm = (): boolean => {
    const isPiSetup = pi && !modelsOnly && (agent?.type !== 'pi' || agent.supportedModels.length === 0);
    const newErrors = validateAgentFormData(formData, existingAliases, agent?.alias, isPiSetup);
    const incompatible = incompatibleDraftModel(
      buildStandardSelectableModels(formData.type, availableModelIds, formData.supportedModels, formData.defaultModel, catalogRows),
      formData.supportedModels, formData.defaultModel, agent, model => modelNeedsUpgrade(model, effectiveVersion),
    );
    if (incompatible) newErrors.supportedModels = `${incompatible.name} needs CLI ${incompatible.minAgentVersion} or later. Remove this selection or update the agent image first.`;
    if (defaultModelError) newErrors.supportedModels = defaultModelError;
    if (formData.type !== 'dot' && !isEditing && credentialSetup === 'paste' && !pendingCredential?.value.trim()) {
      newErrors.pastedCredential = 'Paste a key or token, or choose another credential setup';
    }
    setErrors(newErrors);
    if (newErrors.alias || incompatible) setAdvanced(true);
    return Object.keys(newErrors).length === 0;
  };

  const { existingConfigRefusal, activeSetup, invalidExistingConfig, resetRefusedAddSetup }
    = credentialSetupState(formData, runtime, { agent, setup: credentialSetup, modelsOnly });
  const submitDisabled = saving || (!isEditing && typeUnsupported) || invalidExistingConfig;

  useEffect(() => {
    if (resetRefusedAddSetup) handleCredentialSetupChange('login');
  }, [resetRefusedAddSetup, handleCredentialSetupChange]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitDisabled || !validateForm()) return;

    const credential = pendingCredential?.value.trim() && showsPastedCredentials(formData.type, isEditing, credentialSetup)
      ? pendingCredential
      : undefined;
    onSave(buildAgentConfig(applyCredentialSetup(formData, activeSetup)), {
      loginAfterSave: shouldLoginAfterSave(activeSetup, formData.type),
      ...(credential ? { credential } : {}),
    });
  };

  const selector: ModelSelectorProps = {
    agentType: formData.type,
    agentAlias: formData.alias,
    supportedModels: formData.supportedModels,
    defaultModel: formData.defaultModel,
    availableModelIds, catalogRows, effectiveVersion,
    modelCustomLabels: formData.modelCustomLabels,
    modelReasoningLevels: formData.modelReasoningLevels,
    errors: modelErrors,
    onModelToggle: modelId => updateModelSelection(modelId, !formData.supportedModels.includes(modelId)),
    onDefaultModelChange: handleDefaultModelChange,
    onSelectAll: handleSelectAllModels,
    onDeselectAll: () => { setExplicitDefaultModel(undefined); setFormData(prev => ({ ...prev, supportedModels: [], defaultModel: undefined })); },
    onCustomLabelChange: (modelId, label) => setFormData(prev => ({
      ...prev,
      modelCustomLabels: { ...prev.modelCustomLabels, [modelId]: label },
    })),
    onReasoningLevelChange: handleReasoningLevelChange,
  };

  return (
    <AgentConfigDialog
      title={getDialogTitle(agent, modelsOnly)}
      headerActions={!modelsOnly && <AgentEnabledToggle checked={formData.enabled} onChange={handleEnabledChange} />}
      formId={formId}
      onClose={onClose}
      getReturnFocusFallback={getReturnFocusFallback}
      saving={saving}
      submitDisabled={Boolean(submitDisabled)}
      submitLabel={getAgentSubmitLabel(Boolean(saving), isEditing, activeSetup, formData.type)}
    >
      <form id={formId} onSubmit={handleSubmit} className={`min-h-0 flex-1 overflow-y-auto p-4 space-y-4 ${formData.type === 'dot' ? '[&_[data-testid=agent-runner-order]]:hidden' : ''}`}>
        {!modelsOnly && <>
          <AgentRunnerOrderPicker capabilities={runtimeData} value={agentRuntimeIds(formData.runtime)}
            onChange={ids => setFormData(current => ({ ...current, runtime: agentRuntimeValue(ids) }))} />
          <AgentTypeSelector value={formData.type} onChange={handleTypeChange} runtime={runtime} />

          {formData.type !== 'dot' && <AgentCredentialSetup
            isEditing={isEditing}
            type={formData.type}
            configPath={formData.configPath}
            credentialSetup={activeSetup}
            configPathError={errors.configPath}
            existingConfigRefusal={existingConfigRefusal}
            onCredentialSetupChange={handleCredentialSetupChange}
            onConfigPathChange={configPath => setFormData(prev => ({ ...prev, configPath }))}
          />}

          {formData.type !== 'dot' && showsPastedCredentials(formData.type, isEditing, credentialSetup) && (
            <AgentPastedCredentials
              type={formData.type}
              agentId={storedCredentialAgentId(agent, formData.type)}
              value={pendingCredential}
              onChange={next => {
                setPendingCredential(next);
                setErrors(prev => ({ ...prev, pastedCredential: '' }));
              }}
              onStoredCredentialRemoved={onStoredCredentialRemoved}
              error={errors.pastedCredential}
            />
          )}
          {formData.type === 'vibe' && (
            <MistralApiKeyField
              value={formData.envVars?.MISTRAL_API_KEY || ''}
              onChange={value => setFormData(prev => ({ ...prev, envVars: { ...prev.envVars, MISTRAL_API_KEY: value } }))}
            />
          )}
          {onboarding && <button type="button" aria-expanded={advanced} className="text-sm font-medium text-primary-700 underline" onClick={() => setAdvanced(value => !value)}>{advanced ? 'Hide advanced options' : 'Advanced options'}</button>}
          <div hidden={!advanced} data-agent-type={formData.type} className={advanced ? "grid gap-3 sm:grid-cols-2 data-[agent-type=dot]:sm:grid-cols-1" : "hidden"}>
            <div>
              <label className="block text-gray-700 mb-1.5 font-medium text-sm" htmlFor="alias">
                ID / Alias
              </label>
              <input
                type="text"
                id="alias"
                autoComplete="off"
                value={formData.alias}
                onChange={(e) => setFormData(prev => ({ ...prev, alias: e.target.value.toLowerCase() }))}
                placeholder="e.g., primary-claude, fast-antigravity"
                className={`w-full px-3 py-1.5 bg-gray-50 text-gray-900 border rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 font-mono text-sm ${
                  errors.alias ? 'border-red-500' : 'border-gray-300'
                }`}
              />
              {errors.alias && <p className="mt-1 text-xs text-red-600">{errors.alias}</p>}
              <p className="mt-1 text-xs text-gray-500">
                Unique identifier using lowercase letters, numbers, and hyphens only.
              </p>
            </div>
            {!dot && <CliVersionSelector
              agentType={formData.type}
              restriction={cliRestriction}
              pinnedVersion={pinnedVersion}
              refusal={refusal}
              cliVersionType={getCliVersionType(formData)}
              cliVersion={formData.cliVersion}
              cliVersionResolved={formData.cliVersionResolved}
              versionData={versionData}
              versionLoading={versionLoading}
              onVersionTypeChange={handleVersionTypeChange}
              onVersionChange={handleVersionChange}
            />}
          </div>
        </>}

        <DotConfigFields type={formData.type} alias={formData.alias} defaults={formData.dotSubagentDefaults}
          customLabels={formData.modelCustomLabels} modelError={errors.dotSubagentModel}
          health={dotHealth} onRecheck={onDotRecheck}
          onDefaultsChange={dotSubagentDefaults => {
            setFormData(prev => ({ ...prev, dotSubagentDefaults }));
            setErrors(prev => ({ ...prev, dotSubagentModel: '' }));
          }}
          onTriggerChange={label => selector.onCustomLabelChange(DOT_MODEL_ID, label)} />

        {modelFields === 'pi' && (
          <PiModelEditor
            agentId={piAgentId}
            refreshOnOpen={Boolean(refreshPiModels)}
            result={discovery}
            waitingForKeyEvidence={waitingForKeyEvidence}
            onResult={setPiDiscovery}
            selector={selector}
            envVars={formData.envVars}
            savedEnvVars={agent?.envVars}
            showApiKeys={!modelsOnly}
            onEnvVarChange={handlePiEnvVarChange}
            onAddModel={modelId => updateModelSelection(modelId, true)}
          />
        )}

        {openCodeDiscoveryNotice}
        {modelFields === 'standard' && <ModelSelector {...selector} compact={onboarding && !advanced} />}
      </form>
    </AgentConfigDialog>
  );
};

export default AgentConfigModal;
