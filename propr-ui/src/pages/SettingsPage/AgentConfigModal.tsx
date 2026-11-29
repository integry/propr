import { RuntimeBetaBadge, runtimeLabel } from '../../components/AgentExecutionRuntime';
import { useAgentExecutionCapabilities } from '../../hooks/useAgentExecutionCapabilities';
import React, { useState, useEffect, useCallback } from 'react';
import { AgentConfig, CliVersionType, getOpenCodeModels } from '../../api/proprApi';
import { AgentType, AGENT_DEFAULTS } from '../../config/modelDefinitions';
import {
  getManagedAgentConfigPath,
  isAgentLoginSupported,
  isBetaAgentRuntime,
  isManagedAgentConfigPath,
  supportsPastedAgentCredentials,
  type ReasoningLevel,
} from '@propr/shared';
import { getAgentVersions, AvailableVersionsResponse } from '../../api/agentVersionApi';
import AgentCredentialSetup from './AgentCredentialSetup';
import AgentPastedCredentials, { type PendingAgentCredential } from './AgentPastedCredentials';
import AgentEnabledToggle from './AgentEnabledToggle';
import MistralApiKeyField from './MistralApiKeyField';
import {
  createNewAgentFormData,
  buildAgentConfig,
  formDataForNewAgentCredentialSetup,
  getAgentSubmitLabel,
  shouldLoginAfterSave,
  showsPastedCredentials, storedCredentialAgentId,
  updateModelReasoningLevel,
  validateAgentFormData,
  type AgentFormData,
  type CredentialSetup,
} from './agentCredentialSetupUtils';
import AgentTypeSelector from './AgentTypeSelector';
import CliVersionSelector from './CliVersionSelector';
import ModelSelector from './ModelSelector';
import PiAgentFields from './PiAgentFields';
import { piModelDetails } from './piAgentFieldsUtils';
import type { PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { envVarsAfterTypeChange, envVarsForCredentialSetup } from './piAgentFieldsUtils';
import { buildSelectableModels } from './modelSelectionHelpers';

/** Discovery runs with a saved agent's credentials; a result belongs to the agent it was run for. */
function piDiscoveryFieldProps(isEditing: boolean, agentId: string | undefined, discovery: PiModelDiscoveryResult | null) {
  return { agentId: isEditing ? agentId : undefined, discovery: discovery && discovery.agentId === agentId ? discovery : null };
}

function piSelectorModelDetails(type: AgentType, agentId: string | undefined, discovery: PiModelDiscoveryResult | null) {
  return type === 'pi' && discovery && discovery.agentId === agentId ? piModelDetails(discovery) : undefined;
}

interface AgentConfigModalProps {
  agent: AgentConfig | null;
  existingAliases: string[];
  onClose: () => void;
  onSave: (agent: AgentConfig, options?: { loginAfterSave: boolean; credential?: PendingAgentCredential }) => void;
  saving?: boolean;
  onStoredCredentialRemoved?: (agentId: string) => void;
}

const AgentConfigModal: React.FC<AgentConfigModalProps> = ({
  agent, existingAliases, onClose, onSave, saving = false, onStoredCredentialRemoved,
}) => {
  const isEditing = agent !== null;
  const runtimeData = useAgentExecutionCapabilities();

  const [formData, setFormData] = useState<AgentFormData>(createNewAgentFormData);
  const [credentialSetup, setCredentialSetup] = useState<CredentialSetup>('login');
  const [pendingCredential, setPendingCredential] = useState<PendingAgentCredential | null>(null);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [versionData, setVersionData] = useState<AvailableVersionsResponse | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const [discoveredOpenCodeModels, setDiscoveredOpenCodeModels] = useState<string[]>([]);
  const runtimeName = formData.runtime || runtimeData?.defaultRuntime;
  const runtime = runtimeData?.runtimes.find(item => item.runtime === runtimeName);
  const runtimeOptions = runtimeData ? [...new Set([runtimeData.defaultRuntime, ...runtimeData.activeRuntimes, ...(formData.runtime ? [formData.runtime] : [])])] : [];
  const showRuntime = runtimeData && runtimeName && (isBetaAgentRuntime(runtimeName) || runtimeOptions.length > 1);
  const typeUnsupported = !!runtime && !runtime.agentTypes.includes(formData.type);
  const savedRuntime = runtimeData?.agents.find(item => item.id === agent?.id && item.runtime === runtimeName);
  const pinnedVersion = agent?.type === formData.type ? savedRuntime?.pinnedCliVersion : undefined;
  const cliRestriction = runtime?.cliVersion === 'pinned'
    ? 'Sprites uses the pinned CLI version'
    : runtime?.cliVersion === 'image' ? 'Fly Machines uses the CLI version in its agent image' : undefined;
  const [piDiscovery, setPiDiscovery] = useState<PiModelDiscoveryResult | null>(null);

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
    if (!cliRestriction) void loadVersionData(formData.type);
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
    if (agent) {
      setCredentialSetup('existing');
      setFormData({
        id: agent.id,
        type: agent.type,
        alias: agent.alias,
        enabled: agent.enabled,
        dockerImage: agent.dockerImage,
        ...(agent.runtime && { runtime: agent.runtime.trim().toLowerCase() }),
        configPath: agent.configPath,
        supportedModels: agent.supportedModels,
        defaultModel: agent.defaultModel || agent.supportedModels[0],
        modelCustomLabels: agent.modelCustomLabels || {},
        modelReasoningLevels: agent.modelReasoningLevels || {},
        envVars: agent.envVars || {},
        cliVersionType: agent.cliVersionType || 'default',
        cliVersion: (agent.cliVersionType || 'default') === 'default' ? undefined : agent.cliVersion,
        cliVersionResolved: agent.cliVersionResolved || AGENT_DEFAULTS[agent.type].defaultCliVersion
      });
    }
  }, [agent]);

  const handleTypeChange = (newType: AgentType) => {
    const defaults = AGENT_DEFAULTS[newType];
    const prevDefaults = AGENT_DEFAULTS[formData.type];
    setPendingCredential(null);
    // Pasted credentials and API keys depend on the type; others fall back to a login.
    const usesManagedPath = credentialSetup === 'login' || credentialSetup === 'paste' || credentialSetup === 'apiKey';
    if (credentialSetup === 'paste' && !supportsPastedAgentCredentials(newType)) setCredentialSetup('login');
    if (credentialSetup === 'apiKey' && newType !== 'pi') setCredentialSetup('login');
    setFormData(prev => ({
      ...prev,
      type: newType,
      // Update alias to new default if it was the previous default alias (for new agents)
      alias: prev.alias === prevDefaults.defaultAlias ? defaults.defaultAlias : prev.alias,
      dockerImage: defaults.dockerImage, // Docker image is predefined and not editable
      configPath: (
        (!isEditing && usesManagedPath)
        || isManagedAgentConfigPath(prev.configPath)
      ) && isAgentLoginSupported(newType)
        ? getManagedAgentConfigPath(prev.id!, newType)
        : (prev.configPath === prevDefaults.configPath || isManagedAgentConfigPath(prev.configPath))
          ? defaults.configPath
          : prev.configPath,
      supportedModels: defaults.defaultModels,
      defaultModel: defaults.defaultModels[0],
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
    setErrors(prev => ({ ...prev, configPath: '', apiKeys: '' }));
    setFormData(prev => ({
      ...prev,
      // Pasted credentials and API keys keep a managed (initially empty) dir, not the host one.
      configPath: (next === 'login' || next === 'paste' || next === 'apiKey') && isAgentLoginSupported(prev.type)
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

  const handleModelToggle = (modelId: string) => {
    setFormData(prev => {
      const isSelected = prev.supportedModels.includes(modelId);
      const newModels = isSelected
        ? prev.supportedModels.filter(m => m !== modelId)
        : [...prev.supportedModels, modelId];

      // If deselecting the current default model, pick the first remaining model
      let newDefaultModel = prev.defaultModel;
      if (isSelected && prev.defaultModel === modelId) {
        newDefaultModel = newModels[0] || undefined;
      }

      return { ...prev, supportedModels: newModels, defaultModel: newDefaultModel };
    });
  };

  const handleDefaultModelChange = (modelId: string) => {
    setFormData(prev => ({ ...prev, defaultModel: modelId }));
  };

  const handleSelectAllModels = () => {
    const allModels = buildSelectableModels(
      formData.type,
      [...(formData.type === 'opencode' ? discoveredOpenCodeModels : []), ...formData.supportedModels]
    ).map(m => m.id);
    setFormData(prev => ({ ...prev, supportedModels: allModels }));
  };

  const handleDeselectAllModels = () => {
    setFormData(prev => ({ ...prev, supportedModels: [] }));
  };

  const handleReasoningLevelChange = (
    modelId: string,
    level: ReasoningLevel | '',
  ) => {
    setFormData(prev => updateModelReasoningLevel(prev, modelId, level));
  };

  const validateForm = (): boolean => {
    const newErrors = validateAgentFormData(formData, existingAliases, agent?.alias, isEditing ? undefined : credentialSetup);
    if (!isEditing && credentialSetup === 'paste' && !pendingCredential?.value.trim()) {
      newErrors.pastedCredential = 'Paste a key or token, or choose another credential setup';
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || (!isEditing && typeUnsupported)) return;

    if (!validateForm()) {
      return;
    }

    // A new agent saves only the credentials of the setup it selected; an
    // edited agent shows (and keeps) its keys whatever the setup.
    const agentToSave = buildAgentConfig(isEditing
      ? formData
      : formDataForNewAgentCredentialSetup(formData, credentialSetup, envVarsForCredentialSetup(formData, credentialSetup)));

    const credential = pendingCredential?.value.trim() && showsPastedCredentials(formData.type, isEditing, credentialSetup)
      ? pendingCredential
      : undefined;
    onSave(agentToSave, {
      loginAfterSave: shouldLoginAfterSave(
        isEditing,
        credentialSetup,
        formData.type,
      ),
      ...(credential ? { credential } : {}),
    });
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg max-w-2xl w-full max-h-[90vh] flex flex-col border border-gray-300 shadow-lg">
        <div className="flex justify-between items-center px-4 py-3 border-b border-gray-200">
          <h3 className="text-base font-semibold text-gray-900">
            {isEditing ? 'Edit agent' : 'Add new agent'}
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

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-4 space-y-3">
          {showRuntime && <div>
            <label htmlFor="agent-execution-runtime" className="mb-1 block text-sm font-medium text-gray-700">Agent runtime <RuntimeBetaBadge runtime={runtimeName} /></label>
            <select id="agent-execution-runtime" value={formData.runtime || ''} disabled={runtimeOptions.length < 2}
              className="rounded-md border border-gray-300 bg-gray-50 px-2 py-1.5 text-sm"
              onChange={event => setFormData(current => ({ ...current, runtime: event.target.value || undefined }))}>
              <option value="">Instance default ({runtimeLabel(runtimeData.defaultRuntime)}{isBetaAgentRuntime(runtimeData.defaultRuntime) ? ' · Beta' : ''})</option>
              {runtimeOptions.map(kind => <option key={kind} value={kind}>{runtimeLabel(kind)}{isBetaAgentRuntime(kind) ? ' · Beta' : ''}</option>)}
            </select>
          </div>}
          <AgentTypeSelector value={formData.type} onChange={handleTypeChange} runtime={runtime} />

          <CliVersionSelector
            agentType={formData.type}
            restriction={cliRestriction}
            pinnedVersion={pinnedVersion}
            refusal={savedRuntime?.cliVersionRefusal && agent?.type === formData.type && agent?.cliVersionType === formData.cliVersionType && agent?.cliVersion === formData.cliVersion
              ? savedRuntime.cliVersionRefusal : undefined}
            cliVersionType={formData.cliVersionType || 'default'}
            cliVersion={formData.cliVersion}
            cliVersionResolved={formData.cliVersionResolved}
            versionData={versionData}
            versionLoading={versionLoading}
            onVersionTypeChange={handleVersionTypeChange}
            onVersionChange={handleVersionChange}
          />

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

          <AgentCredentialSetup
            isEditing={isEditing}
            type={formData.type}
            configPath={formData.configPath}
            credentialSetup={credentialSetup}
            configPathError={errors.configPath}
            onCredentialSetupChange={handleCredentialSetupChange}
            onConfigPathChange={configPath => {
              setFormData(prev => ({ ...prev, configPath }));
            }}
          />

          {showsPastedCredentials(formData.type, isEditing, credentialSetup) && (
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

          {formData.type === 'pi' && (
            <PiAgentFields
              supportedModels={formData.supportedModels}
              defaultModel={formData.defaultModel}
              envVars={formData.envVars || {}}
              showApiKeys={isEditing || credentialSetup === 'apiKey'}
              apiKeyError={errors.apiKeys}
              onEnvVarChange={(name, value) => setFormData(prev => ({ ...prev, envVars: { ...prev.envVars, [name]: value } }))}
              onAddModel={modelId => setFormData(prev => ({
                ...prev,
                supportedModels: [...prev.supportedModels, modelId],
                defaultModel: prev.defaultModel || modelId,
              }))}
              {...piDiscoveryFieldProps(isEditing, formData.id, piDiscovery)}
              onDiscovery={setPiDiscovery}
            />
          )}

          <ModelSelector
            agentType={formData.type} agentAlias={formData.alias}
            supportedModels={formData.supportedModels}
            defaultModel={formData.defaultModel}
            availableModelIds={formData.type === 'opencode' ? discoveredOpenCodeModels : undefined}
            modelDetails={piSelectorModelDetails(formData.type, formData.id, piDiscovery)}
            modelCustomLabels={formData.modelCustomLabels}
            modelReasoningLevels={formData.modelReasoningLevels}
            errors={errors}
            onModelToggle={handleModelToggle}
            onDefaultModelChange={handleDefaultModelChange}
            onSelectAll={handleSelectAllModels}
            onDeselectAll={handleDeselectAllModels}
            onCustomLabelChange={(modelId, label) => setFormData(prev => ({
              ...prev,
              modelCustomLabels: { ...prev.modelCustomLabels, [modelId]: label }
            }))}
            onReasoningLevelChange={handleReasoningLevelChange}
          />

          <AgentEnabledToggle checked={formData.enabled} onChange={enabled => setFormData(prev => ({ ...prev, enabled }))} />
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
            disabled={saving || (!isEditing && typeUnsupported)}
            className="px-3 py-1.5 text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300 rounded-md transition-colors"
          >
            {getAgentSubmitLabel(
              saving,
              isEditing,
              credentialSetup,
              formData.type,
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default AgentConfigModal;
