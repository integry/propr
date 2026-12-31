import React from 'react';
import { SettingsCheckboxField, SettingsField, SettingsSection } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';
import { DEFAULT_MAX_PROVIDER_REPLACEMENTS, MAX_PROVIDER_REPLACEMENTS_LIMIT } from '@propr/shared';
import { DEFAULT_PLAN_UNATTENDED_MAX_ISSUES, MAX_PLAN_UNATTENDED_MAX_ISSUES } from './parseLoadedData';

interface WorkflowSettings {
  worker_concurrency: string;
  max_provider_replacements: number;
  clean_branch_update_mode?: 'off' | 'failing_or_active' | 'all_open';
  auto_resolve_merge_conflicts: boolean;
  followup_requires_assignment: boolean;
  review_status_check_enabled: boolean;
  plan_dependency_links_readback: boolean;
  epic_tracking_issue_enabled: boolean;
  default_max_cost_usd: string;
  default_max_plan_cost_usd: string;
  plan_unattended_max_issues: string;
}

interface WorkflowSettingsSectionProps {
  settings: WorkflowSettings;
  onSettingChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
  onBlur?: React.FocusEventHandler<HTMLInputElement | HTMLSelectElement>;
  className?: string;
}

const WorkflowSettingsSection: React.FC<WorkflowSettingsSectionProps> = ({
  settings,
  onSettingChange,
  onBlur,
  className
}) => (
  <div className={`space-y-10 ${className || ''}`}>
    <SettingsSection title="Processing">
      <SettingsField
        label="Worker concurrency"
        htmlFor="worker_concurrency"
        helperText="Number of issues to process simultaneously."
      >
        <input
          type="number"
          id="worker_concurrency"
          name="worker_concurrency"
          value={settings.worker_concurrency}
          onChange={onSettingChange}
          onBlur={onBlur}
          placeholder="2"
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsField
        label="Default spend cap per run (USD)"
        htmlFor="default_max_cost_usd"
        helperText="Stops a run when its estimated cost reaches this amount. Empty or 0 means no cap."
      >
        <input
          type="number"
          id="default_max_cost_usd"
          name="default_max_cost_usd"
          value={settings.default_max_cost_usd}
          onChange={onSettingChange}
          onBlur={onBlur}
          min={0}
          step="0.01"
          placeholder="No cap"
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsField
        label="Default plan spend ceiling (USD)"
        htmlFor="default_max_plan_cost_usd"
        helperText="Pauses a plan instead of starting its next issue once its spend reaches this amount, for plans without their own ceiling. Running work is not stopped. Empty or 0 means no ceiling."
      >
        <input
          type="number"
          id="default_max_plan_cost_usd"
          name="default_max_plan_cost_usd"
          value={settings.default_max_plan_cost_usd}
          onChange={onSettingChange}
          onBlur={onBlur}
          min={0}
          step="0.01"
          placeholder="No ceiling"
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsField
        label="Unattended plan issue limit"
        htmlFor="plan_unattended_max_issues"
        helperText="Largest number of issues a plan may start as an epic or with auto-merge without acknowledging the preflight. 0 disables the check."
      >
        <input
          type="number"
          id="plan_unattended_max_issues"
          name="plan_unattended_max_issues"
          value={settings.plan_unattended_max_issues}
          onChange={onSettingChange}
          onBlur={onBlur}
          min={0}
          max={MAX_PLAN_UNATTENDED_MAX_ISSUES}
          step={1}
          placeholder={String(DEFAULT_PLAN_UNATTENDED_MAX_ISSUES)}
          className={SETTINGS_CONTROL}
        />
      </SettingsField>

      <SettingsCheckboxField
        id="plan_dependency_links_readback"
        name="plan_dependency_links_readback"
        label="Read dependency links back from GitHub"
        helperText="Graph epics follow the “blocked by” links of their unstarted issues as they are on GitHub when the plan starts, resumes or retries an issue. A link to an open issue outside the plan holds the issue until that issue closes."
        checked={settings.plan_dependency_links_readback}
        onChange={onSettingChange}
        onBlur={onBlur}
      />

      <SettingsCheckboxField
        id="epic_tracking_issue_enabled"
        name="epic_tracking_issue_enabled"
        label="Create an epic tracking issue"
        helperText="When an epic plan starts, ProPR opens one GitHub issue “[Epic] <plan name>” with the plan’s issues as sub-issues (a task list when sub-issues are unavailable) and closes it when the plan lands. ProPR never processes it as work."
        checked={settings.epic_tracking_issue_enabled}
        onChange={onSettingChange}
        onBlur={onBlur}
      />

      <SettingsField
        label="Provider failure replacements"
        htmlFor="max_provider_replacements"
        helperText="Automatic retries after a provider error. 0 turns them off."
      >
        <select
          id="max_provider_replacements"
          name="max_provider_replacements"
          value={settings.max_provider_replacements}
          onChange={onSettingChange}
          onBlur={onBlur}
          className={SETTINGS_CONTROL}
        >
          {Array.from({ length: MAX_PROVIDER_REPLACEMENTS_LIMIT + 1 }, (_, i) => i).map(n => (
            <option key={n} value={n}>
              {n === 0 ? '0 (disabled)' : n}{n === DEFAULT_MAX_PROVIDER_REPLACEMENTS ? ' (default)' : ''}
            </option>
          ))}
        </select>
      </SettingsField>
    </SettingsSection>

    <SettingsSection title="Repository defaults">
      <SettingsField label="Update cleanly behind PR branches" htmlFor="clean_branch_update_mode"
        helperText="Refresh CI by merging the latest base into eligible branches. Each PR can update once per hour. To update only the next auto-merge PR before its old-head CI finishes, use auto_merge.update_before_ci with require_up_to_date in the repository’s .propr/workflow.yml.">
        <select id="clean_branch_update_mode" name="clean_branch_update_mode" className={SETTINGS_CONTROL}
          value={settings.clean_branch_update_mode ?? 'off'} onChange={onSettingChange} onBlur={onBlur}>
          <option value="off">Off</option>
          <option value="failing_or_active">Failing checks, active Ultrafix, or ProPR-managed (recommended)</option>
          <option value="all_open">All eligible open pull requests</option>
        </select>
      </SettingsField>
      <SettingsCheckboxField
        id="auto_resolve_merge_conflicts"
        name="auto_resolve_merge_conflicts"
        label="Auto-resolve merge conflicts (default for repositories)"
        helperText="Default for repositories that have not chosen their own setting."
        checked={settings.auto_resolve_merge_conflicts}
        onChange={onSettingChange}
        onBlur={onBlur}
      />

      <SettingsCheckboxField
        id="followup_requires_assignment"
        name="followup_requires_assignment"
        label="Follow-ups only from assigned users"
        helperText="Only the people assigned to a task can start follow-ups by commenting. Unassigned tasks are not affected."
        checked={settings.followup_requires_assignment}
        onChange={onSettingChange}
        onBlur={onBlur}
      />

      <SettingsCheckboxField
        id="review_status_check_enabled"
        name="review_status_check_enabled"
        label="Publish the ProPR review status"
        helperText="Show each review result as a “ProPR review” check on the reviewed commit, so branch protection and rulesets can use it. ProPR never waits on it or merges by it."
        checked={settings.review_status_check_enabled}
        onChange={onSettingChange}
        onBlur={onBlur}
      />
    </SettingsSection>
  </div>
);

export default WorkflowSettingsSection;
