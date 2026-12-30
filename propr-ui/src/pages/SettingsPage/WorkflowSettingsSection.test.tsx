import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import WorkflowSettingsSection from './WorkflowSettingsSection';
import UltrafixSettingsSection from './UltrafixSettingsSection';
import { parseLoadedData, planIssueLimitToSave } from './parseLoadedData';
import { expectExistingDocsRoute } from './docsRoutes.testUtils';

const SETTINGS = {
  worker_concurrency: '2',
  max_provider_replacements: 2,
  auto_resolve_merge_conflicts: false,
  followup_requires_assignment: false,
  review_status_check_enabled: true,
  plan_dependency_links_readback: true,
  epic_tracking_issue_enabled: false,
  default_max_cost_usd: '',
  default_max_plan_cost_usd: '',
  plan_unattended_max_issues: '',
};

const ULTRAFIX_SETTINGS = {
  ultrafix_escalation_enabled: false,
  ultrafix_escalation_models: [],
  ultrafix_escalation_patience: 3,
  ultrafix_escalation_max_reasoning_levels: 2,
  ultrafix_review_panel_size: 1,
  ultrafix_review_models: [],
  ultrafix_review_exclude_author: true,
  ultrafix_rating_goal: 7,
  ultrafix_max_cycles: 5,
  ultrafix_pause_seconds: 60,
  ultrafix_stall_limit: 4,
  ultrafix_validation: 'on_stall',
};

it('shows the follow-up assignment toggle with copy covering unassigned tasks', () => {
  const onSettingChange = vi.fn(); const onBlur = vi.fn();
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={onSettingChange} onBlur={onBlur} />);
  const toggle = screen.getByLabelText('Follow-ups only from assigned users');
  expect(toggle).not.toBeChecked();
  expect(screen.getByText('Only the people assigned to a task can start follow-ups by commenting. Unassigned tasks are not affected.')).toBeInTheDocument();
  fireEvent.click(toggle); fireEvent.blur(toggle);
  expect(onSettingChange).toHaveBeenCalledOnce();
  expect(onSettingChange.mock.calls[0][0].target.name).toBe('followup_requires_assignment');
  expect(onBlur).toHaveBeenCalledOnce();
});

it('loads the follow-up assignment setting and defaults it to off', () => {
  const load = (settings: object) => parseLoadedData([settings, {}, {}, {}, {}, {}, {}, {}]).settings;
  expect(load({}).followup_requires_assignment).toBe(false);
  expect(load({ followup_requires_assignment: true }).followup_requires_assignment).toBe(true);
});

it('shows the ProPR review status toggle, on by default, and loads it as on unless turned off', () => {
  const onSettingChange = vi.fn();
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={onSettingChange} />);
  const toggle = screen.getByLabelText('Publish the ProPR review status');
  expect(toggle).toBeChecked();
  expect(screen.getByRole('region', { name: 'Repository defaults' })).toContainElement(toggle);
  fireEvent.click(toggle);
  expect(onSettingChange.mock.calls[0][0].target.name).toBe('review_status_check_enabled');
  const load = (settings: object) => parseLoadedData([settings, {}, {}, {}, {}, {}, {}, {}]).settings;
  expect(load({}).review_status_check_enabled).toBe(true);
  expect(load({ review_status_check_enabled: false }).review_status_check_enabled).toBe(false);
});

it('shows the dependency link read-back toggle under Processing, on by default, and loads it as on unless turned off', () => {
  const onSettingChange = vi.fn();
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={onSettingChange} />);
  const toggle = screen.getByLabelText('Read dependency links back from GitHub');
  expect(toggle).toBeChecked();
  expect(screen.getByRole('region', { name: 'Processing' })).toContainElement(toggle);
  fireEvent.click(toggle);
  expect(onSettingChange.mock.calls[0][0].target.name).toBe('plan_dependency_links_readback');
  const load = (settings: object) => parseLoadedData([settings, {}, {}, {}, {}, {}, {}, {}]).settings;
  expect(load({}).plan_dependency_links_readback).toBe(true);
  expect(load({ plan_dependency_links_readback: false }).plan_dependency_links_readback).toBe(false);
});

it('shows the epic tracking issue toggle under Processing, off by default, and loads it as off unless turned on', () => {
  const onSettingChange = vi.fn();
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={onSettingChange} />);
  const toggle = screen.getByLabelText('Create an epic tracking issue');
  expect(toggle).not.toBeChecked();
  expect(screen.getByRole('region', { name: 'Processing' })).toContainElement(toggle);
  fireEvent.click(toggle);
  expect(onSettingChange.mock.calls[0][0].target.name).toBe('epic_tracking_issue_enabled');
  const load = (settings: object) => parseLoadedData([settings, {}, {}, {}, {}, {}, {}, {}]).settings;
  expect(load({}).epic_tracking_issue_enabled).toBe(false);
  expect(load({ epic_tracking_issue_enabled: true }).epic_tracking_issue_enabled).toBe(true);
});

it('groups follow-up and merge defaults apart from processing limits', () => {
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={vi.fn()} />);
  const processing = screen.getByRole('region', { name: 'Processing' });
  const defaults = screen.getByRole('region', { name: 'Repository defaults' });
  expect(processing).toContainElement(screen.getByLabelText('Worker concurrency'));
  expect(processing).toContainElement(screen.getByLabelText('Default spend cap per run (USD)'));
  expect(defaults).toContainElement(screen.getByLabelText('Auto-resolve merge conflicts (default for repositories)'));
  expect(defaults).toContainElement(screen.getByLabelText('Follow-ups only from assigned users'));
  expect(screen.queryByLabelText(/Max cycles/)).toBeNull();
});

it('shows the unattended plan issue limit next to the spend cap', () => {
  const onSettingChange = vi.fn();
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={onSettingChange} />);
  const input = screen.getByLabelText('Unattended plan issue limit');
  expect(screen.getByRole('region', { name: 'Processing' })).toContainElement(input);
  expect(input).toHaveAttribute('placeholder', '25');
  expect(screen.getByText('Largest number of issues a plan may start as an epic or with auto-merge without acknowledging the preflight. 0 disables the check.')).toBeInTheDocument();
  fireEvent.change(input, { target: { value: '40' } });
  expect(onSettingChange.mock.calls[0][0].target.name).toBe('plan_unattended_max_issues');
});

it('loads and saves the unattended plan issue limit, empty meaning the default', () => {
  const load = (settings: object) => parseLoadedData([settings, {}, {}, {}, {}, {}, {}, {}]).settings;
  expect(load({}).plan_unattended_max_issues).toBe('');
  expect(load({ plan_unattended_max_issues: 0 }).plan_unattended_max_issues).toBe('0');
  expect(load({ plan_unattended_max_issues: 40 }).plan_unattended_max_issues).toBe('40');
  expect(planIssueLimitToSave('')).toEqual({ plan_unattended_max_issues: 25 });
  expect(planIssueLimitToSave(' 0 ')).toEqual({ plan_unattended_max_issues: 0 });
  expect(planIssueLimitToSave('1000')).toEqual({ plan_unattended_max_issues: 1000 });
  for (const value of ['1001', '-1', '2.5', 'many']) expect(planIssueLimitToSave(value)).toEqual({});
});

it('names the ultrafix goal a target review score out of 10', () => {
  render(<UltrafixSettingsSection settings={ULTRAFIX_SETTINGS} onSettingChange={vi.fn()} modelAgents={[]} onEscalationModelsChange={vi.fn()} onReviewPanelModelsChange={vi.fn()} />);
  const target = screen.getByLabelText('Target review score');
  expect(target).toHaveValue('7');
  expect(screen.getByRole('option', { name: '7/10 (default)' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: '10/10' })).toBeInTheDocument();
  expect(screen.queryByText('Rating Goal')).toBeNull();
});

it('links the ultrafix docs to an existing docs page and heading', () => {
  render(<UltrafixSettingsSection settings={ULTRAFIX_SETTINGS} onSettingChange={vi.fn()} modelAgents={[]} onEscalationModelsChange={vi.fn()} onReviewPanelModelsChange={vi.fn()} />);
  expectExistingDocsRoute(screen.getByRole('link', { name: 'Ultrafix docs' }).getAttribute('href'));
});

it.each([
  ['openai/gpt-5.5', 'GPT-5.5'],
  ['claude-sonnet-9-1-20990101', 'Claude Sonnet 9.1'],
])('shows a readable unavailable escalation model label for %s while retaining its ID', (modelId, displayName) => {
  const onEscalationModelsChange = vi.fn();
  render(<UltrafixSettingsSection
    settings={{ ...ULTRAFIX_SETTINGS, ultrafix_escalation_enabled: true, ultrafix_escalation_models: [modelId] }}
    onSettingChange={vi.fn()} modelAgents={[]} onEscalationModelsChange={onEscalationModelsChange} onReviewPanelModelsChange={vi.fn()}
  />);

  const modelSelect = screen.getByRole('combobox', { name: 'Escalation model 1' });
  const option = screen.getByRole('option', { name: `${displayName} (unavailable)` });
  expect(modelSelect).toHaveValue(modelId);
  expect(option).toHaveAttribute('value', modelId);
  expect(screen.queryByText(`${modelId} (unavailable)`)).toBeNull();

  fireEvent.change(modelSelect, { target: { value: modelId } });
  expect(onEscalationModelsChange).toHaveBeenCalledWith([modelId]);
});

it('reveals multi-agent review panel controls when reviewers per cycle is 2 or more and formats model names cleanly', () => {
  const onReviewPanelModelsChange = vi.fn();
  const { rerender } = render(<UltrafixSettingsSection
    settings={ULTRAFIX_SETTINGS}
    onSettingChange={vi.fn()} modelAgents={[]} onEscalationModelsChange={vi.fn()} onReviewPanelModelsChange={onReviewPanelModelsChange}
  />);
  expect(screen.queryByLabelText("Exclude PR author's provider")).toBeNull();

  rerender(<UltrafixSettingsSection
    settings={{
      ...ULTRAFIX_SETTINGS,
      ultrafix_review_panel_size: 2,
      ultrafix_review_models: ['claude-sonnet-9-1-20990101'],
      ultrafix_review_exclude_author: true,
    }}
    onSettingChange={vi.fn()} modelAgents={[]} onEscalationModelsChange={vi.fn()} onReviewPanelModelsChange={onReviewPanelModelsChange}
  />);
  expect(screen.getByLabelText("Exclude PR author's provider")).toBeChecked();
  const poolSelect = screen.getByRole('combobox', { name: 'Reviewer pool model 1' });
  expect(poolSelect).toHaveValue('claude-sonnet-9-1-20990101');
  expect(screen.getByRole('option', { name: 'Claude Sonnet 9.1 (unavailable)' })).toBeInTheDocument();
  expect(screen.queryByText('claude-sonnet-9-1-20990101 (unavailable)')).toBeNull();
});

it('defaults clean branch updates to off and exposes both enabled scopes', () => {
  const onSettingChange = vi.fn();
  render(<WorkflowSettingsSection settings={SETTINGS} onSettingChange={onSettingChange} />);
  expect(screen.getByText(/auto_merge.update_before_ci with require_up_to_date/)).toBeInTheDocument();
  const select = screen.getByLabelText('Update cleanly behind PR branches');
  expect(select).toHaveValue('off');
  for (const mode of ['failing_or_active', 'all_open']) {
    fireEvent.change(select, { target: { value: mode } });
    expect(onSettingChange.mock.lastCall?.[0].target.name).toBe('clean_branch_update_mode');
    expect(parseLoadedData([{ clean_branch_update_mode: mode }, {}, {}, {}, {}, {}, {}, {}]).settings.clean_branch_update_mode).toBe(mode);
  }
});
