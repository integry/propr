import { accountGroupLabel, savedSelectionLabel } from '../../utils/accountGroupLabel';
import { formatModelName } from '../../utils/modelDisplay';
import React, { useMemo, useState, useEffect } from 'react';
import type { InstanceCatalogAgent } from '@propr/shared';
import { AgentModelPair } from '../../api/planIssuesApi';
import { MODEL_INFO_MAP } from '../../config/modelDefinitions';
import { AgentModelPairWithDisplay } from './agentModelSelectorUtils';
import { MultiSelectMode, SingleSelectMode } from './AgentModelSelectorParts';

interface AgentModelSelectorProps {
  agents: InstanceCatalogAgent[];
  selectedAgent: string | null;
  selectedModel: string | null;
  onAgentChange: (agentAlias: string | null) => void;
  onModelChange: (modelName: string | null) => void;
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  /** Multi-select mode support */
  isMulti?: boolean;
  onMultiToggle?: (isMulti: boolean) => void;
  selectedModels?: AgentModelPair[];
  onMultiModelChange?: (models: AgentModelPair[]) => void;
  /** Callback when user confirms multi-selection */
  onMultiConfirm?: () => void;
  /** Automatically open the multi-select dropdown when switching to multi mode */
  autoOpenMultiDropdown?: boolean;
  /** Keep multi-model choices in the layout of an enclosing scrollable dialog. */
  inlineMultiDropdown?: boolean;
  /** Label for an agent option; defaults to its alias. */
  formatAgentLabel?: (agent: InstanceCatalogAgent) => string;
  /** Text of the empty agent option; defaults to "Select Agent". */
  agentPlaceholder?: string;
  /** Provider whose logo the empty agent option shows, when it stands for a known agent. */
  agentPlaceholderProvider?: string;
  /** Accessible name of the agent select, matching the field label it sits under. */
  agentLabel?: string;
  /** Stretch the selects to the width of the field, one under the other. */
  fullWidth?: boolean;
}

export const AgentModelSelector: React.FC<AgentModelSelectorProps> = ({
  agents,
  selectedAgent,
  selectedModel,
  onAgentChange,
  onModelChange,
  disabled = false,
  compact = false,
  className = '',
  isMulti = false,
  onMultiToggle,
  selectedModels = [],
  onMultiModelChange,
  onMultiConfirm,
  autoOpenMultiDropdown = false,
  inlineMultiDropdown = false,
  formatAgentLabel,
  agentPlaceholder,
  agentPlaceholderProvider,
  agentLabel,
  fullWidth = false,
}) => {
  const [multiDropdownOpen, setMultiDropdownOpen] = useState(autoOpenMultiDropdown && isMulti);

  // Auto-open dropdown when switching to multi mode
  useEffect(() => {
    if (isMulti && autoOpenMultiDropdown) {
      setMultiDropdownOpen(true);
    }
  }, [isMulti, autoOpenMultiDropdown]);

  const enabledAgents = useMemo(() =>
    agents.filter(agent => agent.enabled),
    [agents]
  );

  const availableModels = useMemo(() => {
    if (!selectedAgent) return [];
    const agent = enabledAgents.find(a => a.alias === selectedAgent);
    return agent?.supportedModels || [];
  }, [selectedAgent, enabledAgents]);

  const allAgentModelPairs = useMemo(() => {
    const pairs: AgentModelPairWithDisplay[] = [];
    enabledAgents.forEach(agent => {
      (agent.supportedModels || []).forEach(modelId => {
        const modelInfo = MODEL_INFO_MAP[modelId];
        pairs.push({
          agent_alias: agent.alias,
          model_name: modelId,
          displayName: `${accountGroupLabel(agent) ?? agent.alias} / ${modelInfo?.name || formatModelName(modelId)}`
        });
      });
    });
    return pairs;
  }, [enabledAgents]);

  const handleAgentChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;

    if (value === '__multi__') {
      onMultiToggle?.(true);
      return;
    }

    const newAgent = value || null;
    onAgentChange(newAgent);

    if (newAgent) {
      const agent = enabledAgents.find(a => a.alias === newAgent);
      if (agent?.defaultModel) {
        onModelChange(agent.defaultModel);
      } else if (agent?.supportedModels?.length) {
        onModelChange(agent.supportedModels[0]);
      } else {
        onModelChange(null);
      }
    } else {
      onModelChange(null);
    }
  };

  const handleModelChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    onModelChange(e.target.value || null);
  };

  const handleMultiModelToggle = (pair: AgentModelPair) => {
    if (!onMultiModelChange) return;
    const exists = selectedModels.some(
      m => m.agent_alias === pair.agent_alias && m.model_name === pair.model_name
    );
    if (exists) {
      onMultiModelChange(selectedModels.filter(
        m => !(m.agent_alias === pair.agent_alias && m.model_name === pair.model_name)
      ));
    } else {
      onMultiModelChange([...selectedModels, pair]);
    }
  };

  const handleBackToSingle = () => {
    onMultiToggle?.(false);
    onMultiModelChange?.([]);
  };

  if (enabledAgents.length === 0 && !selectedAgent && selectedModels.length === 0) {
    return (
      <div className={`text-sm text-gray-500 italic ${className}`}>
        No agents configured
      </div>
    );
  }

  if (isMulti) {
    return (
      <MultiSelectMode
        inlineDropdown={inlineMultiDropdown}
        compact={compact}
        disabled={disabled}
        className={className}
        selectedModels={selectedModels}
        allAgentModelPairs={[...allAgentModelPairs, ...selectedModels.filter(p => !allAgentModelPairs.some(a => a.agent_alias === p.agent_alias && a.model_name === p.model_name)).map(p => ({ ...p, displayName: `${savedSelectionLabel(`${p.agent_alias}:${p.model_name}`)} (unavailable)` }))]}
        multiDropdownOpen={multiDropdownOpen}
        setMultiDropdownOpen={setMultiDropdownOpen}
        onMultiModelToggle={handleMultiModelToggle}
        onBackToSingle={handleBackToSingle}
        onConfirm={onMultiConfirm}
      />
    );
  }

  return (
    <SingleSelectMode
      compact={compact}
      disabled={disabled}
      className={className}
      selectedAgent={selectedAgent}
      selectedModel={selectedModel}
      enabledAgents={enabledAgents}
      availableModels={availableModels}
      onAgentChange={handleAgentChange}
      onModelChange={handleModelChange}
      showMultiOption={!!onMultiToggle && enabledAgents.length > 0}
      formatAgentLabel={formatAgentLabel}
      agentPlaceholder={agentPlaceholder}
      agentPlaceholderProvider={agentPlaceholderProvider}
      agentLabel={agentLabel}
      fullWidth={fullWidth}
    />
  );
};

export default AgentModelSelector;
