import { reservedAccountAlias } from '@propr/shared';
import { accountGroupLabel, savedSelectionLabel } from '../../utils/accountGroupLabel';
import React, { useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles, ChevronDown, Check } from 'lucide-react';
import { ProviderLogo } from '../ui/ProviderLogo';
import { formatModelName } from '../../utils/modelDisplay';
import { useAgentsLoader, type PlannerConfig } from './setupWizardHooks';
import { getEstimatedIssueText } from './setupWizardUtils';
import { useAnchoredPopover } from './useAnchoredPopover';
import { useInstanceDefaultModel } from './useInstanceDefaultModel';

// Generate button content - extracted to reduce cyclomatic complexity
export const GenerateButtonContent: React.FC<{
  isNewMode: boolean;
  isCreating: boolean;
  isGenerating: boolean;
  issueCountText: string;
}> = ({ isNewMode, isCreating, isGenerating, issueCountText }) => {
  if (isNewMode && isCreating) {
    return (
      <>
        <div className="w-4 h-4 flex-shrink-0 border-2 border-white border-t-transparent rounded-full animate-spin" />
        <span>Creating...</span>
      </>
    );
  }
  if (!isNewMode && isGenerating) {
    return (
      <>
        <div className="w-4 h-4 flex-shrink-0 border-2 border-white border-t-transparent rounded-full animate-spin" />
        <span>Generating...</span>
      </>
    );
  }
  return (
    <>
      <Sparkles className="w-4 h-4 flex-shrink-0" />
      {/* The selected Break-plan pill already shows the estimate, so narrow docks drop it to keep the model name readable. */}
      <span>Generate Plan<span className="hidden 2xl:inline"> ({issueCountText})</span></span>
    </>
  );
};

const splitModelValue = (value: string): { agent: string | null; model: string } => {
  const separator = value.indexOf(':');
  return separator === -1 ? { agent: null, model: value } : { agent: value.slice(0, separator), model: value.slice(separator + 1) };
};

const modelDisplayName = (modelId: string) => formatModelName(modelId);

interface ModelMenuOption {
  value: string;
  agent: string | null;
  modelId?: string;
  agentType?: string;
  label: string;
  secondary?: string;
}

/** The "no explicit model" choice, named after the model it resolves to. */
const buildDefaultOption = (planDefault: string | null | undefined, instanceDefault: string | null | undefined): { option: ModelMenuOption; name: string | null; resolved: string | null } => {
  const resolved = planDefault || instanceDefault || null;
  const parts = resolved ? splitModelValue(resolved) : null;
  const name = parts ? modelDisplayName(parts.model) : null;
  return {
    name,
    resolved,
    option: { value: '', agent: parts?.agent ?? null, modelId: parts?.model, label: name ? `${name} (Default)` : 'Configured Default', secondary: parts?.agent ?? undefined },
  };
};

/**
 * True when an explicit "agent:model" pick is the same model the default row already runs.
 * A bare-label default does not say which agent serves it, so it never hides any agent's entry.
 */
const isSameAsDefault = (value: string, resolvedDefault: string | null): boolean => {
  if (!resolvedDefault) return false;
  const defaultParts = splitModelValue(resolvedDefault);
  if (!defaultParts.agent) return false;
  const parts = splitModelValue(value);
  return parts.model === defaultParts.model && parts.agent === defaultParts.agent;
};

/**
 * Both the button and the menu say "(Default)". It never shows a bare "Default": while the instance default loads it says so instead.
 */
const getButtonLabel = (selectedModel: string | null, defaultName: string | null, isResolvingDefault: boolean): string => {
  if (selectedModel) return modelDisplayName(selectedModel);
  if (defaultName) return `${defaultName} (Default)`;
  return isResolvingDefault ? 'Resolving model…' : 'Configured Default';
};

/** The default row first, then every agent model except the default's own explicit twin, which would be a no-op duplicate. */
const buildModelOptions = (defaultOption: ModelMenuOption, enabledAgents: ReturnType<typeof useAgentsLoader>, resolvedDefault: string | null): ModelMenuOption[] => [
  defaultOption,
  ...enabledAgents.flatMap(agent =>
    (agent.supportedModels || []).map(modelId => ({
      value: `${agent.alias}:${modelId}`,
      agent: agent.alias,
      agentType: agent.type,
      modelId,
      label: modelDisplayName(modelId),
      secondary: accountGroupLabel(agent) ?? agent.alias,
    }))
  ).filter(option => !isSameAsDefault(option.value, resolvedDefault)),
];

const toSelectedValue = (generationModel: string | null, resolvedDefault: string | null): string =>
  generationModel && !isSameAsDefault(generationModel, resolvedDefault) ? generationModel : '';

// A full-width selector keeps the "Model:" label at every width and lets the name use the whole row.
const FULL_WIDTH_LAYOUT = { row: 'w-full', label: '', trigger: 'flex-1' };
const INLINE_LAYOUT = { row: 'flex-1 sm:flex-initial', label: 'hidden sm:inline', trigger: 'max-w-[240px]' };

const ModelLabel: React.FC<{ disabled: boolean; className: string }> = ({ disabled, className }) => (
  <span className={`${disabled ? 'text-gray-400' : 'text-gray-500'} ${className} text-xs`}>Model:</span>
);

const ModelMenuOptions: React.FC<{
  options: ModelMenuOption[];
  selectedValue: string;
  onChoose: (value: string) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
}> = ({ options, selectedValue, onChoose, onKeyDown }) => (
  <>
    {options.map(option => {
      const isSelected = option.value === selectedValue;
      return (
        <button
          key={option.value || 'default'}
          type="button"
          role="option"
          aria-selected={isSelected}
          autoFocus={isSelected}
          onClick={() => onChoose(option.value)}
          onKeyDown={onKeyDown}
          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs focus:outline-none focus:bg-slate-100 hover:bg-slate-50 ${isSelected ? 'font-medium text-slate-900' : 'text-slate-700'}`}
        >
          <Check className={`w-3.5 h-3.5 flex-shrink-0 ${isSelected ? 'text-teal-600' : 'invisible'}`} aria-hidden="true" />
          {option.agent && <ProviderLogo provider={option.agent} agentType={option.agentType} modelId={option.modelId} className="w-3.5 h-3.5 flex-shrink-0" />}
          <span className="whitespace-nowrap">{option.label}</span>
          {option.secondary && <span className="ml-auto pl-4 font-mono text-[11px] text-slate-400">{option.secondary}</span>}
        </button>
      );
    })}
  </>
);

function plannerTriggerAgent(selectedParts: ReturnType<typeof splitModelValue> | null, defaultOption: ModelMenuOption) {
  return selectedParts ? selectedParts.agent : defaultOption.agent;
}

function PlannerModelTriggerLogo({ selectedParts, defaultOption, enabledAgents, disabled }: {
  selectedParts: ReturnType<typeof splitModelValue> | null;
  defaultOption: ModelMenuOption;
  enabledAgents: ReturnType<typeof useAgentsLoader>;
  disabled: boolean;
}) {
  const agent = plannerTriggerAgent(selectedParts, defaultOption);
  if (!agent) return null;
  const agentType = enabledAgents.find(candidate => candidate.alias === agent)?.type;
  return <ProviderLogo provider={agent} agentType={agentType} modelId={selectedParts?.model ?? defaultOption.modelId}
    className={`w-4 h-4 flex-shrink-0 ${disabled ? 'opacity-40 grayscale' : ''}`} />;
}

function missingGroupSelection(value: string | null | undefined, enabledAgents: ReturnType<typeof useAgentsLoader>): boolean {
  if (!value) return false;
  const [alias, ...rest] = value.split(':');
  if (!reservedAccountAlias(alias)) return false;
  const model = rest.join(':');
  return !enabledAgents.some(agent => agent.alias === alias && (!model || agent.supportedModels.includes(model)));
}

function buildPlannerSelection(generationModel: string | null, defaultModel: string | null | undefined,
  instanceDefaultModel: string | null | undefined, enabledAgents: ReturnType<typeof useAgentsLoader>) {
  const { option: defaultOption, name: defaultName, resolved: resolvedDefault } = buildDefaultOption(defaultModel, instanceDefaultModel);
  const missing = (value: string | null | undefined) => missingGroupSelection(value, enabledAgents);
  const effective = generationModel || resolvedDefault;
  if (!enabledAgents.length && !missing(effective)) return null;
  const options = buildModelOptions(defaultOption, enabledAgents, resolvedDefault);
  if (resolvedDefault && missing(resolvedDefault)) defaultOption.label = `${savedSelectionLabel(resolvedDefault)} (unavailable default)`;
  if (generationModel && missing(generationModel) && generationModel !== resolvedDefault) options.splice(1, 0, {
    value: generationModel, agent: generationModel.split(':')[0], label: `${savedSelectionLabel(generationModel)} (unavailable)`,
  });
  const selectedValue = toSelectedValue(generationModel, resolvedDefault);
  const selectedParts = selectedValue ? splitModelValue(selectedValue) : null;
  const buttonAgent = plannerTriggerAgent(selectedParts, defaultOption);
  const buttonLabel = effective && missing(effective) ? `${savedSelectionLabel(effective)} (unavailable)`
    : getButtonLabel(selectedParts?.model ?? null, defaultName, !defaultModel && instanceDefaultModel === undefined);
  return { defaultOption, options, selectedValue, selectedParts, buttonAgent, buttonLabel };
}

/**
 * Plan generation / refinement model picker. The "use the default" choice always names the
 * model it resolves to — "Claude Opus 5.5 (Default)" — so nobody has to guess which model
 * (and price tier) a generation call will run on.
 */
export const ModelSelector: React.FC<{
  agents: ReturnType<typeof useAgentsLoader>;
  generationModel: string | null;
  onModelChange: (value: string | null) => void;
  /** Plan-level model used when nothing is selected; falls back to the instance default. */
  defaultModel?: string | null;
  disabled?: boolean;
  /** Fills its row with the "Model:" label visible at every width, for stacked (mobile) layouts. */
  fullWidth?: boolean;
  /** Drops the "Model:" label when the surrounding settings row already labels it. */
  hideLabel?: boolean;
  /** Wraps a model name that does not fit (enlarged text in a narrow pane) instead of truncating it. */
  wrapLabel?: boolean;
}> = ({ agents, generationModel, onModelChange, defaultModel, disabled = false, fullWidth, hideLabel, wrapLabel }) => {
  // A plan-level default wins over the instance default, so the catalog is only needed without one.
  const instanceDefaultModel = useInstanceDefaultModel(!defaultModel);
  const { open, position, toggle, close, containerRef, popoverRef } = useAnchoredPopover();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const enabledAgents = agents.filter(agent => agent.enabled);

  const selection = buildPlannerSelection(generationModel, defaultModel, instanceDefaultModel, enabledAgents);
  if (!selection) return null;
  const { defaultOption, options, selectedValue, selectedParts, buttonAgent, buttonLabel } = selection;
  const layout = fullWidth ? FULL_WIDTH_LAYOUT : INLINE_LAYOUT;

  const choose = (value: string) => {
    close();
    triggerRef.current?.focus();
    // Compare with what is persisted, not the displayed row: an explicit pick of the default model
    // reads as the default row, yet choosing Default must still clear that override.
    if (value !== (generationModel ?? '')) onModelChange(value || null);
  };

  const focusOption = (from: HTMLElement, step: number) => {
    const items = Array.from(popoverRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(from);
    items[(index + step + items.length) % items.length].focus();
  };

  const handleOptionKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusOption(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      close();
      triggerRef.current?.focus();
    }
  };

  return (
    <div className={`flex items-center gap-1.5 sm:gap-2 text-xs sm:text-sm min-w-0 ${layout.row} ${disabled ? 'text-gray-400' : 'text-gray-600'}`}>
      {!hideLabel && <ModelLabel disabled={disabled} className={layout.label} />}
      <div ref={containerRef} className={`relative inline-flex min-w-0 items-center ${layout.trigger}`}>
        <button
          ref={triggerRef}
          type="button"
          onClick={toggle}
          onKeyDown={event => {
            if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              toggle();
            }
          }}
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-label={`Model: ${buttonLabel}`}
          title={disabled ? 'Model is locked while plan generation is running' : `${buttonLabel}${buttonAgent ? ` via ${buttonAgent}` : ''}`}
          data-testid="planner-model-selector"
          className={`inline-flex w-full min-w-0 items-center gap-1.5 rounded-md border py-1 pl-2 pr-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 transition-colors ${disabled ? 'bg-gray-100 border-gray-200 text-gray-400 cursor-not-allowed' : 'bg-white border-gray-200 text-gray-700 hover:border-gray-300 cursor-pointer'}`}
        >
          <PlannerModelTriggerLogo {...{ selectedParts, defaultOption, enabledAgents, disabled }} />
          <span className={wrapLabel ? 'min-w-0 text-left [overflow-wrap:anywhere]' : 'truncate'}>{buttonLabel}</span>
          <ChevronDown className={`ml-auto w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0 ${disabled ? 'text-gray-300' : 'text-gray-400'}`} />
        </button>
        {position && createPortal(
          <div
            ref={popoverRef}
            id={listboxId}
            role="listbox"
            aria-label="Plan model"
            style={position}
            className="fixed z-50 w-max min-w-[220px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg"
          >
            <ModelMenuOptions options={options} selectedValue={selectedValue} onChoose={choose} onKeyDown={handleOptionKeyDown} />
          </div>,
          document.body
        )}
      </div>
    </div>
  );
};

export function SetupGenerateLabel({ isDemoMode, importing, isCreating, isGenerating, isNewMode, granularity }: {
  isDemoMode: boolean; importing: boolean; isCreating: boolean; isGenerating: boolean; isNewMode: boolean; granularity: PlannerConfig['granularity'];
}) {
  if (isDemoMode) return 'Read-only demo';
  if (importing) return isCreating || isGenerating ? 'Importing plan…' : 'Import plan';
  return <GenerateButtonContent isNewMode={isNewMode} isCreating={isCreating} isGenerating={isGenerating} issueCountText={getEstimatedIssueText(granularity)} />;
}
