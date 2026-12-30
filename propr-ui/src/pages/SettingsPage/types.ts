export interface Settings {
  worker_concurrency: string;
  max_provider_replacements: number;
  analysis_model_fast: string;
  planner_context_model: string;
  planner_peer_review_enabled: boolean;
  planner_peer_review_models: string[];
  planner_peer_review_panel_size: number;
  planner_peer_review_max_cycles: number;
  planner_generation_model: string;
  default_agent_alias: string;
  usage_tips_enabled?: boolean;
  plugin_outbound_endpoint_limit?: number;
  plugin_chat_destination_limit?: number;
  clean_branch_update_mode?: 'off' | 'failing_or_active' | 'all_open';
  auto_resolve_merge_conflicts: boolean;
  followup_requires_assignment: boolean;
  review_status_check_enabled: boolean;
  plan_dependency_links_readback: boolean;
  epic_tracking_issue_enabled: boolean;
  dashboard_summary_enabled?: boolean;
  model_reasoning_level: string;
  pr_review_model: string;
  pr_review_use_panel: boolean;
  pr_review_prompt: string;
  pr_review_context_enabled: boolean;
  pr_review_context_model: string;
  /** Retained legacy absolute cap; 0 when none. */
  pr_review_max_context_tokens: number;
  pr_review_context_budget_percent: number;
  /** Read-only checkout of the reviewed head for reviewers: off, partial or always. */
  epic_review_sub_pr_coverage: string;
  pr_review_repository_access: string;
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
  /** Ultrafix reviews without a better score before the loop ends as stalled; 0 = off. */
  ultrafix_stall_limit: number;
  /** When Ultrafix validates findings before a fix: off, static or on_stall. */
  ultrafix_validation: string;
  /** Instance default per-run spend cap in USD as typed; empty or 0 = no cap. */
  default_max_cost_usd: string;
  default_max_plan_cost_usd: string;
  /** Unattended plan issue limit as typed; empty = default (25), 0 disables the check. */
  plan_unattended_max_issues: string;
  /** Watchdog overrides; null uses the built-in default. */
  agent_stall_timeout_ms: number | null;
  agent_tool_stall_timeout_ms: number | null;
  agent_degenerate_output_limit: number | null;
  /** Built-in defaults reported by the server (read-only). */
  agent_watchdog_defaults?: Partial<Record<AgentWatchdogSettingName, number>>;
  /** Network policy overrides; null uses the built-in default. */
  agent_network_mode: 'open' | 'restricted' | null;
  agent_network_mode_enforced: boolean | null;
  agent_network_allow: string[] | null;
  agent_network_ignore_repository_allow: boolean | null;
  /** Built-in defaults reported by the server (read-only). */
  agent_network_defaults?: AgentNetworkDefaults;
  // github_user_whitelist is now handled as string[] in main state
}

export type AgentWatchdogSettingName = 'agent_stall_timeout_ms' | 'agent_tool_stall_timeout_ms' | 'agent_degenerate_output_limit';
export type AgentWatchdogValues = Record<AgentWatchdogSettingName, number | null>;
export type AgentNetworkSettingName = 'agent_network_mode' | 'agent_network_mode_enforced' | 'agent_network_allow' | 'agent_network_ignore_repository_allow';
export interface AgentNetworkValues {
  agent_network_mode: 'open' | 'restricted' | null;
  agent_network_mode_enforced: boolean | null;
  agent_network_allow: string[] | null;
  agent_network_ignore_repository_allow: boolean | null;
}
export interface AgentNetworkDefaults {
  agent_network_mode?: 'open' | 'restricted';
  agent_network_mode_enforced?: boolean;
  agent_network_allow?: string[];
  agent_network_ignore_repository_allow?: boolean;
}

export interface AlertProps {
  message: string;
  type: 'error' | 'success' | 'warning';
}
