import UnavailableSelectionOption from '../../components/ui/UnavailableSelectionOption';
import React, { useRef } from 'react';
import {
  REVIEW_CONTEXT_BUDGET_PERCENT_MAX,
  REVIEW_CONTEXT_BUDGET_PERCENT_MIN,
  REVIEW_CONTEXT_BUDGET_PERCENT_STEP,
  type InstanceCatalogAgent,
} from '@propr/shared';
import { buildPrReviewOptions, type ModelSelectionAgent } from './modelSelectionHelpers';
import { SettingsCheckboxField, SettingsField } from './SettingsLayout';
import { SETTINGS_CONTROL, SETTINGS_HELPER } from './settingsStyles';
import {
  buildReviewerBudgetPreviews,
  formatTokenCount,
  resolveConfiguredReviewerPreview,
  type ReviewBudgetPreviewAgent,
} from './reviewContextBudgetPreview';

interface ReviewContextSettingsProps {
  settings: {
    pr_review_model: string;
    default_agent_alias: string;
    pr_review_context_enabled: boolean;
    pr_review_context_model: string;
    pr_review_max_context_tokens: number;
    pr_review_context_budget_percent: number;
    epic_review_sub_pr_coverage: string;
    pr_review_repository_access: string;
  };
  agents: ModelSelectionAgent[];
  /** Direct agent configurations; their runtime type determines each reviewer's capacity. */
  budgetAgents?: ReviewBudgetPreviewAgent[];
  catalogAgents?: InstanceCatalogAgent[];
  onSettingChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
  onEnabledChange: (enabled: boolean) => void;
  onBudgetPercentChange: (percent: number) => void;
  onBudgetPercentCommit: (percent: number) => void;
  onRemoveLegacyCap: () => void;
}

const ReviewContextSettings: React.FC<ReviewContextSettingsProps> = ({
  settings, agents, budgetAgents = [], catalogAgents = [], onSettingChange, onEnabledChange,
  onBudgetPercentChange, onBudgetPercentCommit, onRemoveLegacyCap,
}) => {
  const options = buildPrReviewOptions(agents.filter(agent => agent.enabled));
  const percent = settings.pr_review_context_budget_percent;
  const legacyCap = settings.pr_review_max_context_tokens;
  // Save once per completed interaction (pointer release, key release, blur),
  // not on every intermediate value while dragging.
  const pendingCommit = useRef<number | null>(null);
  const configured = resolveConfiguredReviewerPreview(settings, budgetAgents, catalogAgents);
  const reviewerPreviews = buildReviewerBudgetPreviews(settings, budgetAgents);

  const commit = () => {
    const value = pendingCommit.current;
    if (value === null) return;
    pendingCommit.current = null;
    onBudgetPercentCommit(value);
  };

  const allowanceText = configured.status === 'resolved'
    ? `≈ ${formatTokenCount(configured.reviewer.ceiling.ceiling)} tokens for ${configured.reviewer.label}`
    : 'Automatic';

  return (
    <>
      <SettingsCheckboxField
        id="pr_review_context_enabled"
        label="Gather related unchanged code"
        helperText="Lets a read-only scout locate relevant unchanged callers, consumers, contracts, configuration, and tests before the review. Scout failure never blocks the review."
        checked={settings.pr_review_context_enabled}
        onChange={(event) => onEnabledChange(event.target.checked)}
      />

      <SettingsField
        label="Context scout model"
        htmlFor="pr_review_context_model"
        helperText="A fast coding-agent model used only to find relevant file ranges. If unset, ProPR uses the fast analysis model, then the review model."
      >
        <select
          id="pr_review_context_model"
          name="pr_review_context_model"
          value={settings.pr_review_context_model}
          onChange={onSettingChange}
          disabled={!settings.pr_review_context_enabled || options.length === 0}
          className={SETTINGS_CONTROL}
        >
          <option value="">Use fast analysis model</option>
          <UnavailableSelectionOption value={settings.pr_review_context_model} options={options} />
          {options.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}{option.isRecommended ? ' (recommended)' : ''}
            </option>
          ))}
        </select>
      </SettingsField>

      <SettingsField
        label="Review context budget"
        htmlFor="pr_review_context_budget_percent"
        helperText={(
          <span id="pr_review_context_budget_help">
            How much of each model&apos;s input a review may use. Lower values can give partial reviews.
          </span>
        )}
      >
        <div className="flex items-center gap-3">
          <input
            id="pr_review_context_budget_percent"
            name="pr_review_context_budget_percent"
            type="range"
            min={REVIEW_CONTEXT_BUDGET_PERCENT_MIN}
            max={REVIEW_CONTEXT_BUDGET_PERCENT_MAX}
            step={REVIEW_CONTEXT_BUDGET_PERCENT_STEP}
            value={percent}
            aria-valuetext={`${percent}% of the safe input allowance`}
            aria-describedby="pr_review_context_budget_output pr_review_context_budget_help"
            onChange={(event) => {
              const value = Number(event.target.value);
              pendingCommit.current = value;
              onBudgetPercentChange(value);
            }}
            onPointerUp={commit}
            onKeyUp={commit}
            onBlur={commit}
            className="h-2 w-full cursor-pointer accent-primary-600"
          />
          <output
            id="pr_review_context_budget_output"
            htmlFor="pr_review_context_budget_percent"
            className="w-12 shrink-0 text-right text-sm font-semibold tabular-nums text-slate-900"
          >
            {percent}%
          </output>
        </div>
        <p className="mt-1.5 text-[12px] leading-5 text-slate-700" data-testid="review-context-budget-allowance">
          {allowanceText}
          {configured.status === 'resolved' && configured.reviewer.ceiling.limitedBy === 'legacy-cap' && (
            <span className="text-slate-500"> (legacy cap)</span>
          )}
        </p>
        {configured.status === 'unknown' && <p className={SETTINGS_HELPER}>{configured.reason}</p>}
        {legacyCap > 0 && (
          <div role="note" className="mt-2 rounded border border-amber-200 bg-amber-50 px-2.5 py-2 text-[12px] leading-5 text-amber-900">
            A legacy absolute cap of {legacyCap.toLocaleString('en-US')} tokens is still in effect. Each review uses the lower
            of this cap and the percentage above, so changing the model or percentage never raises it.{' '}
            <button
              type="button"
              onClick={onRemoveLegacyCap}
              className="font-medium underline hover:text-amber-950 focus:outline-none focus:ring-1 focus:ring-amber-500"
            >
              Remove legacy cap
            </button>
          </div>
        )}
        {reviewerPreviews.length > 1 && (
          <details className="mt-2 text-[12px] leading-5 text-slate-600">
            <summary className="cursor-pointer text-slate-700">Allowance by reviewer model</summary>
            <ul className="mt-1 space-y-0.5" aria-label="Estimated input allowance by reviewer model">
              {reviewerPreviews.map(preview => (
                <li key={preview.key} className="flex justify-between gap-3">
                  <span>{preview.label}</span>
                  <span className="tabular-nums">
                    ≈ {formatTokenCount(preview.ceiling.ceiling)}
                    {preview.ceiling.limitedBy === 'legacy-cap' ? ' (legacy cap)' : ''}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </SettingsField>

      <SettingsField label="Epic sub-PR review coverage" htmlFor="epic_review_sub_pr_coverage"
        helperText="On completed plan epics, credit omitted files only when passing sub-PR reviews cover every change. Direct edits and conflict resolutions still require review.">
        <select id="epic_review_sub_pr_coverage" name="epic_review_sub_pr_coverage"
          value={settings.epic_review_sub_pr_coverage} onChange={onSettingChange} className={SETTINGS_CONTROL}>
          <option value="on">On (default)</option>
          <option value="off">Off — require the epic review to cover every file</option>
        </select>
      </SettingsField>

      <SettingsField
        label="Reviewer repository access"
        htmlFor="pr_review_repository_access"
        helperText={(
          <span id="pr_review_repository_access_help">
            Gives the reviewer a read-only checkout of the reviewed head, so it can read files left out of the diff.
            Reviews with access take longer and cost more. Repository access alone does not count omitted files as reviewed.
          </span>
        )}
      >
        <select
          id="pr_review_repository_access"
          name="pr_review_repository_access"
          value={settings.pr_review_repository_access}
          onChange={onSettingChange}
          aria-describedby="pr_review_repository_access_help"
          className={SETTINGS_CONTROL}
        >
          <option value="off">Off — one prompt, no repository (default)</option>
          <option value="partial">Partial — only when files were omitted from the diff</option>
          <option value="always">Always — every review</option>
        </select>
      </SettingsField>
    </>
  );
};

export default ReviewContextSettings;
