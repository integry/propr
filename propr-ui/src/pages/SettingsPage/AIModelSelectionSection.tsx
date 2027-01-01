import { getModelDisplayName } from '../../utils/modelDisplay';
import { reservedAccountAlias } from '@propr/shared';
import { savedSelectionLabel } from '../../utils/accountGroupLabel';
import UnavailableSelectionOption from '../../components/ui/UnavailableSelectionOption';
import React, { useContext } from 'react';
// CI trigger
import { Brain, ClipboardCheck, Cpu } from 'lucide-react';
import { DEFAULT_REVIEW_GUIDANCE } from '@propr/shared';
import { AgentConfig, SummarizationSettings } from '../../api/proprApi';
import type { InstanceCatalogAgent } from '@propr/shared';
import {
  buildAllModelOptions,
  buildSummarizationOptions,
  buildContextAnalysisOptions,
  buildPlanGenerationOptions,
  buildPrReviewOptions,
  buildImplementationAgentOptions
} from './modelSelectionHelpers';
import { buildReasoningLevelSelectOptions, formatReasoningLevelOption } from './reasoningLevelOptions';
import ReviewContextSettings from './ReviewContextSettings';
import { pathWithActiveHostedTunnelFlow } from '../../config/runtimeConfig';
import { SettingsCheckboxField, SettingsField, SettingsSection } from './SettingsLayout';
import { REVIEW_PANEL_SIZE_ANCHOR, REVIEW_PANEL_SIZE_FIELD, SettingsFieldJumpContext } from './settingsFieldJump';
import { SETTINGS_CONTROL } from './settingsStyles';

interface AIModelSelectionSettings {
  analysis_model_fast: string;
  planner_context_model: string;
  planner_peer_review_enabled: boolean;
  planner_peer_review_models: string[];
  planner_peer_review_panel_size: number;
  planner_peer_review_max_cycles: number;
  planner_generation_model: string;
  default_agent_alias: string;
  model_reasoning_level: string;
  pr_review_model: string;
  pr_review_use_panel?: boolean;
  ultrafix_review_panel_size?: number;
  pr_review_prompt: string;
  pr_review_context_enabled: boolean;
  pr_review_context_model: string;
  pr_review_max_context_tokens: number;
  pr_review_context_budget_percent: number;
  epic_review_sub_pr_coverage: string;
  pr_review_repository_access: string;
}

interface AIModelSelectionSectionProps {
  settings: AIModelSelectionSettings;
  summarizationSettings: SummarizationSettings;
  agents: AgentConfig[];
  /** Operational direct and synthetic agents exposed by the instance catalog. */
  catalogAgents?: InstanceCatalogAgent[];
  onSettingChange: (e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) => void;
  onReviewPromptChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onReviewPromptBlur: React.FocusEventHandler<HTMLTextAreaElement>;
  onReviewContextEnabledChange: (enabled: boolean) => void;
  onReviewContextBudgetPercentChange: (percent: number) => void;
  onReviewContextBudgetPercentCommit: (percent: number) => void;
  onRemoveLegacyReviewCap: () => void;
  onSummarizationModelChange: (agentAlias: string) => void;
  onSummarizationFallbackModelChange: (agentAlias: string) => void;
  onDefaultAgentChange: (agentAlias: string) => void;
  className?: string;
}

// eslint-disable-next-line react-refresh/only-export-components
export const buildAiAgentsSettingsHref = (hostname = typeof window !== 'undefined' ? window.location.hostname : ''): string =>
  pathWithActiveHostedTunnelFlow('/ai-agents', hostname);

const NoAgentsMessage = ({ label }: { label: string }) => (
  <p className="text-[12px] leading-5 text-amber-700">
    No {label} available. Enable an agent on the{' '}
    <a href={buildAiAgentsSettingsHref()} className="font-medium underline hover:text-amber-800">
      Coding agents
    </a>{' '}
    page first.
  </p>
);

const hasChoices = (available: boolean, value?: string | null) => available || !!value;

const AIModelSelectionSection: React.FC<AIModelSelectionSectionProps> = ({
  settings,
  summarizationSettings,
  agents,
  catalogAgents,
  onSettingChange,
  onReviewPromptChange,
  onReviewPromptBlur,
  onReviewContextEnabledChange,
  onReviewContextBudgetPercentChange,
  onReviewContextBudgetPercentCommit,
  onRemoveLegacyReviewCap,
  onSummarizationModelChange,
  onSummarizationFallbackModelChange,
  onDefaultAgentChange,
  className
}) => {
  // Older servers do not expose the instance catalog. Keep the direct-agent
  // list as a compatibility fallback, but prefer the catalog so virtual
  // models are selectable anywhere a routed model is accepted.
  const modelAgents = catalogAgents?.length ? catalogAgents : agents;
  const enabledModelAgents = modelAgents.filter(a => a.enabled);
  const modelOptions = buildAllModelOptions(modelAgents);
  const enabledOptions = modelOptions.filter(opt => opt.enabled);
  const disabledOptions = modelOptions.filter(opt => !opt.enabled);
  const summarizationOptions = buildSummarizationOptions(enabledModelAgents);
  const fallbackValue = summarizationSettings.fallback_agent_alias || '';
  const fallbackSummarizationOptions = buildFallbackSummarizationOptions(
    summarizationOptions.filter(opt => opt.value !== summarizationSettings.agent_alias),
    summarizationOptions,
    fallbackValue,
    modelOptions
  );
  const contextAnalysisOptions = buildContextAnalysisOptions(enabledModelAgents);
  const planGenerationOptions = buildPlanGenerationOptions(enabledModelAgents);
  const prReviewOptions = buildPrReviewOptions(enabledModelAgents);
  const implementationAgentOptions = buildImplementationAgentOptions(enabledModelAgents);
  const reasoningLevelOptions = buildReasoningLevelSelectOptions(settings.model_reasoning_level);

  const hasAgents = modelAgents.length > 0;
  const hasEnabledAgents = enabledModelAgents.length > 0;
  const summarizationWarning = summarizationSettings.runtime?.warning?.message;

  return (
    <div className={`space-y-10 ${className || ''}`}>
      <SettingsSection title="Implementation" icon={<Cpu aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />}>
        <SettingsField
          label="Default implementation agent"
          htmlFor="default_agent_alias"
          helperText="The agent used for code implementation tasks when no specific agent is specified."
        >
          {hasChoices(hasEnabledAgents, settings.default_agent_alias) ? (
            <select
              id="default_agent_alias"
              value={settings.default_agent_alias}
              onChange={(e) => onDefaultAgentChange(e.target.value)}
              className={SETTINGS_CONTROL}
            >
              <UnavailableSelectionOption value={settings.default_agent_alias} options={implementationAgentOptions} />
              {implementationAgentOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}{opt.isRecommended ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <NoAgentsMessage label="enabled agents" />
          )}
        </SettingsField>

        <SettingsField
          label="Reasoning level"
          htmlFor="model_reasoning_level"
          helperText="System-wide reasoning effort for supported GPT and Claude agents."
        >
          <select
            id="model_reasoning_level"
            name="model_reasoning_level"
            value={settings.model_reasoning_level}
            onChange={onSettingChange}
            className={SETTINGS_CONTROL}
          >
            <option value="">Agent default</option>
            {reasoningLevelOptions.map(level => (
              <option key={level} value={level}>
                {formatReasoningLevelOption(level)}
              </option>
            ))}
          </select>
        </SettingsField>
      </SettingsSection>

      <SettingsSection title="Planning" icon={<Brain aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />}>
        <SettingsField
          label="Plan context analysis model"
          htmlFor="planner_context_model"
          helperText="Used for matching prompts to relevant files using semantic analysis."
        >
          {hasChoices(hasEnabledAgents, settings.planner_context_model) ? (
            <select
              id="planner_context_model"
              name="planner_context_model"
              value={settings.planner_context_model}
              onChange={onSettingChange}
              className={SETTINGS_CONTROL}
            >
              <option value="">Select a model...</option>
              <UnavailableSelectionOption value={settings.planner_context_model} options={contextAnalysisOptions} />
              {contextAnalysisOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}{opt.isRecommended ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <NoAgentsMessage label="enabled agents" />
          )}
        </SettingsField>

        <SettingsField
          label="Plan generation model"
          htmlFor="planner_generation_model"
          helperText="Used for generating detailed implementation plans from context."
        >
          {hasChoices(hasEnabledAgents, settings.planner_generation_model) ? (
            <select
              id="planner_generation_model"
              name="planner_generation_model"
              value={settings.planner_generation_model}
              onChange={onSettingChange}
              className={SETTINGS_CONTROL}
            >
              <option value="">Select a model...</option>
              <UnavailableSelectionOption value={settings.planner_generation_model} options={planGenerationOptions} />
              {planGenerationOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}{opt.isRecommended ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <NoAgentsMessage label="enabled agents" />
          )}
        </SettingsField>

        <SettingsCheckboxField id="planner_peer_review_enabled" name="planner_peer_review_enabled"
          label="Enable plan peer review" checked={settings.planner_peer_review_enabled} onChange={onSettingChange}
          helperText="Review generated plans before they enter manual review or start deferred execution." />
        <SettingsField label="Plan reviewer models" htmlFor="planner_peer_review_models"
          helperText="Leave empty to use the Ultrafix reviewer pool or configured review model.">
          <select multiple id="planner_peer_review_models" name="planner_peer_review_models" className={SETTINGS_CONTROL}
            value={settings.planner_peer_review_models} onChange={onSettingChange}>
            {planGenerationOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            {settings.planner_peer_review_models.filter(value => !planGenerationOptions.some(opt => opt.value === value))
              .map(value => <option key={value} value={value}>{getModelDisplayName(value.split(':').slice(1).join(':') || value)}</option>)}
          </select>
        </SettingsField>
        <SettingsField label="Reviewers per plan" htmlFor="planner_peer_review_panel_size">
          <select id="planner_peer_review_panel_size" name="planner_peer_review_panel_size" className={SETTINGS_CONTROL}
            value={settings.planner_peer_review_panel_size} onChange={onSettingChange}>
            {[1, 2, 3, 4, 5].map(size => <option key={size}>{size}</option>)}
          </select>
        </SettingsField>
        <SettingsField label="Maximum plan review cycles" htmlFor="planner_peer_review_max_cycles">
          <select id="planner_peer_review_max_cycles" name="planner_peer_review_max_cycles" className={SETTINGS_CONTROL}
            value={settings.planner_peer_review_max_cycles} onChange={onSettingChange}>
            {[1, 2, 3].map(size => <option key={size}>{size}</option>)}
          </select>
        </SettingsField>

        <SettingsField
          label="Summarization model"
          htmlFor="summarization_model"
          helperText="Used for repository indexing and, when enabled under Experimental → Opt-in features, dashboard AI summaries."
        >
          {hasChoices(hasEnabledAgents, summarizationSettings.agent_alias) ? (
            <select
              id="summarization_model"
              value={summarizationSettings.agent_alias}
              onChange={(e) => onSummarizationModelChange(e.target.value)}
              className={SETTINGS_CONTROL}
            >
              <option value="">Select a model...</option>
              <UnavailableSelectionOption value={summarizationSettings.agent_alias} options={summarizationOptions} />
              {summarizationOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}{opt.isRecommended ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <NoAgentsMessage label="enabled agents" />
          )}
        </SettingsField>

        <SettingsField
          label="Summarization fallback model"
          htmlFor="summarization_fallback_model"
          helperText="Used once for a summarization batch when the primary model is quota-limited."
        >
          {hasChoices(hasEnabledAgents, summarizationSettings.fallback_agent_alias) ? (
            <select
              id="summarization_fallback_model"
              value={summarizationSettings.fallback_agent_alias || ''}
              onChange={(e) => onSummarizationFallbackModelChange(e.target.value)}
              className={SETTINGS_CONTROL}
            >
              <option value="">No fallback model</option>
              {fallbackSummarizationOptions.map(opt => (
                <option key={opt.value} value={opt.value} disabled={!opt.enabled}>
                  {opt.label}{opt.isRecommended ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <NoAgentsMessage label="enabled agents" />
          )}
        </SettingsField>

        {summarizationWarning && (
          <p className="max-w-2xl text-[12px] leading-5 text-amber-700">{summarizationWarning}</p>
        )}
      </SettingsSection>

      <SettingsSection title="Review" icon={<ClipboardCheck aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />}>
        <SettingsField
          label="Default PR review model"
          htmlFor="pr_review_model"
          helperText="The model used to review pull requests and provide feedback."
        >
          {hasChoices(hasEnabledAgents, settings.pr_review_model) ? (
            <select
              id="pr_review_model"
              name="pr_review_model"
              value={settings.pr_review_model}
              onChange={onSettingChange}
              className={SETTINGS_CONTROL}
            >
              <option value="">Use default agent model</option>
              <UnavailableSelectionOption value={settings.pr_review_model} options={prReviewOptions} />
              {prReviewOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}{opt.isRecommended ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <NoAgentsMessage label="enabled agents" />
          )}
        </SettingsField>

        <ReviewPanelToggle
          usePanel={Boolean(settings.pr_review_use_panel)}
          panelSize={settings.ultrafix_review_panel_size ?? 1}
          onSettingChange={onSettingChange}
        />

        <ReviewContextSettings
          settings={settings}
          agents={modelAgents}
          budgetAgents={agents}
          catalogAgents={catalogAgents}
          onSettingChange={onSettingChange}
          onEnabledChange={onReviewContextEnabledChange}
          onBudgetPercentChange={onReviewContextBudgetPercentChange}
          onBudgetPercentCommit={onReviewContextBudgetPercentCommit}
          onRemoveLegacyCap={onRemoveLegacyReviewCap}
        />

        <SettingsField
          label="Review prompt"
          htmlFor="pr_review_prompt"
          helperText="Guidance for reviews. Clear the field to restore the default."
        >
          <textarea
            id="pr_review_prompt"
            name="pr_review_prompt"
            value={settings.pr_review_prompt || DEFAULT_REVIEW_GUIDANCE}
            onChange={onReviewPromptChange}
            onBlur={onReviewPromptBlur}
            rows={6}
            maxLength={20000}
            className={`${SETTINGS_CONTROL} font-mono`}
          />
        </SettingsField>

        <SettingsField
          label="Fast analysis model"
          htmlFor="analysis_model_fast"
          helperText="Used by /review to gather repository context before the review."
        >
          {hasChoices(hasAgents, settings.analysis_model_fast) ? (
            <select
              id="analysis_model_fast"
              name="analysis_model_fast"
              value={settings.analysis_model_fast}
              onChange={onSettingChange}
              className={SETTINGS_CONTROL}
            >
              <option value="">Select a model...</option>
              <UnavailableSelectionOption value={settings.analysis_model_fast} options={modelOptions} />
              {enabledOptions.length > 0 && (
                <optgroup label="Enabled agents">
                  {enabledOptions.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </optgroup>
              )}
              {disabledOptions.length > 0 && (
                <optgroup label="Disabled agents">
                  {disabledOptions.map(opt => (
                    <option key={opt.value} value={opt.value} disabled>{opt.label}</option>
                  ))}
                </optgroup>
              )}
            </select>
          ) : (
            <NoAgentsMessage label="agents configured" />
          )}
        </SettingsField>
      </SettingsSection>
    </div>
  );
};

function buildFallbackSummarizationOptions(
  options: ReturnType<typeof buildSummarizationOptions>,
  allOptions: ReturnType<typeof buildSummarizationOptions>,
  fallbackValue: string,
  catalogOptions: ReturnType<typeof buildAllModelOptions>
): ReturnType<typeof buildSummarizationOptions> {
  if (!fallbackValue || options.some(opt => opt.value === fallbackValue)) return options;
  const unavailableGroup = reservedAccountAlias(fallbackValue.split(':')[0]);
  const selectedOption = allOptions.find(opt => opt.value === fallbackValue) || {
    value: fallbackValue,
    label: (catalogOptions.find(opt => opt.value === fallbackValue)?.label ?? savedSelectionLabel(fallbackValue)) + (unavailableGroup ? " (unavailable)" : ""),
    enabled: !unavailableGroup
  };
  return [selectedOption, ...options];
}

function ReviewPanelToggle({ usePanel, panelSize, onSettingChange }: {
  usePanel: boolean;
  panelSize: number;
  onSettingChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
}) {
  const jump = useContext(SettingsFieldJumpContext);
  const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  params.set('tab', 'ultrafix');
  const href = pathWithActiveHostedTunnelFlow(`/settings?${params}#${REVIEW_PANEL_SIZE_ANCHOR}`, typeof window === 'undefined' ? '' : window.location.hostname);
  return (
    <SettingsCheckboxField
      id="pr_review_use_panel"
      name="pr_review_use_panel"
      label="Use multi-agent review panel"
      helperText="Run plain /review commands with multiple distinct reviewers using the configured review panel (reviewer count, pool, and author exclusion)."
      checked={usePanel}
      onChange={onSettingChange}
    >
      {usePanel && panelSize < 2 && (
        <p className="mt-1.5 max-w-2xl text-[12px] leading-5 text-amber-700 [overflow-wrap:anywhere]">
          Reviewers per cycle is currently set to 1. Set it to 2 or more in{' '}
          <a href={href} className="font-medium underline underline-offset-2 hover:text-amber-900 focus-visible:outline-teal-600"
            onClick={event => {
              if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && jump?.(REVIEW_PANEL_SIZE_FIELD)) event.preventDefault();
            }}>
            Ultrafix &amp; escalation → Reviewers per cycle
          </a>{' '}to run a multi-agent panel on /review.
        </p>
      )}
    </SettingsCheckboxField>
  );
}

export default AIModelSelectionSection;
