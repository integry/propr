import { REVIEW_PANEL_SIZE_ANCHOR } from './settingsFieldJump';
import React from 'react';
import { formatModelName } from '../../utils/modelDisplay';
import { SettingsCheckboxField, SettingsField, SettingsSection } from './SettingsLayout';
import { buildAllModelOptions, type ModelSelectionAgent } from './modelSelectionHelpers';
import { SETTINGS_CONTROL } from './settingsStyles';

interface UltrafixSettings {
  ultrafix_escalation_enabled: boolean;
  ultrafix_escalation_models: string[];
  ultrafix_escalation_patience: number;
  ultrafix_escalation_max_reasoning_levels: number;
  ultrafix_review_panel_size: number;
  ultrafix_review_models: string[];
  ultrafix_review_exclude_author: boolean;
  ultrafix_rating_goal: number;
  ultrafix_max_cycles: number;
  ultrafix_pause_seconds: number;
  ultrafix_stall_limit: number;
  ultrafix_validation: string;
}

interface UltrafixSettingsSectionProps {
  settings: UltrafixSettings;
  onSettingChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
  modelAgents: ModelSelectionAgent[];
  onEscalationModelsChange: (models: string[]) => void;
  onReviewPanelModelsChange: (models: string[]) => void;
  onBlur?: () => void;
  className?: string;
}

const UltrafixSettingsSection: React.FC<UltrafixSettingsSectionProps> = ({
  settings,
  onSettingChange,
  onBlur,
  modelAgents,
  onEscalationModelsChange,
  onReviewPanelModelsChange,
  className
}) => {
  const modelOptions = buildAllModelOptions(modelAgents);
  const models = settings.ultrafix_escalation_models;
  const reviewPanelModels = settings.ultrafix_review_models;
  return (
    <SettingsSection
      title="Ultrafix"
      className={className}
      description={
        <>
          Repeated fix-and-review cycles until a pull request reaches the target review score.{' '}
          <a
            href="https://docs.propr.dev/docs/features/pr-commands#ultrafix"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary-600 underline hover:text-primary-700"
          >
            Ultrafix docs
          </a>
        </>
      }
    >
      <SettingsField
        label="Target review score"
        htmlFor="ultrafix_rating_goal"
        helperText="Ultrafix stops once a review scores at least this high."
      >
        <select
          id="ultrafix_rating_goal"
          name="ultrafix_rating_goal"
          value={settings.ultrafix_rating_goal}
          onChange={onSettingChange}
          onBlur={onBlur}
          className={SETTINGS_CONTROL}
        >
          {Array.from({ length: 10 }, (_, i) => i + 1).map(n => (
            <option key={n} value={n}>
              {n}/10{n === 7 ? ' (default)' : ''}
            </option>
          ))}
        </select>
      </SettingsField>

      <SettingsField
        label="Max cycles"
        htmlFor="ultrafix_max_cycles"
        helperText="Maximum fix-review cycles before stopping."
      >
        <input
          type="number"
          id="ultrafix_max_cycles"
          name="ultrafix_max_cycles"
          value={settings.ultrafix_max_cycles}
          onChange={onSettingChange}
          onBlur={onBlur}
          min={1}
          placeholder="5"
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsField
        label="Pause between cycles"
        htmlFor="ultrafix_pause_seconds"
        helperText="Seconds to wait between each ultrafix cycle."
      >
        <input
          type="number"
          id="ultrafix_pause_seconds"
          name="ultrafix_pause_seconds"
          value={settings.ultrafix_pause_seconds}
          onChange={onSettingChange}
          onBlur={onBlur}
          min={0}
          placeholder="60"
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsField
        label="Stall limit"
        htmlFor="ultrafix_stall_limit"
        helperText="Reviews in a row without a new best score before Ultrafix stops as stalled. E.g. 4: best 6/10, then 5, 6, 6, 6 → stop. 0 turns it off."
      >
        <input
          type="number"
          id="ultrafix_stall_limit"
          name="ultrafix_stall_limit"
          value={settings.ultrafix_stall_limit}
          onChange={onSettingChange}
          onBlur={onBlur}
          min={0}
          placeholder="4"
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsField
        label="Validation before fixes"
        htmlFor="ultrafix_validation"
        helperText="Run a finding validation before a fix; findings it cannot reproduce, or that fall outside the issue's or plan's scope, are declined, not fixed. A plan setting or /ultrafix validate= overrides this."
      >
        <select
          id="ultrafix_validation"
          name="ultrafix_validation"
          value={settings.ultrafix_validation}
          onChange={onSettingChange}
          onBlur={onBlur}
          className={SETTINGS_CONTROL}
        >
          <option value="on_stall">On stall: once the score stops improving (default)</option>
          <option value="static">Static: every cycle, findings without executed evidence</option>
          <option value="off">Off</option>
        </select>
      </SettingsField>

      <SettingsField
        label="Reviewers per cycle"
        htmlFor="ultrafix_review_panel_size"
        anchorId={REVIEW_PANEL_SIZE_ANCHOR}
        helperText="Number of independent reviewers per Ultrafix review cycle and per plain /review when the multi-agent review panel is enabled. With 2 or more, ProPR selects distinct models from the reviewer pool and posts each review on the PR."
      >
        <select
          id="ultrafix_review_panel_size"
          name="ultrafix_review_panel_size"
          value={settings.ultrafix_review_panel_size}
          onChange={onSettingChange}
          onBlur={onBlur}
          className={SETTINGS_CONTROL}
        >
          {[1, 2, 3, 4, 5].map(n => (
            <option key={n} value={n}>
              {n === 1 ? '1 reviewer (default)' : `${n} reviewers`}
            </option>
          ))}
        </select>
      </SettingsField>

      {settings.ultrafix_review_panel_size >= 2 && (
        <>
          <SettingsCheckboxField
            id="ultrafix_review_exclude_author"
            name="ultrafix_review_exclude_author"
            label="Exclude PR author's provider"
            helperText="Prefer pool members from different provider families than the agent that authored the PR. Falls back to remaining pool members if fewer distinct models are available."
            checked={settings.ultrafix_review_exclude_author}
            onChange={onSettingChange}
            onBlur={onBlur}
          />
          <SettingsField
            label="Reviewer pool models (optional)"
            htmlFor={reviewPanelModels.length ? 'ultrafix_review_model_0' : 'ultrafix_review_model_add'}
            helperText="Ordered pool of models to select reviewers from. Leave empty to automatically expand a Synthetic pool configured as the Default PR review model."
          >
            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2">
              {reviewPanelModels.map((model, index) => (
                <div key={index} className="contents">
                  <span className="text-sm text-gray-500">{index + 1}.</span>
                  <select
                    id={`ultrafix_review_model_${index}`}
                    aria-label={`Reviewer pool model ${index + 1}`}
                    value={model}
                    className={`${SETTINGS_CONTROL} min-w-0`}
                    onChange={event => onReviewPanelModelsChange(reviewPanelModels.map((value, i) => i === index ? event.target.value : value))}
                  >
                    {!modelOptions.some(option => option.value === model) && (
                      <option value={model}>{formatModelName(model)} (unavailable)</option>
                    )}
                    {modelOptions.map(option => (
                      <option key={option.value} value={option.value}>
                        {option.label}{option.enabled ? '' : ' (disabled)'}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label={`Remove reviewer pool model ${index + 1}`}
                    onClick={() => onReviewPanelModelsChange(reviewPanelModels.filter((_, i) => i !== index))}
                    className="text-sm text-gray-600 hover:text-gray-900"
                  >
                    Remove
                  </button>
                </div>
              ))}
              <select
                id="ultrafix_review_model_add"
                aria-label="Add reviewer pool model"
                value=""
                className={`${SETTINGS_CONTROL} col-start-2 min-w-0`}
                onChange={event => {
                  if (event.target.value) onReviewPanelModelsChange([...reviewPanelModels, event.target.value]);
                }}
              >
                <option value="">Add reviewer model…</option>
                {modelOptions.map(option => (
                  <option key={option.value} value={option.value}>
                    {option.label}{option.enabled ? '' : ' (disabled)'}
                  </option>
                ))}
              </select>
            </div>
          </SettingsField>
        </>
      )}

      <SettingsCheckboxField
        id="ultrafix_escalation_enabled" name="ultrafix_escalation_enabled"
        label="Automatic escalation"
        helperText="When scores stall, raise reasoning effort, then switch models. E.g. medium → high, then next model."
        checked={settings.ultrafix_escalation_enabled} onChange={onSettingChange} onBlur={onBlur}
      />
      {settings.ultrafix_escalation_enabled && (
        <>
          <SettingsField label="Escalation models (in order)" htmlFor={models.length ? "ultrafix_escalation_model_0" : "ultrafix_escalation_model_add"}
            helperText="Tried in order after the current model. Unavailable or usage-exhausted models are skipped.">
            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2">
              {models.map((model, index) => (
                <div key={index} className="contents">
                  <span className="text-sm text-gray-500">{index + 1}.</span>
                  <select id={`ultrafix_escalation_model_${index}`} aria-label={`Escalation model ${index + 1}`}
                    value={model} className={`${SETTINGS_CONTROL} min-w-0`}
                    onChange={event => onEscalationModelsChange(models.map((value, i) => i === index ? event.target.value : value))}>
                    {!modelOptions.some(option => option.value === model) && <option value={model}>{formatModelName(model)} (unavailable)</option>}
                    {modelOptions.map(option => <option key={option.value} value={option.value}>
                      {option.label}{option.enabled ? '' : ' (disabled)'}
                    </option>)}
                  </select>
                  <button type="button" aria-label={`Remove escalation model ${index + 1}`}
                    onClick={() => onEscalationModelsChange(models.filter((_, i) => i !== index))}
                    className="text-sm text-gray-600 hover:text-gray-900">Remove</button>
                </div>
              ))}
              <select id="ultrafix_escalation_model_add" aria-label="Add escalation model" value="" className={`${SETTINGS_CONTROL} col-start-2 min-w-0`}
                onChange={event => { if (event.target.value) onEscalationModelsChange([...models, event.target.value]); }}>
                <option value="">Add escalation model…</option>
                {modelOptions.map(option => <option key={option.value} value={option.value}>
                  {option.label}{option.enabled ? '' : ' (disabled)'}
                </option>)}
              </select>
            </div>
          </SettingsField>
          <SettingsField label="Escalation patience" htmlFor="ultrafix_escalation_patience"
            helperText="Reviews without a new best score before escalating. E.g. 2: best 6/10, then 6 and 5 → escalate.">
            <input type="number" min={1} id="ultrafix_escalation_patience" name="ultrafix_escalation_patience"
              value={settings.ultrafix_escalation_patience} onChange={onSettingChange} onBlur={onBlur} className={SETTINGS_CONTROL} />
          </SettingsField>
          <SettingsField label="Max reasoning levels per model" htmlFor="ultrafix_escalation_max_reasoning_levels"
            helperText="Effort increases per model before switching. E.g. 2: low → medium → high → next model. 0 switches right away.">
            <input type="number" min={0} id="ultrafix_escalation_max_reasoning_levels" name="ultrafix_escalation_max_reasoning_levels"
              value={settings.ultrafix_escalation_max_reasoning_levels} onChange={onSettingChange} onBlur={onBlur} className={SETTINGS_CONTROL} />
          </SettingsField>
        </>
      )}
    </SettingsSection>
  );
};

export default UltrafixSettingsSection;
