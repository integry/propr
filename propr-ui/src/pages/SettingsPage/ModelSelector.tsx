import React, { useId, useState } from 'react';
import { getReasoningLevelsForAgentType, type ReasoningLevel } from '@propr/shared';
import { getModelDisplayName } from '../../utils/modelDisplay';
import type { AgentType, ModelInfo } from '../../config/modelDefinitions';
import { buildSelectableModels, buildStandardSelectableModels, getModelGithubLabel } from './modelSelectionHelpers';
import { buildReasoningLevelSelectOptions, formatReasoningLevelOption } from './reasoningLevelOptions';

// GitHub icon component
const GitHubIcon: React.FC<{ className?: string }> = ({ className = "w-4 h-4" }) => (
  <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 24 24">
    <path fillRule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" clipRule="evenodd" />
  </svg>
);

import type { CatalogModel } from '../../api/modelCatalogApi';
import { modelNeedsUpgrade } from './CatalogInventoryContext';

export interface ModelGroup {
  label: string;
  modelIds: string[];
  unavailable?: boolean;
  disableDefaults?: boolean;
}

export interface ModelSelectorProps {
  agentType: AgentType;
  compact?: boolean;
  agentAlias: string;
  supportedModels: string[];
  defaultModel?: string;
  availableModelIds?: string[];
  catalogRows?: CatalogModel[];
  effectiveVersion?: string;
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

function retentionNoteId(agentType: AgentType, modelId: string, group: string): string | undefined {
  const applies = (agentType === 'claude' && modelId === 'claude-opus-5-6')
    || (agentType === 'pi' && modelId === 'pi-anthropic/claude-opus-5-6');
  return applies ? `${group}-opus56-retention` : undefined;
}

function ModelRetentionNote({ id }: { id?: string }) {
  if (!id) return null;
  return <p id={id} className="mt-1 text-xs text-slate-600">
    Requires 30-day data retention unless Anthropic confirms your organization qualifies for zero data retention (ZDR).
  </p>;
}

function modelControls(upgrade: boolean, enabled: boolean, isDefault: boolean, unavailable: boolean) {
  return { disableEnable: upgrade && !enabled, disableDefault: !enabled || unavailable || (upgrade && !isDefault) };
}

function MinimumVersion({ minimum, upgrade }: { minimum?: string; upgrade: boolean }) {
  if (!minimum) return null;
  return <span className="block text-[11px] text-slate-600">Minimum CLI: {minimum}.
    {upgrade && ' Choose a newer CLI version and rebuild the agent image before enabling this model.'}</span>;
}

function rowName(model: ModelInfo, group: boolean, catalog: ReadonlyMap<string, CatalogModel>) {
  return catalog.get(model.id)?.name ?? (group ? getModelDisplayName(model.id) : model.name);
}

const NARROW_LABEL = 'block text-[11px] font-medium text-slate-600 sm:hidden';

interface ModelTriggerFieldProps {
  modelName: string;
  isSupported: boolean;
  githubLabel?: string;
  modelCustomLabel: string;
  triggerIsRevealed: boolean;
  onToggleTrigger: () => void;
  onChange: (label: string) => void;
}

function ModelTriggerField({
  modelName, isSupported, githubLabel, modelCustomLabel, triggerIsRevealed, onToggleTrigger, onChange,
}: ModelTriggerFieldProps) {
  if (!isSupported && !githubLabel) return null;
  return (
    <>
    <span className={NARROW_LABEL}>GitHub trigger</span>
    <div className="flex min-w-0 items-center gap-1">
      {githubLabel && (
        <button
          type="button"
          aria-expanded={Boolean(triggerIsRevealed)}
          aria-label={`Generated GitHub trigger for ${modelName}`}
          title="Show the full generated trigger"
          onClick={onToggleTrigger}
          className="flex size-6 shrink-0 items-center justify-center rounded text-slate-600 hover:bg-slate-100 focus:ring-1 focus:ring-primary-500"
        >
          <GitHubIcon className="size-3" />
        </button>
      )}
      <input
        type="text"
        value={modelCustomLabel}
        onChange={event => onChange(event.target.value)}
        aria-label={`Custom label for ${modelName}`}
        placeholder={githubLabel || 'No custom label'}
        title={githubLabel ? `Generated trigger: ${githubLabel}` : undefined}
        disabled={!isSupported}
        className="w-full min-w-0 rounded border border-slate-200 bg-white px-1.5 py-1 font-mono text-xs text-slate-900 placeholder:text-slate-600 focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50"
      />
      {isSupported && modelCustomLabel && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label={`Reset GitHub label for ${modelName}`}
          title="Clear the custom trigger"
          className="shrink-0 rounded px-1 text-slate-600 hover:bg-slate-100 focus:ring-1 focus:ring-primary-500"
        >↺</button>
      )}
    </div>
    {triggerIsRevealed && (
      <code className="mt-1 block select-all break-all leading-snug text-slate-700">{githubLabel}</code>
    )}
  </>
  );
}

const ModelSelector: React.FC<ModelSelectorProps> = ({
  agentType, compact = false, agentAlias, supportedModels, defaultModel, availableModelIds = [], catalogRows, effectiveVersion, groups, modelDetails, modelCustomLabels, modelReasoningLevels,
  errors, onModelToggle, onDefaultModelChange, onSelectAll, onDeselectAll, onCustomLabelChange,
  onReasoningLevelChange
}) => {
  const defaultGroupName = useId();
  const [revealedTrigger, setRevealedTrigger] = useState<string>();
  const catalogById = React.useMemo(() => new Map(catalogRows?.map(row => [row.id, row])), [catalogRows]);
  const cell = 'min-w-0 px-3 py-1.5 sm:table-cell sm:px-2';
  const renderModel = (model: ReturnType<typeof buildSelectableModels>[number], unavailable: boolean, defaultDisabled: boolean) => {
    const modelName = rowName(model, Boolean(groups) && !unavailable, catalogById);
    const contextWindow = model.contextWindow || modelDetails?.[model.id]?.contextWindow;
    const isSupported = supportedModels.includes(model.id);
    const needsUpgrade = modelNeedsUpgrade(model, effectiveVersion);
    const isDefault = defaultModel === model.id;
    const retentionNote = retentionNoteId(agentType, model.id, defaultGroupName);
    const controls = modelControls(needsUpgrade, isSupported, isDefault, defaultDisabled);
    const modelCustomLabel = modelCustomLabels?.[model.id] || '';
    const supportedReasoningLevels = getReasoningLevelsForAgentType(agentType, model.id);
    const modelReasoningLevel = modelReasoningLevels?.[model.id] || '';
    const reasoningLevelOptions = buildReasoningLevelSelectOptions(modelReasoningLevel, supportedReasoningLevels);
    const showRoutingLabels = agentType !== 'pi' || !model.githubLabel.startsWith('llm-pi~');
    const githubLabel = showRoutingLabels && getModelGithubLabel(agentType, agentAlias, model);
    const triggerIsRevealed = githubLabel && revealedTrigger === model.id;

    return (
      <tr key={model.id} role="row" className="grid grid-cols-2 border-b border-slate-100 last:border-b-0 hover:bg-slate-50 sm:table-row">
        <td role="cell" className={`${cell} order-2 sm:w-12 sm:text-center`}>
          <label className="flex items-center gap-2 sm:justify-center">
            <input
              type="checkbox"
              checked={isSupported}
              disabled={controls.disableEnable}
              onChange={() => onModelToggle(model.id)}
              aria-label={modelName}
              aria-describedby={retentionNote}
              className="size-4 accent-primary-600 focus:ring-primary-500 cursor-pointer"
            />
            <span className={NARROW_LABEL}>Use</span>
          </label>
        </td>
        <td role="cell" className={`${cell} order-3 sm:w-16 sm:text-center`}>
          <label className="flex items-center gap-2 sm:justify-center">
            <input
              type="radio"
              name={defaultGroupName}
              checked={isDefault}
              disabled={controls.disableDefault}
              aria-label={`Set ${modelName} as default`}
              aria-describedby={retentionNote}
              onChange={() => onDefaultModelChange(model.id)}
              className="size-4 accent-primary-600 focus:ring-primary-500 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              title={defaultModelTitle(isSupported, defaultDisabled)}
            />
            <span className={NARROW_LABEL}>Default</span>
          </label>
        </td>
        <th scope="row" role="rowheader" className={`${cell} order-1 col-span-2 text-left font-normal`}>
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="break-words [overflow-wrap:anywhere] font-medium text-slate-900">{modelName}</span>
            {contextWindow && (
              <span className="rounded border border-slate-200 bg-slate-50 px-1 font-mono text-[11px] text-slate-700">
                {contextWindow}
              </span>
            )}
            {showRoutingLabels && <span className="break-all font-mono text-[11px] text-slate-600" title="Model alias">{model.shortAlias}</span>}
          </div>
          <ModelRetentionNote id={retentionNote} />
          <MinimumVersion minimum={model.minAgentVersion} upgrade={needsUpgrade} />
        </th>
        {!compact && <td role="cell" className={`${cell} order-4 col-span-2 sm:w-[27%]`}>
          <ModelTriggerField modelName={modelName} isSupported={isSupported} githubLabel={githubLabel || undefined}
            modelCustomLabel={modelCustomLabel} triggerIsRevealed={Boolean(triggerIsRevealed)}
            onToggleTrigger={() => setRevealedTrigger(triggerIsRevealed ? undefined : model.id)}
            onChange={label => onCustomLabelChange(model.id, label)} />
        </td>}
        {!compact && <td role="cell" className={`${cell} order-5 col-span-2 sm:w-[25%]`}>
          {isSupported && supportedReasoningLevels.length > 0 && <>
            <span className={NARROW_LABEL}>Reasoning</span>
            <select
              aria-label={`Reasoning level for ${modelName}`}
              title="Without an override, use the instance or provider setting."
              value={modelReasoningLevel}
              onChange={event => onReasoningLevelChange(model.id, event.target.value as ReasoningLevel | '')}
              className="w-full min-w-0 rounded border border-slate-200 bg-white px-2 py-1 text-xs focus:border-primary-500 focus:ring-1 focus:ring-primary-500"
            >
              <option value="">Use configured effort</option>
              {reasoningLevelOptions.map(level => (
                <option key={level} value={level}>
                  {formatReasoningLevelOption(level, agentType, model.id)}
                </option>
              ))}
            </select>
          </>}
        </td>}
      </tr>
    );
  };

  const modelTable = (rows: React.ReactNode, label: string) => (
    <table role="table" aria-label={label} className="block w-full table-fixed text-left text-xs sm:table">
      <thead role="rowgroup" className="sr-only sm:not-sr-only sm:table-header-group">
        <tr role="row" className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
          <th role="columnheader" scope="col" className="w-12 py-2 text-center">Use</th>
          <th role="columnheader" scope="col" className="w-16 py-2 text-center">Default</th>
          <th role="columnheader" scope="col" className="px-2 py-2">Model</th>
          {!compact && <th role="columnheader" scope="col" className="w-[28%] px-2 py-2">GitHub trigger</th>}
          {!compact && <th role="columnheader" scope="col" className="w-[25%] px-2 py-2">Reasoning</th>}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block sm:table-row-group">{rows}</tbody>
    </table>
  );

  return <div>
    <p className="mb-1.5 text-xs text-slate-600">Effective CLI: {effectiveVersion ?? 'unknown'}.</p>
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
      <div className={`rounded-md border bg-white ${errors.supportedModels ? 'border-red-500' : 'border-gray-300'}`}>
        {groups ? groups.map(group => {
          const unavailable = Boolean(group.unavailable);
          const defaultDisabled = unavailable || Boolean(group.disableDefaults);
          const rows = buildSelectableModels(agentType, group.modelIds, false).map(model => renderModel(catalogById.get(model.id) ?? model, unavailable, defaultDisabled));
          return group.unavailable ? (
            <details key={group.label}>
              <summary className="cursor-pointer bg-gray-100 px-3 py-2 text-sm font-medium text-gray-700">{group.label}</summary>
              {modelTable(rows, group.label)}
            </details>
          ) : (
            <section key={group.label} aria-label={group.label}>
              <h4 className="border-b border-gray-200 bg-gray-100 px-3 py-1.5 text-xs font-semibold text-gray-600">{group.label}</h4>
              {modelTable(rows, group.label)}
            </section>
          );
        }) : modelTable(buildStandardSelectableModels(agentType, availableModelIds, supportedModels, defaultModel, catalogRows)
          .map(model => renderModel(model, false, false)), 'Supported models')}
      </div>
    )}
    {errors.supportedModels && <p className="mt-1 text-xs text-red-600">{errors.supportedModels}</p>}

  </div>;
};

export default ModelSelector;
