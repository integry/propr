import { useAgentExecutionCapabilities } from '../../hooks/useAgentExecutionCapabilities';
import React, { useState, useEffect, useCallback, useId, useRef } from 'react';
import { AgentConfig, CliVersionType, getOpenCodeModels } from '../../api/proprApi';
import { AgentType, AGENT_DEFAULTS } from '../../config/modelDefinitions';
import {
  getManagedAgentConfigPath,
  isAgentLoginSupported, isManagedAgentConfigPath,
  supportsPastedAgentCredentials,
  type AgentExecutionCapabilities, type ReasoningLevel,
} from '@propr/shared';
import { getAgentVersions, AvailableVersionsResponse } from '../../api/agentVersionApi';
import AgentCredentialSetup from './AgentCredentialSetup';
import AgentPastedCredentials, { type PendingAgentCredential } from './AgentPastedCredentials';
import AgentEnabledToggle from './AgentEnabledToggle';
import MistralApiKeyField from './MistralApiKeyField';
import {
  createNewAgentFormData, buildAgentConfig,
  getAgentSubmitLabel,
  shouldLoginAfterSave,
  showsPastedCredentials, storedCredentialAgentId,
  updateModelReasoningLevel,
  validateAgentFormData,
  type AgentFormData, type CredentialSetup,
} from './agentCredentialSetupUtils';
import AgentTypeSelector, { AgentRuntimeSelector } from './AgentTypeSelector';
import CliVersionSelector from './CliVersionSelector';
import ModelSelector, { type ModelSelectorProps } from './ModelSelector';
import { PiModelEditor } from './PiModelDiscovery';
import type { PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import {
  envVarsAfterTypeChange, getPiDiscoveryFormState, isPiModelReady, resolveDefaultModel, savedDefaultChoice, updatePiApiKey,
} from './piAgentFieldsUtils';
import { buildSelectableModels } from './modelSelectionHelpers';

interface AgentConfigModalProps {
  agent: AgentConfig | null;
  existingAliases: string[];
  onClose: () => void;
  onSave: (agent: AgentConfig, options?: { loginAfterSave: boolean; credential?: PendingAgentCredential }) => void;
  saving?: boolean;
  modelsOnly?: boolean;
  refreshPiModels?: boolean;
  onStoredCredentialRemoved?: (agentId: string) => void;
}

function runtimeFormState(runtimeData: AgentExecutionCapabilities | undefined, formData: AgentFormData, agent: AgentConfig | null) {
  const runtimeName = formData.runtime || runtimeData?.defaultRuntime;
  const runtime = runtimeData?.runtimes.find(item => item.runtime === runtimeName);
  const typeUnsupported = formData.type !== 'dot' && !!runtime && !runtime.agentTypes.includes(formData.type);
  const savedRuntime = runtimeData?.agents.find(item => item.id === agent?.id && item.runtime === runtimeName);
  const pinnedVersion = agent?.type === formData.type ? savedRuntime?.pinnedCliVersion : undefined;
  const cliRestriction = runtime?.cliVersion === 'pinned'
    ? 'Sprites uses the pinned CLI version'
    : runtime?.cliVersion === 'image' ? 'Fly Machines uses the CLI version in its agent image' : undefined;
  const savedCliSelection = agent && agent.type === formData.type
    && agent.cliVersionType === formData.cliVersionType && agent.cliVersion === formData.cliVersion;
  const refusal = savedCliSelection ? savedRuntime?.cliVersionRefusal || undefined : undefined;
  return { runtime, typeUnsupported, pinnedVersion, cliRestriction, refusal };
}

const getCliVersionType = (agent: AgentFormData): CliVersionType => agent.cliVersionType || 'default';

function editAgentFormData(agent: AgentConfig): AgentFormData {
  const { runtime, ...config } = agent;
  const cliVersionType = getCliVersionType(agent);
  return {
    ...config,
    ...(runtime && { runtime: runtime.trim().toLowerCase() }),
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

function getModelFields(pi: boolean, isEditing: boolean, modelsOnly?: boolean) {
  if (pi) return isEditing ? 'pi' : undefined;
  if (!modelsOnly) return 'standard';
}

const AgentConfigModal: React.FC<AgentConfigModalProps> = ({
  agent, existingAliases, onClose, onSave, saving, onStoredCredentialRemoved, modelsOnly, refreshPiModels,
}) => {
  const isEditing = agent !== null;
  const dialogTitleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => { dialogRef.current?.focus(); }, []);
  const instanceRuntimeData = useAgentExecutionCapabilities();

  const [formData, setFormData] = useState<AgentFormData>(() => agent ?? createNewAgentFormData());
  const [credentialSetup, setCredentialSetup] = useState<CredentialSetup>('login');
  const [pendingCredential, setPendingCredential] = useState<PendingAgentCredential | null>(null);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [versionData, setVersionData] = useState<AvailableVersionsResponse | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const [discoveredOpenCodeModels, setDiscoveredOpenCodeModels] = useState<string[]>([]);
  const runtimeData = formData.type === 'dot' ? undefined : instanceRuntimeData;
  const { runtime, typeUnsupported, pinnedVersion, cliRestriction, refusal } = runtimeFormState(runtimeData, formData, agent);
  const [piDiscovery, setPiDiscovery] = useState<PiModelDiscoveryResult | null>(null);
  // The default the user picked from the radios (or the saved one), forgotten once it is unchecked; defaults the form picks itself may be replaced.
  const [explicitDefaultModel, setExplicitDefaultModel] = useState(() => savedDefaultChoice(agent));
  const pi = formData.type === 'pi';
  const modelFields = getModelFields(pi, isEditing, modelsOnly);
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
    let cancelled = false;
    if (formData.type !== 'opencode') {
      setDiscoveredOpenCodeModels([]);
      return;
    }

    getOpenCodeModels(formData.id)
      .then(data => {
        if (!cancelled) setDiscoveredOpenCodeModels(data.models);
      })
      .catch(error => {
        console.error('Failed to discover OpenCode models:', error);
        if (!cancelled) setDiscoveredOpenCodeModels([]);
      });

    return () => {
      cancelled = true;
    };
  }, [formData.type, formData.id]);

  useEffect(() => {
    if (!agent) return;
    setCredentialSetup('existing');
    setExplicitDefaultModel(savedDefaultChoice(agent));
    setFormData(editAgentFormData(agent));
  }, [agent]);

  const handleTypeChange = (newType: AgentType) => {
    if (newType === formData.type) return;
    const defaults = AGENT_DEFAULTS[newType];
    const prevDefaults = AGENT_DEFAULTS[formData.type];
    setPendingCredential(null);
    const usesManagedPath = credentialSetup === 'login' || credentialSetup === 'paste';
    setPiDiscovery(null);
    setExplicitDefaultModel(undefined);
    if (credentialSetup === 'paste' && !supportsPastedAgentCredentials(newType)) setCredentialSetup('login');
    setFormData(prev => ({
      ...prev,
      type: newType,
      enabled: newType === 'dot' ? false : prev.enabled,
      runtime: newType === 'dot' ? undefined : prev.runtime,
      // Update alias to new default if it was the previous default alias (for new agents)
      alias: prev.alias === prevDefaults.defaultAlias ? defaults.defaultAlias : prev.alias,
      dockerImage: defaults.dockerImage, // Docker image is predefined and not editable
      configPath: newType === 'dot' ? '' : (
        (!isEditing && usesManagedPath)
        || isManagedAgentConfigPath(prev.configPath)
      ) && isAgentLoginSupported(newType)
        ? getManagedAgentConfigPath(prev.id!, newType)
        : (prev.configPath === prevDefaults.configPath || isManagedAgentConfigPath(prev.configPath))
          ? defaults.configPath
          : prev.configPath,
      supportedModels: newType === 'pi' ? [] : defaults.defaultModels,
      defaultModel: newType === 'pi' ? undefined : defaults.defaultModels[0],
      // The previous type's provider keys have no field in the new type.
      envVars: envVarsAfterTypeChange(prev.type, prev),
      // Reset version to default when changing agent type
      cliVersionType: 'default',
      cliVersion: undefined,
      cliVersionResolved: defaults.defaultCliVersion
    }));
  };

  const handleCredentialSetupChange = (next: CredentialSetup) => {
    setCredentialSetup(next);
    setErrors(prev => ({ ...prev, configPath: '' }));
    setFormData(prev => ({
      ...prev,
      configPath: (next === 'login' || next === 'paste') && isAgentLoginSupported(prev.type)
        ? getManagedAgentConfigPath(prev.id!, prev.type)
        : AGENT_DEFAULTS[prev.type].configPath,
    }));
  };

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
      // The resolved version will be set by the backend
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

  const handleSelectAllModels = () => {
    const allModels = buildSelectableModels(
      formData.type,
      [...(formData.type === 'opencode' ? discoveredOpenCodeModels : []), ...formData.supportedModels]
    ).map(m => m.id);
    setFormData(prev => ({ ...prev, supportedModels: allModels, defaultModel: resolveDefaultModel(prev, allModels, defaultModelContext) }));
  };

  const handleReasoningLevelChange = (modelId: string, level: ReasoningLevel | '') => {
    setFormData(prev => updateModelReasoningLevel(prev, modelId, level));
  };

  const validateForm = (): boolean => {
    const isPiSetup = pi && !modelsOnly && (agent?.type !== 'pi' || agent.supportedModels.length === 0);
    const newErrors = validateAgentFormData(formData, existingAliases, agent?.alias, isPiSetup);
    if (defaultModelError) newErrors.supportedModels = defaultModelError;
    if (formData.type !== 'dot' && !isEditing && credentialSetup === 'paste' && !pendingCredential?.value.trim()) {
      newErrors.pastedCredential = 'Paste a key or token, or choose another credential setup';
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const submitDisabled = saving || (!isEditing && typeUnsupported);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitDisabled || !validateForm()) return;

    const credential = pendingCredential?.value.trim() && showsPastedCredentials(formData.type, isEditing, credentialSetup)
      ? pendingCredential
      : undefined;
    onSave(buildAgentConfig(formData), {
      loginAfterSave: shouldLoginAfterSave(isEditing, credentialSetup, formData.type),
      ...(credential ? { credential } : {}),
    });
  };

  const selector: ModelSelectorProps = {
    agentType: formData.type,
    agentAlias: formData.alias,
    supportedModels: formData.supportedModels,
    defaultModel: formData.defaultModel,
    availableModelIds: formData.type === 'opencode' ? discoveredOpenCodeModels : undefined,
    modelCustomLabels: formData.modelCustomLabels,
    modelReasoningLevels: formData.modelReasoningLevels,
    errors: modelErrors,
    onModelToggle: modelId => updateModelSelection(modelId, !formData.supportedModels.includes(modelId)),
    onDefaultModelChange: handleDefaultModelChange,
    onSelectAll: handleSelectAllModels,
    onDeselectAll: () => { setExplicitDefaultModel(undefined); setFormData(prev => ({ ...prev, supportedModels: [] })); },
    onCustomLabelChange: (modelId, label) => setFormData(prev => ({
      ...prev,
      modelCustomLabels: { ...prev.modelCustomLabels, [modelId]: label },
    })),
    onReasoningLevelChange: handleReasoningLevelChange,
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={dialogTitleId} className="bg-white rounded-lg max-w-2xl w-full max-h-[90vh] flex flex-col border border-gray-300 shadow-lg outline-none">
        <div className="flex justify-between items-center px-4 py-3 border-b border-gray-200">
          <h3 id={dialogTitleId} className="text-base font-semibold text-gray-900">
            {getDialogTitle(agent, modelsOnly)}
          </h3>
          <button
            className="text-gray-500 hover:text-gray-700 text-2xl leading-none"
            onClick={onClose}
            disabled={saving}
            aria-label="Close agent configuration"
          >
            &times;
          </button>
        </div>

        <form onSubmit={handleSubmit} className={`flex-1 overflow-y-auto p-4 space-y-3 ${formData.type === 'dot' ? '[&_[data-testid=agent-runner-order]]:hidden' : ''}`}>
          {!modelsOnly && <>
            <AgentRuntimeSelector data={runtimeData} value={formData.runtime}
              onChange={runtime => setFormData(current => ({ ...current, runtime }))} />
            <AgentTypeSelector value={formData.type} onChange={handleTypeChange} runtime={runtime} />

            {formData.type === 'dot' ? <p className="text-xs text-gray-600">Dot uses an external MCP worker. A stock Dot agent is available automatically after an administrator connects a worker for an enabled repository.</p> : <CliVersionSelector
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

            {formData.type === 'vibe' && (
              <MistralApiKeyField
                value={formData.envVars?.MISTRAL_API_KEY || ''}
                onChange={value => setFormData(prev => ({ ...prev, envVars: { ...prev.envVars, MISTRAL_API_KEY: value } }))}
              />
            )}

            {/* Alias */}
            <div>
              <label className="block text-gray-700 mb-1.5 font-medium text-sm" htmlFor="alias">
                ID / Alias
              </label>
              <input
                type="text"
                id="alias"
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

            {formData.type !== 'dot' && <AgentCredentialSetup
              isEditing={isEditing}
              type={formData.type}
              configPath={formData.configPath}
              credentialSetup={credentialSetup}
              configPathError={errors.configPath}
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
          </>}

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

          {modelFields === 'standard' && <ModelSelector {...selector} />}
          {!modelsOnly && <AgentEnabledToggle checked={formData.enabled} onChange={enabled => setFormData(prev => ({ ...prev, enabled }))} />}
        </form>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-gray-200">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-3 py-1.5 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-md transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            onClick={handleSubmit}
            disabled={submitDisabled}
            className="px-3 py-1.5 text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300 rounded-md transition-colors"
          >
            {getAgentSubmitLabel(Boolean(saving), isEditing, credentialSetup, formData.type)}
          </button>
        </div>
      </div>
    </div>
  );
};

export default AgentConfigModal;
