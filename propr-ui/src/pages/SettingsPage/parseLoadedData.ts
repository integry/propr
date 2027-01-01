import { DEFAULT_MAX_PROVIDER_REPLACEMENTS, parseUsageTipsSettings } from '@propr/shared';
import { AgentConfig, type AgentCliVersionState, SummarizationSettings } from '../../api/proprApi';
import { Settings } from './types';
import { agentTankModeFromLegacyEnabled, isAgentTankMode, normalizeEpicSubPrCoverage, normalizeReviewContextBudgetPercent, normalizeReviewRepositoryAccess } from '@propr/shared';

/** Mirror DEFAULT_PLAN_UNATTENDED_MAX_ISSUES and MAX_PLAN_UNATTENDED_MAX_ISSUES in @propr/core. */
export const DEFAULT_PLAN_UNATTENDED_MAX_ISSUES = 25;
export const MAX_PLAN_UNATTENDED_MAX_ISSUES = 1000;

// Helper function to determine default agent alias
function resolveDefaultAgentAlias(savedAlias: string | undefined, enabledAgents: AgentConfig[]): string {
  if (savedAlias) return savedAlias;
  const defaultCandidates = enabledAgents.filter(agent => agent.type !== 'dot');
  const claudeAgent = defaultCandidates.find((a: AgentConfig) =>
    a.alias.toLowerCase() === 'claude' || a.alias.toLowerCase().includes('claude')
  );
  return claudeAgent?.alias ?? defaultCandidates[0]?.alias ?? '';
}

interface SettingsApiData {
  worker_concurrency?: string;
  max_provider_replacements?: number;
  analysis_model_fast?: string;
  planner_context_model?: string;
  planner_peer_review_enabled?: boolean;
  planner_peer_review_models?: string[];
  planner_peer_review_panel_size?: number;
  planner_peer_review_max_cycles?: number;
  planner_generation_model?: string;
  default_agent_alias?: string;
  github_user_whitelist?: string[];
  usage_tips_enabled?: boolean;
  plugin_outbound_endpoint_limit?: number;
  plugin_chat_destination_limit?: number;
  clean_branch_update_mode?: 'off' | 'failing_or_active' | 'all_open';
  auto_resolve_merge_conflicts?: boolean;
  followup_requires_assignment?: boolean;
  review_status_check_enabled?: boolean;
  plan_dependency_links_readback?: boolean;
  epic_tracking_issue_enabled?: boolean;
  dashboard_summary_enabled?: boolean;
  model_reasoning_level?: string;
  pr_review_model?: string;
  pr_review_use_panel?: boolean;
  pr_review_prompt?: string;
  pr_review_context_enabled?: boolean;
  pr_review_context_model?: string;
  pr_review_max_context_tokens?: number;
  pr_review_context_budget_percent?: number;
  epic_review_sub_pr_coverage?: string;
  pr_review_repository_access?: string;
  ultrafix_escalation_enabled?: boolean;
  ultrafix_escalation_models?: string[];
  ultrafix_escalation_patience?: number;
  ultrafix_escalation_max_reasoning_levels?: number;
  ultrafix_review_panel_size?: number;
  ultrafix_review_models?: string[];
  ultrafix_review_exclude_author?: boolean;
  ultrafix_rating_goal?: number;
  ultrafix_max_cycles?: number;
  ultrafix_pause_seconds?: number;
  ultrafix_stall_limit?: number;
  ultrafix_validation?: string;
  default_max_cost_usd?: number;
  default_max_plan_cost_usd?: number;
  plan_unattended_max_issues?: number;
  agent_stall_timeout_ms?: number | null;
  agent_tool_stall_timeout_ms?: number | null;
  agent_degenerate_output_limit?: number | null;
  agent_watchdog_defaults?: Settings['agent_watchdog_defaults'];
  agent_network_mode?: unknown;
  agent_network_mode_enforced?: unknown;
  agent_network_allow?: unknown;
  agent_network_ignore_repository_allow?: unknown;
  agent_network_defaults?: Settings['agent_network_defaults'];
}

/** The spend cap as typed in Settings: empty for no cap (0 or unset). */
function costCapInput(amount: number | undefined): string {
  return amount ? String(amount) : '';
}

/** The unattended plan issue limit as typed in Settings: empty when the server reports none. */
function planIssueLimitInput(limit: number | undefined): string {
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 ? String(limit) : '';
}

function watchdogOverride(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** One host per line (commas also separate), normalized and deduplicated. */
export function parseAllowlistDraft(draft: string): string[] {
  return [...new Set(draft.split(/[\s,]+/).map(host => host.trim().toLowerCase()).filter(Boolean))];
}

type AgentNetworkOverrideName = 'agent_network_mode' | 'agent_network_mode_enforced' | 'agent_network_allow' | 'agent_network_ignore_repository_allow';

/** Stored network overrides; anything unexpected reads as "use the default". */
export function networkOverrides(data: Pick<SettingsApiData, AgentNetworkOverrideName>): Pick<Settings, AgentNetworkOverrideName> {
  const mode = data.agent_network_mode;
  const allow = data.agent_network_allow;
  return {
    agent_network_mode: mode === 'open' || mode === 'restricted' ? mode : null,
    agent_network_mode_enforced: typeof data.agent_network_mode_enforced === 'boolean' ? data.agent_network_mode_enforced : null,
    agent_network_allow: Array.isArray(allow) && allow.every(host => typeof host === 'string') ? allow as string[] : null,
    agent_network_ignore_repository_allow: typeof data.agent_network_ignore_repository_allow === 'boolean' ? data.agent_network_ignore_repository_allow : null,
  };
}

function providerReplacements(settingsData: SettingsApiData): number {
  return settingsData.max_provider_replacements ?? DEFAULT_MAX_PROVIDER_REPLACEMENTS;
}

/** Sends the typed spend cap as a USD amount (empty = 0, no cap); a value that is not one is left unsaved. */
export function costCapToSave(value: string): { default_max_cost_usd?: number } {
  const trimmed = value.trim();
  if (!trimmed) return { default_max_cost_usd: 0 };
  const amount = Number(trimmed);
  return Number.isFinite(amount) && amount >= 0 ? { default_max_cost_usd: amount } : {};
}

/** Sends the typed plan spend ceiling as a USD amount (empty = 0, no ceiling); a value that is not one is left unsaved. */
export function planCostCeilingToSave(value: string): { default_max_plan_cost_usd?: number } {
  const trimmed = value.trim();
  if (!trimmed) return { default_max_plan_cost_usd: 0 };
  const amount = Number(trimmed);
  return Number.isFinite(amount) && amount >= 0 ? { default_max_plan_cost_usd: amount } : {};
}

/** Sends the typed plan issue limit (empty = default 25); a value outside 0-1000 is left unsaved. */
export function planIssueLimitToSave(value: string): { plan_unattended_max_issues?: number } {
  const trimmed = value.trim();
  if (!trimmed) return { plan_unattended_max_issues: DEFAULT_PLAN_UNATTENDED_MAX_ISSUES };
  const limit = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  return Number.isSafeInteger(limit) && limit <= MAX_PLAN_UNATTENDED_MAX_ISSUES ? { plan_unattended_max_issues: limit } : {};
}

/** Convert one edited form field to its wire representation. */
export function settingDraftToSave(name: string, value: string | number | boolean): Record<string, unknown> {
  if (name === 'worker_concurrency') {
    if (!value) return {};
    const concurrency = parseInt(String(value));
    if (isNaN(concurrency)) throw new Error('Worker concurrency must be a number');
    return { worker_concurrency: concurrency };
  }
  if (name === 'default_max_cost_usd') return costCapToSave(String(value));
  if (name === 'default_max_plan_cost_usd') return planCostCeilingToSave(String(value));
  if (name === 'plan_unattended_max_issues') return planIssueLimitToSave(String(value));
  return { [name]: value };
}

/** Shared defaults for the initial form and for settings omitted by older servers. */
export function reviewSettings(settingsData: SettingsApiData) {
  return {
    pr_review_model: settingsData.pr_review_model || '',
    pr_review_use_panel: settingsData.pr_review_use_panel === true,
    pr_review_prompt: settingsData.pr_review_prompt || '',
    pr_review_context_enabled: settingsData.pr_review_context_enabled ?? true,
    pr_review_context_model: settingsData.pr_review_context_model || '',
    pr_review_max_context_tokens: settingsData.pr_review_max_context_tokens ?? 0,
    // Older servers omit the percentage; missing means automatic (100%).
    pr_review_context_budget_percent: normalizeReviewContextBudgetPercent(settingsData.pr_review_context_budget_percent),
    epic_review_sub_pr_coverage: normalizeEpicSubPrCoverage(settingsData.epic_review_sub_pr_coverage),
    pr_review_repository_access: normalizeReviewRepositoryAccess(settingsData.pr_review_repository_access),
  };
}

/** The Ultrafix settings, with the defaults an older server leaves out. */
function ultrafixSettings(settingsData: SettingsApiData) {
  return {
    ultrafix_escalation_enabled: settingsData.ultrafix_escalation_enabled ?? false,
    ultrafix_escalation_models: settingsData.ultrafix_escalation_models ?? [],
    ultrafix_escalation_patience: settingsData.ultrafix_escalation_patience ?? 3,
    ultrafix_escalation_max_reasoning_levels: settingsData.ultrafix_escalation_max_reasoning_levels ?? 2,
    ultrafix_review_panel_size: settingsData.ultrafix_review_panel_size ?? 1,
    ultrafix_review_models: settingsData.ultrafix_review_models ?? [],
    ultrafix_review_exclude_author: settingsData.ultrafix_review_exclude_author ?? true,
    ultrafix_rating_goal: settingsData.ultrafix_rating_goal ?? 7,
    ultrafix_max_cycles: settingsData.ultrafix_max_cycles ?? 5,
    ultrafix_pause_seconds: settingsData.ultrafix_pause_seconds ?? 60,
    ultrafix_stall_limit: settingsData.ultrafix_stall_limit ?? 4,
    ultrafix_validation: settingsData.ultrafix_validation ?? 'on_stall',
  };
}

function buildSettings(settingsData: SettingsApiData, enabledAgents: AgentConfig[]): Settings {
  return {
    worker_concurrency: settingsData.worker_concurrency || '',
    max_provider_replacements: providerReplacements(settingsData),
    analysis_model_fast: settingsData.analysis_model_fast || '',
    planner_context_model: settingsData.planner_context_model || '',
    planner_peer_review_enabled: settingsData.planner_peer_review_enabled ?? false,
    planner_peer_review_models: settingsData.planner_peer_review_models ?? [],
    planner_peer_review_panel_size: settingsData.planner_peer_review_panel_size ?? 2,
    planner_peer_review_max_cycles: settingsData.planner_peer_review_max_cycles ?? 1,
    planner_generation_model: settingsData.planner_generation_model || '',
    default_agent_alias: resolveDefaultAgentAlias(settingsData.default_agent_alias, enabledAgents),
    plugin_outbound_endpoint_limit: settingsData.plugin_outbound_endpoint_limit,
    plugin_chat_destination_limit: settingsData.plugin_chat_destination_limit,
    clean_branch_update_mode: settingsData.clean_branch_update_mode ?? 'off',
    auto_resolve_merge_conflicts: settingsData.auto_resolve_merge_conflicts ?? false,
    followup_requires_assignment: settingsData.followup_requires_assignment === true,
    // On unless explicitly turned off.
    review_status_check_enabled: settingsData.review_status_check_enabled !== false,
    plan_dependency_links_readback: settingsData.plan_dependency_links_readback !== false,
    // Off unless explicitly turned on.
    epic_tracking_issue_enabled: settingsData.epic_tracking_issue_enabled === true,
    usage_tips_enabled: parseUsageTipsSettings({ ...settingsData }).enabled,
    dashboard_summary_enabled: settingsData.dashboard_summary_enabled === true,
    model_reasoning_level: settingsData.model_reasoning_level || '',
    ...reviewSettings(settingsData),
    ...ultrafixSettings(settingsData),
    default_max_cost_usd: costCapInput(settingsData.default_max_cost_usd),
    default_max_plan_cost_usd: costCapInput(settingsData.default_max_plan_cost_usd),
    plan_unattended_max_issues: planIssueLimitInput(settingsData.plan_unattended_max_issues),
    agent_stall_timeout_ms: watchdogOverride(settingsData.agent_stall_timeout_ms),
    agent_tool_stall_timeout_ms: watchdogOverride(settingsData.agent_tool_stall_timeout_ms),
    agent_degenerate_output_limit: watchdogOverride(settingsData.agent_degenerate_output_limit),
    agent_watchdog_defaults: settingsData.agent_watchdog_defaults,
    ...networkOverrides(settingsData),
    agent_network_defaults: settingsData.agent_network_defaults,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseLoadedData(results: any[]) {
  const [sData, kData, ignoreData, pLabelData, pLabelsData, aData, sumData, atData] = results;
  const settingsData = sData as SettingsApiData;
  const agentsList = (aData as { agents?: AgentConfig[] }).agents || [];
  const enabledAgents = agentsList.filter((a: AgentConfig) => a.enabled);
  const whitelistRaw = settingsData.github_user_whitelist || [];
  const summarizationData = sumData as SummarizationSettings;
  return {
    settings: buildSettings(settingsData, enabledAgents),
    whitelist: Array.isArray(whitelistRaw) ? whitelistRaw : [],
    keywords: (kData as { followup_keywords?: string[] }).followup_keywords || [],
    ignoreKeywords: (ignoreData as { followup_ignore_keywords?: string[] }).followup_ignore_keywords || [],
    prLabel: (pLabelData as { pr_label?: string }).pr_label || 'propr',
    primaryLabels: (pLabelsData as { primary_processing_labels?: string[] }).primary_processing_labels || ['AI'],
    agents: agentsList.map(agent => {
      const state = (aData.cliVersionStates as AgentCliVersionState[] | undefined)?.find(
        row => row.agentId === agent.id && row.type === agent.type && row.alias === agent.alias,
      );
      return { ...agent, verifiedCliVersion: state?.reviewCliVersion };
    }),
    summarizationSettings: {
      enabled: summarizationData.enabled || false,
      agent_alias: summarizationData.agent_alias || '',
      fallback_agent_alias: summarizationData.fallback_agent_alias || '',
      custom_prompt: summarizationData.custom_prompt,
      default_prompt: summarizationData.default_prompt,
      runtime: summarizationData.runtime,
    },
    // An older backend answers with only `{ enabled, url }`; derive the mode
    // from it so the UI never renders an undefined radio selection.
    agentTankSettings: {
      mode: isAgentTankMode(atData.mode) ? atData.mode : agentTankModeFromLegacyEnabled(atData.enabled),
      enabled: atData.enabled || false,
      url: atData.url || 'http://0.0.0.0:3456'
    },
  };
}
