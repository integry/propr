import React from 'react';
import { getReasoningLevelsForAgentType, type ReasoningLevel } from '@propr/shared';
import { getModelDisplayName } from '../../utils/modelDisplay';
import { AgentType } from '../../config/modelDefinitions';
import { buildSelectableModels, getModelGithubLabel } from './modelSelectionHelpers';
import { buildReasoningLevelSelectOptions, formatReasoningLevelOption } from './reasoningLevelOptions';

// GitHub icon component
const GitHubIcon: React.FC<{ className?: string }> = ({ className = "w-4 h-4" }) => (
  <svg className={className} fill="currentColor" viewBox="0 0 24 24">
    <path fillRule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" clipRule="evenodd" />
  </svg>
);

export interface ModelGroup {
  label: string;
  modelIds: string[];
  unavailable?: boolean;
  disableDefaults?: boolean;
}

export interface ModelSelectorProps {
  agentType: AgentType;
  agentAlias: string;
  supportedModels: string[];
  defaultModel?: string;
  availableModelIds?: string[];
  groups?: ModelGroup[];
  /** Context window from discovery when the static catalog lacks one. */
  modelDetails?: Record<string, { contextWindow?: string }>;
  modelCustomLabels?: Record<string, string>;
  modelReasoningLevels?: Record<string, ReasoningLevel>;
  errors: Record<string, string>;
  onModelToggle: (modelId: string) => void;
  onDefaultModelChange: (modelId: string) => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  onCustomLabelChange: (modelId: string, label: string) => void;
  onReasoningLevelChange: (modelId: string, level: ReasoningLevel | '') => void;
}

const modelHeading = (type: AgentType) => type === 'dot' ? 'Primary Dot model' : 'Supported models';

function defaultModelTitle(isSupported: boolean, unavailable: boolean): string {
  if (unavailable) return 'Log in to this provider to set its model as default';
  return isSupported ? 'Set as default model' : 'Enable this model to set as default';
}

const ModelSelector: React.FC<ModelSelectorProps> = ({
  agentType, agentAlias, supportedModels, defaultModel, availableModelIds = [], groups, modelDetails, modelCustomLabels, modelReasoningLevels,
  errors, onModelToggle, onDefaultModelChange, onSelectAll, onDeselectAll, onCustomLabelChange,
  onReasoningLevelChange
}) => {
  const renderModel = (model: ReturnType<typeof buildSelectableModels>[number], unavailable: boolean, defaultDisabled: boolean) => {
    const modelName = groups && !unavailable ? getModelDisplayName(model.id) : model.name;
    const contextWindow = model.contextWindow || modelDetails?.[model.id]?.contextWindow;
    const isSupported = supportedModels.includes(model.id);
    const isDefault = defaultModel === model.id;
    const modelCustomLabel = modelCustomLabels?.[model.id] || '';
    const supportedReasoningLevels = getReasoningLevelsForAgentType(agentType, model.id);
    const modelReasoningLevel = modelReasoningLevels?.[model.id] || '';
    const reasoningLevelOptions = buildReasoningLevelSelectOptions(modelReasoningLevel, supportedReasoningLevels);
    const showRoutingLabels = agentType !== 'pi' || !model.githubLabel.startsWith('llm-pi~');
    const githubLabel = showRoutingLabels && getModelGithubLabel(agentType, agentAlias, model);

    return (
      <div key={model.id} className="py-2 px-2 hover:bg-gray-100 rounded">
        <div className="flex items-center gap-3">
          <input
            type="checkbox"
            checked={isSupported}
            onChange={() => onModelToggle(model.id)}
            aria-label={modelName}
            className="h-4 w-4 text-primary-600 border-gray-300 rounded focus:ring-primary-500 cursor-pointer"
          />
          <input
            type="radio"
            name="defaultModel"
            checked={isDefault}
            disabled={!isSupported || defaultDisabled}
            aria-label={`Set ${modelName} as default`}
            onChange={() => onDefaultModelChange(model.id)}
            className="h-4 w-4 text-primary-600 border-gray-300 focus:ring-primary-500 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            title={defaultModelTitle(isSupported, defaultDisabled)}
          />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-gray-900">{modelName}</span>
              {contextWindow && (
                <span className="px-1.5 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 text-[10px] rounded font-medium">
                  {contextWindow}
                </span>
              )}
            </div>
            {showRoutingLabels && (
              <div className="text-xs text-blue-600 mt-0.5">alias: {model.shortAlias}</div>
            )}
          </div>
          <div className="flex flex-col items-end gap-0.5">
            {githubLabel && <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-purple-100 text-purple-700 text-xs rounded font-mono whitespace-nowrap">
              <GitHubIcon className="w-3 h-3" />
              {githubLabel}
            </span>}
            {isSupported && (
              <input
                type="text"
                value={modelCustomLabel}
                onChange={(e) => onCustomLabelChange(model.id, e.target.value)}
                aria-label={`Custom label for ${modelName}`}
                placeholder="custom-label"
                className="w-32 px-1.5 py-0.5 text-xs bg-white text-gray-700 border border-gray-300 rounded focus:ring-1 focus:ring-primary-500 focus:border-primary-500 placeholder:text-gray-400"
              />
            )}
          </div>
        </div>
        {isSupported && supportedReasoningLevels.length > 0 && (
          <div className="mt-2 ml-14 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
            <label
              className="text-xs font-medium text-gray-600"
              htmlFor={`reasoning-level-${model.id}`}
            >
              Reasoning
            </label>
            <select
              id={`reasoning-level-${model.id}`}
              aria-label={`Reasoning level for ${modelName}`}
              value={modelReasoningLevel}
              onChange={(event) => onReasoningLevelChange(
                model.id,
                event.target.value as ReasoningLevel | ''
              )}
              className="min-w-0 rounded border-gray-300 bg-white px-2 py-1 text-xs focus:border-primary-500 focus:ring-primary-500"
            >
              <option value="">System default</option>
              {reasoningLevelOptions.map(level => (
                <option key={level} value={level}>
                  {formatReasoningLevelOption(level, agentType, model.id)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    );
  };

  return <div>
    {!groups && (
      <div className="mb-1.5 flex justify-between">
        <span className="text-sm font-medium text-gray-700">{modelHeading(agentType)}</span>
        <div className="flex gap-2">
          <button type="button" onClick={onSelectAll} className="text-xs font-medium text-primary-600 hover:text-primary-800">Select all</button>
          <span className="text-gray-300">|</span>
          <button type="button" onClick={onDeselectAll} className="text-xs font-medium text-gray-500 hover:text-gray-700">Deselect all</button>
        </div>
      </div>
    )}
    {(!groups || groups.length > 0) && (
      <div className={`max-h-80 overflow-y-auto rounded-md border bg-gray-50 ${errors.supportedModels ? 'border-red-500' : 'border-gray-300'}`}>
        {groups ? groups.map(group => {
          const unavailable = Boolean(group.unavailable);
          const defaultDisabled = unavailable || Boolean(group.disableDefaults);
          const rows = buildSelectableModels(agentType, group.modelIds, false).map(model => renderModel(model, unavailable, defaultDisabled));
          return group.unavailable ? (
            <details key={group.label}>
              <summary className="cursor-pointer bg-gray-100 px-3 py-2 text-sm font-medium text-gray-700">{group.label}</summary>
              {rows}
            </details>
          ) : (
            <section key={group.label} aria-label={group.label}>
              <h4 className="sticky top-0 border-b border-gray-200 bg-gray-100 px-3 py-1.5 text-xs font-semibold text-gray-600">{group.label}</h4>
              {rows}
            </section>
          );
        }) : buildSelectableModels(agentType, [...availableModelIds, ...supportedModels, ...(defaultModel ? [defaultModel] : [])])
          .map(model => renderModel(model, false, false))}
      </div>
    )}
    {errors.supportedModels && <p className="mt-1 text-xs text-red-600">{errors.supportedModels}</p>}
    {(!groups || groups.length > 0) && (
      <p className="mt-1 text-xs text-gray-500">
        Checkboxes enable models, radio buttons select the default. Custom labels allow alternative trigger names.
        Reasoning overrides take precedence over the system setting.
      </p>
    )}
  </div>;
};

export default ModelSelector;
