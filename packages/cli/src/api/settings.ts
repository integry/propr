import { AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MAX, AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MIN, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN, MAX_PROVIDER_REPLACEMENTS_LIMIT, TOKEN_OUTLIER_SETTING_NAMES, ULTRAFIX_REVIEW_PANEL_SIZE_MAX, ULTRAFIX_REVIEW_PANEL_SIZE_MIN, describeTokenOutlierSettingRange, isTokenOutlierSettingName, parseMaxProviderReplacements, parseTokenOutlierSetting, parseUltrafixReviewPanelSize, isUltrafixValidationMode, ULTRAFIX_VALIDATION_MODES, type TokenOutlierSettings, type UltrafixValidationMode } from '@propr/shared';
/**
 * System Settings API
 *
 * Functions for interacting with the ProPR backend system settings endpoints.
 * These functions provide a typed interface to view and update global system configuration
 * like worker concurrency and model settings.
 */

import { ApiClient, createApiClient } from "./client.js";
import {
  REASONING_LEVELS,
  REVIEW_CONTEXT_BUDGET_PERCENT_OPTIONS,
  REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MAX,
  REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MIN,
  REVIEW_REPOSITORY_ACCESS_MODES,
  isValidLegacyReviewMaxContextTokens,
  isValidReviewContextBudgetPercent,
  isValidReviewRepositoryAccess,
  normalizeModelReasoningLevel,
  type ReviewRepositoryAccessMode,
} from "@propr/shared";

/**
 * Maximum allowed length for the free-form `pr_review_prompt` setting.
 * Mirrors the server-side limit enforced in the config routes.
 */
const MAX_PR_REVIEW_PROMPT_LENGTH = 20000;

/**
 * Range of `agent_run_usage_pause_percent`. Mirrors AGENT_RUN_USAGE_PAUSE_PERCENT_MIN/MAX
 * in @propr/core, which the config routes validate against.
 */
export const AGENT_RUN_USAGE_PAUSE_PERCENT_MIN = 50;
export const AGENT_RUN_USAGE_PAUSE_PERCENT_MAX = 100;

/** Upper bound of `plan_unattended_max_issues`. Mirrors MAX_PLAN_UNATTENDED_MAX_ISSUES in @propr/core. */
export const MAX_PLAN_UNATTENDED_MAX_ISSUES = 1000;

const CLEAN_BRANCH_UPDATE_MODES = ["off", "failing_or_active", "all_open"] as const;
type CleanBranchUpdateMode = typeof CLEAN_BRANCH_UPDATE_MODES[number];

/**
 * System settings configuration object.
 * These settings control global system behavior. Includes the token-outlier alert settings (`token_outlier_*`), always present in responses.
 */
export interface SystemSettings extends Partial<TokenOutlierSettings> {
  usage_tips_enabled: boolean;
  /**
   * Alias of the default implementation agent.
   */
  default_agent_alias?: string;

  /**
   * Number of concurrent workers for processing tasks.
   */
  worker_concurrency: number;

  /**
   * Replacement attempts dispatched after transient provider failures (0 disables).
   */
  max_provider_replacements?: number;

  /**
   * List of GitHub usernames allowed to use the system.
   */
  github_user_whitelist: string[];

  /**
   * Model identifier for fast analysis operations.
   */
  analysis_model_fast: string;

  /**
   * Model identifier for planner context generation.
   */
  planner_context_model: string;

  /**
   * Model identifier for planner generation.
   */
  planner_generation_model: string;

  /**
   * @deprecated Retained for REST compatibility only. Post-implementation analysis
   * was removed, so this setting has no effect.
   */
  auto_followup_score_threshold: number;

  /** Deprecation reasons for legacy settings returned by the server. */
  deprecated_settings?: Record<string, string>;

  /**
   * When enabled, the system will automatically merge the PR base branch into
   * contributor branches and ask an agent to resolve any conflicts.
   */
  auto_resolve_merge_conflicts: boolean;
  /** Maximum automatic merge-conflict resolution attempts per PR within a rolling 24h window (1-50, default 3). */
  auto_resolve_merge_conflicts_max_attempts?: number;
  clean_branch_update_mode?: CleanBranchUpdateMode;
  dashboard_summary_enabled: boolean;
  ultrafix_independent?: boolean;
  followup_requires_assignment: boolean;
  /** Publish each review result as a `ProPR review` check run or commit status (default true). */
  review_status_check_enabled?: boolean;
  /** Graph epics read the GitHub "blocked by" links of unstarted issues back (default true). */
  plan_dependency_links_readback?: boolean;
  /** Starting an epic plan creates a GitHub tracking issue with the plan's issues as sub-issues (default false). */
  epic_tracking_issue_enabled?: boolean;

  /**
   * Global reasoning effort/level for supported GPT and Claude agents.
   * Empty string means use the selected agent CLI's built-in default.
   */
  model_reasoning_level: string;

  /**
   * Model identifier used for full PR reviews.
   * Empty string means use the default agent model.
   */
  pr_review_model: string;

  /**
   * Operator-configured review prompt that overrides the default high-level
   * review guidance. Empty string means use the built-in review prompt.
   */
  pr_review_prompt: string;

  /** Whether PR reviews gather related unchanged repository context. */
  pr_review_context_enabled: boolean;

  /** Model used by the read-only PR review context scout. */
  pr_review_context_model: string;

  /**
   * Legacy absolute PR review input token cap; 0 means no cap. When positive,
   * the lower of this cap and the percentage budget applies.
   */
  pr_review_max_context_tokens: number;

  /** Review context budget: percentage (10-100, steps of 10) of each reviewer's safe input capacity. */
  pr_review_context_budget_percent: number;

  /** Read-only checkout of the reviewed head for reviewers: off, partial or always. */
  epic_review_sub_pr_coverage: "on" | "off";
  pr_review_repository_access: ReviewRepositoryAccessMode;
  pr_review_use_panel?: boolean;

  /**
   * Target quality rating (1-10) that ultrafix cycles aim to reach.
   */
  ultrafix_escalation_enabled: boolean;
  ultrafix_escalation_models: string[];
  ultrafix_escalation_patience: number;
  ultrafix_escalation_max_reasoning_levels: number;
  ultrafix_review_panel_size?: number;
  planner_peer_review_enabled?: boolean;
  planner_peer_review_models?: string[];
  planner_peer_review_panel_size?: number;
  planner_peer_review_max_cycles?: number;
  ultrafix_review_models?: string[];
  ultrafix_review_exclude_author?: boolean;
  ultrafix_rating_goal: number;

  /**
   * Maximum number of ultrafix improvement cycles before stopping.
   */
  ultrafix_max_cycles: number;

  /**
   * Pause duration in seconds between ultrafix cycles.
   */
  ultrafix_pause_seconds: number;

  /**
   * Consecutive ultrafix reviews without a better score before the loop ends as stalled (0 = off).
   */
  ultrafix_stall_limit: number;

  /**
   * When ultrafix loops validate findings before a fix: off, static or on_stall.
   */
  ultrafix_validation?: UltrafixValidationMode;

  /**
   * Instance default per-run spend cap in USD (0 = no cap).
   */
  default_max_cost_usd?: number;

  /** Instance default plan spend ceiling in USD for plans without their own maxPlanCostUsd (0 = none). */
  default_max_plan_cost_usd?: number;

  /** Largest plan an epic or auto-merge start accepts without acknowledging the preflight (0 = no limit, default 25). */
  plan_unattended_max_issues?: number;

  /**
   * Milliseconds an Ultrafix review may wait for blocking CI before the loop stops.
   */
  ultrafix_ci_wait_timeout_ms: number;

  /** Milliseconds a Claude goal's ask_operator question waits for an answer (default 24 hours). */
  goal_question_max_wait_ms?: number;

  /** Defer or skip unattended agent runs at or above this % of provider subscription usage (50-100, default 90). */
  agent_run_usage_pause_percent?: number;

  /** Consecutive unproductive scheduled automation runs before the owner is notified (1-50, default 3). */
  automation_unproductive_run_threshold?: number;

  /** Agent network policy overrides; null uses the environment default. */
  agent_network_mode?: "open" | "restricted" | null;
  agent_network_mode_enforced?: boolean | null;
  agent_network_allow?: string[] | null;
  agent_network_ignore_repository_allow?: boolean | null;
  agent_network_defaults?: Record<string, unknown>;
  agent_network_effective?: Record<string, unknown>;

  /**
   * Agent watchdog overrides (null = the environment default applies; 0 disables the rule).
   * Absent when the server predates the watchdog.
   */
  agent_stall_timeout_ms?: number | null;
  agent_tool_stall_timeout_ms?: number | null;
  agent_degenerate_output_limit?: number | null;
  /** Environment defaults used when an override is null. */
  agent_watchdog_defaults?: Record<string, number>;
  /** Thresholds in force for the next agent run. */
  agent_watchdog_effective?: Record<string, number>;
}

export const NAMED_CONFIG_ENDPOINTS = {
  prLabel: "/api/config/pr-label",
  aiPrimaryTag: "/api/config/ai-primary-tag",
  primaryProcessingLabels: "/api/config/primary-processing-labels",
  followupKeywords: "/api/config/followup-keywords",
  followupIgnoreKeywords: "/api/config/followup-ignore-keywords",
} as const;

export type NamedConfigEndpoint =
  typeof NAMED_CONFIG_ENDPOINTS[keyof typeof NAMED_CONFIG_ENDPOINTS];

export interface NamedConfigValueByEndpoint {
  "/api/config/pr-label": { pr_label: string };
  "/api/config/ai-primary-tag": { ai_primary_tag: string };
  "/api/config/primary-processing-labels": { primary_processing_labels: string[] };
  "/api/config/followup-keywords": { followup_keywords: string[] };
  "/api/config/followup-ignore-keywords": { followup_ignore_keywords: string[] };
}

export interface ReindexAllResponse {
  success: boolean;
  repositoriesQueued: number;
  repositoriesSkippedCooldown: number;
  repositoriesSkippedAlreadyQueued: number;
  repositoriesFailedClone: number;
  ignoreCooldown: boolean;
}

/**
 * Response from the get settings endpoint.
 */
export type GetSettingsResponse = SystemSettings;

/**
 * Options for updating a setting.
 * Supports partial updates - only include fields you want to change.
 */
export interface UpdateSettingsOptions extends Partial<TokenOutlierSettings> {
  usage_tips_enabled?: boolean;
  /**
   * Alias of the default implementation agent.
   */
  default_agent_alias?: string;

  /**
   * Number of concurrent workers for processing tasks.
   */
  worker_concurrency?: number;

  /**
   * Replacement attempts dispatched after transient provider failures (0 disables).
   */
  max_provider_replacements?: number;

  /**
   * List of GitHub usernames allowed to use the system.
   */
  github_user_whitelist?: string[];

  /**
   * Model identifier for fast analysis operations.
   */
  analysis_model_fast?: string;

  /**
   * Model identifier for planner context generation.
   */
  planner_context_model?: string;

  /**
   * Model identifier for planner generation.
   */
  planner_generation_model?: string;

  /**
   * @deprecated Legacy REST update option accepted for compatibility only.
   * Post-implementation analysis was removed, so writing this has no effect.
   */
  auto_followup_score_threshold?: number;

  /**
   * When enabled, the system will automatically merge the PR base branch into
   * contributor branches and ask an agent to resolve any conflicts.
   */
  auto_resolve_merge_conflicts?: boolean;
  auto_resolve_merge_conflicts_max_attempts?: number;
  clean_branch_update_mode?: CleanBranchUpdateMode;
  dashboard_summary_enabled?: boolean;
  ultrafix_independent?: boolean;
  followup_requires_assignment?: boolean;
  review_status_check_enabled?: boolean;
  /** Graph epics read the GitHub "blocked by" links of unstarted issues back (default true). */
  plan_dependency_links_readback?: boolean;
  /** Starting an epic plan creates a GitHub tracking issue with the plan's issues as sub-issues (default false). */
  epic_tracking_issue_enabled?: boolean;

  /**
   * Global reasoning effort/level for supported GPT and Claude agents.
   * Empty string means use the selected agent CLI's built-in default.
   */
  model_reasoning_level?: string;

  /**
   * Model identifier used for full PR reviews.
   * Empty string means use the default agent model.
   */
  pr_review_model?: string;

  /**
   * Operator-configured review prompt that overrides the default high-level
   * review guidance. Empty string means use the built-in review prompt.
   */
  pr_review_prompt?: string;

  /** Whether PR reviews gather related unchanged repository context. */
  pr_review_context_enabled?: boolean;

  /** Model used by the read-only PR review context scout. */
  pr_review_context_model?: string;

  /** Legacy absolute PR review input token cap; 0 removes it. */
  pr_review_max_context_tokens?: number;

  /** Review context budget percentage (10-100, steps of 10). */
  pr_review_context_budget_percent?: number;

  /** Read-only checkout of the reviewed head for reviewers: off, partial or always. */
  epic_review_sub_pr_coverage?: "on" | "off";
  pr_review_repository_access?: ReviewRepositoryAccessMode;

  /**
   * Target quality rating (1-10) that ultrafix cycles aim to reach.
   */
  ultrafix_escalation_enabled?: boolean;
  ultrafix_escalation_models?: string[];
  ultrafix_escalation_patience?: number;
  ultrafix_escalation_max_reasoning_levels?: number;
  ultrafix_review_panel_size?: number;
  planner_peer_review_enabled?: boolean;
  planner_peer_review_models?: string[];
  planner_peer_review_panel_size?: number;
  planner_peer_review_max_cycles?: number;
  ultrafix_review_models?: string[];
  ultrafix_review_exclude_author?: boolean;
  pr_review_use_panel?: boolean;
  ultrafix_rating_goal?: number;

  /**
   * Maximum number of ultrafix improvement cycles before stopping.
   */
  ultrafix_max_cycles?: number;

  /**
   * Pause duration in seconds between ultrafix cycles.
   */
  ultrafix_pause_seconds?: number;

  /**
   * Consecutive ultrafix reviews without a better score before the loop ends as stalled (0 = off).
   */
  ultrafix_stall_limit?: number;

  /**
   * When ultrafix loops validate findings before a fix: off, static or on_stall.
   */
  ultrafix_validation?: UltrafixValidationMode;

  /**
   * Instance default per-run spend cap in USD (0 = no cap).
   */
  default_max_cost_usd?: number;

  /** Instance default plan spend ceiling in USD for plans without their own maxPlanCostUsd (0 = none). */
  default_max_plan_cost_usd?: number;

  /** Largest plan an epic or auto-merge start accepts without acknowledging the preflight (0 = no limit, default 25). */
  plan_unattended_max_issues?: number;

  /**
   * Milliseconds an Ultrafix review may wait for blocking CI before the loop stops.
   */
  ultrafix_ci_wait_timeout_ms?: number;

  /** Milliseconds a Claude goal's ask_operator question waits for an answer (at least 60000). */
  goal_question_max_wait_ms?: number;

  /** Usage pause threshold for unattended agent runs (50-100). */
  agent_run_usage_pause_percent?: number;

  /** Unproductive scheduled runs before the owner is notified (1-50). */
  automation_unproductive_run_threshold?: number;

  /** Agent watchdog overrides; null restores the environment default. */
  agent_stall_timeout_ms?: number | null;
  agent_tool_stall_timeout_ms?: number | null;
  agent_degenerate_output_limit?: number | null;

  /** Agent network policy overrides; null restores the environment default. */
  agent_network_mode?: "open" | "restricted" | null;
  agent_network_mode_enforced?: boolean | null;
  agent_network_allow?: string[] | null;
  agent_network_ignore_repository_allow?: boolean | null;
}

/**
 * Response from update settings endpoint.
 */
export interface UpdateSettingsResponse {
  /**
   * Whether the operation was successful.
   */
  success: boolean;

  /**
   * The updated settings object.
   */
  settings: UpdateSettingsOptions;

  /**
   * Non-blocking compatibility warnings detected after the settings were saved.
   */
  warnings?: string[];
}

/**
 * Valid setting keys that can be updated.
 */
export type SettingKey = Exclude<keyof SystemSettings, 'auto_followup_score_threshold' | 'deprecated_settings' | 'agent_watchdog_defaults' | 'agent_watchdog_effective' | 'agent_network_defaults' | 'agent_network_effective'>;

/**
 * List of valid setting keys for validation.
 */
export const VALID_SETTING_KEYS: SettingKey[] = [
  "usage_tips_enabled",
  "default_agent_alias",
  "worker_concurrency",
  "max_provider_replacements",
  "github_user_whitelist",
  "analysis_model_fast",
  "planner_context_model",
  "planner_generation_model",
  "auto_resolve_merge_conflicts",
  "auto_resolve_merge_conflicts_max_attempts",
  "clean_branch_update_mode",
  "dashboard_summary_enabled",
  "ultrafix_independent",
  "followup_requires_assignment",
  "review_status_check_enabled",
  "plan_dependency_links_readback",
  "epic_tracking_issue_enabled",
  "model_reasoning_level",
  "pr_review_model",
  "pr_review_prompt",
  "pr_review_context_enabled",
  "pr_review_context_model",
  "pr_review_max_context_tokens",
  "pr_review_context_budget_percent",
  "epic_review_sub_pr_coverage",
  "pr_review_repository_access",
  "pr_review_use_panel",
  "ultrafix_escalation_enabled",
  "ultrafix_escalation_models",
  "ultrafix_escalation_patience",
  "ultrafix_escalation_max_reasoning_levels",
  "ultrafix_review_panel_size",
  "planner_peer_review_enabled",
  "planner_peer_review_models",
  "planner_peer_review_panel_size",
  "planner_peer_review_max_cycles",
  "ultrafix_review_models",
  "ultrafix_review_exclude_author",
  "ultrafix_rating_goal",
  "ultrafix_max_cycles",
  "ultrafix_pause_seconds",
  "ultrafix_stall_limit",
  "ultrafix_validation",
  "default_max_cost_usd",
  "default_max_plan_cost_usd",
  "plan_unattended_max_issues",
  "ultrafix_ci_wait_timeout_ms",
  "goal_question_max_wait_ms",
  "agent_run_usage_pause_percent",
  "automation_unproductive_run_threshold",
  "agent_stall_timeout_ms",
  "agent_tool_stall_timeout_ms",
  "agent_degenerate_output_limit",
  "agent_network_mode",
  "agent_network_mode_enforced",
  "agent_network_allow",
  "agent_network_ignore_repository_allow",
  ...TOKEN_OUTLIER_SETTING_NAMES,
];

/** Inclusive ranges of the integer settings the config routes validate with validateStrictInt. */
const INTEGER_SETTING_RANGES = {
  agent_run_usage_pause_percent: [AGENT_RUN_USAGE_PAUSE_PERCENT_MIN, AGENT_RUN_USAGE_PAUSE_PERCENT_MAX],
  automation_unproductive_run_threshold: [AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MIN, AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MAX],
  plan_unattended_max_issues: [0, MAX_PLAN_UNATTENDED_MAX_ISSUES],
  auto_resolve_merge_conflicts_max_attempts: [AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX],
} as const;

/**
 * Validates if a string is a valid setting key.
 *
 * @param key - The key to validate.
 * @returns True if the key is valid, false otherwise.
 */
export function isValidSettingKey(key: string): key is SettingKey {
  return VALID_SETTING_KEYS.includes(key as SettingKey);
}

/**
 * Parses a value string to the appropriate type for the given setting key.
 *
 * @param key - The setting key.
 * @param value - The value string to parse.
 * @returns The parsed value.
 * @throws Error if the value cannot be parsed for the given key.
 */
export function parseStringList(value: string): string[] {
  if (!value.trimStart().startsWith('[')) return value.split(',').map(s => s.trim()).filter(Boolean);
  const items: unknown = JSON.parse(value);
  if (!Array.isArray(items) || items.some((v: unknown) => typeof v !== 'string' || !v.trim())) {
    throw new Error('Expected a JSON array of nonempty strings or a comma-separated list');
  }
  return (items as string[]).map(s => s.trim());
}

export function parseSettingValue(key: SettingKey, value: string): number | string | string[] | boolean | null {
  if (isTokenOutlierSettingName(key)) {
    const parsed = parseTokenOutlierSetting(key, value.trim());
    if (parsed === null) throw new Error(`Invalid value for ${key}: ${describeTokenOutlierSettingRange(key).replace(`${key} `, "")}`);
    return parsed;
  }
  switch (key) {
    case "agent_stall_timeout_ms":
    case "agent_tool_stall_timeout_ms":
    case "agent_degenerate_output_limit": {
      // "default" (or "null") clears the override so the environment default applies.
      if (/^(default|null)$/i.test(value.trim())) return null;
      if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid value for ${key}: must be a non-negative integer (0 disables), or "default"`);
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error(`Invalid value for ${key}: must be a non-negative integer up to ${Number.MAX_SAFE_INTEGER}`);
      }
      return parsed;
    }
    case "agent_network_mode": {
      if (/^(default|null)$/i.test(value.trim())) return null;
      const mode = value.trim().toLowerCase();
      if (mode !== "open" && mode !== "restricted") {
        throw new Error(`Invalid value for ${key}: must be "open", "restricted" or "default"`);
      }
      return mode;
    }
    case "agent_network_mode_enforced":
    case "agent_network_ignore_repository_allow": {
      if (/^(default|null)$/i.test(value.trim())) return null;
      const lower = value.trim().toLowerCase();
      if (lower !== "true" && lower !== "false") {
        throw new Error(`Invalid value for ${key}: must be "true", "false" or "default"`);
      }
      return lower === "true";
    }
    case "agent_network_allow":
      // Comma-separated hostnames; "default" restores the environment list.
      if (/^(default|null)$/i.test(value.trim())) return null;
      return value.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
    case "worker_concurrency": {
      if (!/^-?\d+$/.test(value)) {
        throw new Error(`Invalid value for ${key}: must be an integer`);
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error(`Invalid value for ${key}: must be an integer up to ${Number.MAX_SAFE_INTEGER}`);
      }
      if (key === "worker_concurrency" && parsed < 1) {
        throw new Error(`Invalid value for ${key}: must be at least 1`);
      }
      return parsed;
    }
    case "ultrafix_rating_goal": {
      if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid value for ${key}: must be a positive integer between 1 and 10`);
      }
      const parsed = Number(value);
      if (parsed < 1 || parsed > 10) {
        throw new Error(`Invalid value for ${key}: must be a number between 1 and 10`);
      }
      return parsed;
    }
    case "goal_question_max_wait_ms": {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 60000) {
        throw new Error(`Invalid value for ${key}: must be an integer of at least 60000 (one minute)`);
      }
      return Number(value);
    }
    case "agent_run_usage_pause_percent":
    case "automation_unproductive_run_threshold":
    case "plan_unattended_max_issues":
    case "auto_resolve_merge_conflicts_max_attempts": {
      // Same rule as the config routes (validateStrictInt): an integer within the range.
      const [min, max] = INTEGER_SETTING_RANGES[key];
      const trimmed = value.trim();
      const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw new Error(`Invalid value for ${key}: must be an integer from ${min} to ${max}`);
      }
      return parsed;
    }
    case "ultrafix_escalation_patience":
    case "ultrafix_ci_wait_timeout_ms":
    case "ultrafix_max_cycles": {
      if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid value for ${key}: must be a positive integer`);
      }
      const parsed = Number(value);
      if (parsed < 1 || !Number.isSafeInteger(parsed)) {
        throw new Error(`Invalid value for ${key}: must be a positive integer up to ${Number.MAX_SAFE_INTEGER}`);
      }
      return parsed;
    }
    case "ultrafix_escalation_max_reasoning_levels":
    case "max_provider_replacements": {
      const parsed = parseMaxProviderReplacements(value);
      if (parsed === null) {
        throw new Error(`Invalid value for ${key}: must be an integer from 0 to ${MAX_PROVIDER_REPLACEMENTS_LIMIT}`);
      }
      return parsed;
    }
    case "ultrafix_stall_limit":
    case "ultrafix_pause_seconds": {
      if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid value for ${key}: must be a non-negative integer`);
      }
      const parsed = Number(value);
      if (parsed < 0 || !Number.isSafeInteger(parsed)) {
        throw new Error(`Invalid value for ${key}: must be a non-negative integer up to ${Number.MAX_SAFE_INTEGER}`);
      }
      return parsed;
    }
    case "default_max_cost_usd":
    case "default_max_plan_cost_usd": {
      const trimmed = value.trim().replace(/^\$/, "");
      const parsed = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed > 100000) {
        throw new Error(`Invalid value for ${key}: must be a USD amount from 0 (${key === "default_max_cost_usd" ? "no cap" : "no ceiling"}) to 100000`);
      }
      return parsed;
    }
    case "pr_review_max_context_tokens": {
      const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!isValidLegacyReviewMaxContextTokens(parsed)) {
        throw new Error(`Invalid value for ${key}: must be 0 (no legacy cap) or an integer between ${REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MIN} and ${REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MAX}`);
      }
      return parsed;
    }
    case "pr_review_context_budget_percent": {
      const parsed = /^\d+%?$/.test(value) ? Number(value.replace(/%$/, "")) : Number.NaN;
      if (!isValidReviewContextBudgetPercent(parsed)) {
        throw new Error(`Invalid value for ${key}: must be one of ${REVIEW_CONTEXT_BUDGET_PERCENT_OPTIONS.join(", ")}`);
      }
      return parsed;
    }
    case "epic_review_sub_pr_coverage": {
      const mode = value.trim().toLowerCase();
      if (mode !== "on" && mode !== "off") throw new Error("epic_review_sub_pr_coverage must be on or off");
      return mode;
    }
    case "pr_review_repository_access": {
      const normalized = value.trim().toLowerCase();
      if (!isValidReviewRepositoryAccess(normalized)) {
        throw new Error(`Invalid value for ${key}: must be one of ${REVIEW_REPOSITORY_ACCESS_MODES.join(", ")}`);
      }
      return normalized;
    }
    case "planner_peer_review_max_cycles":
      if (!/^[1-3]$/.test(value.trim())) throw new Error("Maximum plan review cycles must be 1–3");
      return Number(value);
    case "planner_peer_review_panel_size":
    case "ultrafix_review_panel_size": {
      const parsed = parseUltrafixReviewPanelSize(value);
      if (parsed === null) {
        throw new Error(`Invalid value for ${key}: must be an integer from ${ULTRAFIX_REVIEW_PANEL_SIZE_MIN} to ${ULTRAFIX_REVIEW_PANEL_SIZE_MAX}`);
      }
      return parsed;
    }
    case "planner_peer_review_models":
    case "ultrafix_review_models":
    case "ultrafix_escalation_models":
      return parseStringList(value);
    case "pr_review_use_panel":
    case "planner_peer_review_enabled":
    case "ultrafix_review_exclude_author":
    case "ultrafix_escalation_enabled":
    case "usage_tips_enabled":
    case "dashboard_summary_enabled":
    case "ultrafix_independent":
    case "followup_requires_assignment":
    case "review_status_check_enabled":
    case "plan_dependency_links_readback":
    case "epic_tracking_issue_enabled":
    case "auto_resolve_merge_conflicts":
    case "pr_review_context_enabled": {
      const lower = value.toLowerCase();
      if (lower !== "true" && lower !== "false") {
        throw new Error(`Invalid value for ${key}: must be "true" or "false"`);
      }
      return lower === "true";
    }
    case "clean_branch_update_mode": {
      const mode = value.trim().toLowerCase();
      if (!CLEAN_BRANCH_UPDATE_MODES.some(option => option === mode)) {
        throw new Error(`Invalid value for ${key}: must be one of: ${CLEAN_BRANCH_UPDATE_MODES.join(", ")}`);
      }
      return mode;
    }
    case "ultrafix_validation": {
      const mode = value.trim().toLowerCase();
      if (!isUltrafixValidationMode(mode)) {
        throw new Error(`Invalid value for ${key}: must be one of: ${ULTRAFIX_VALIDATION_MODES.join(", ")}`);
      }
      return mode;
    }
    case "model_reasoning_level": {
      const normalized = normalizeModelReasoningLevel(value);
      if (normalized === null) {
        if (value.trim() === "") {
          throw new Error(`Invalid value for ${key}: must not be whitespace-only; use an empty string to clear`);
        }
        throw new Error(`Invalid value for ${key}: must be one of: ${REASONING_LEVELS.join(", ")}, or an empty string`);
      }
      return normalized;
    }
    case "github_user_whitelist":
      // Parse comma-separated list
      return parseStringList(value);
    case "analysis_model_fast":
    case "default_agent_alias":
    case "planner_context_model":
    case "planner_generation_model":
      return value;
    case "pr_review_model":
    case "pr_review_context_model": {
      const trimmed = value.trim();
      if (trimmed === '' && value.length > 0) {
        throw new Error(`Invalid value for ${key}: must not be whitespace-only; use an empty string to clear`);
      }
      return trimmed;
    }
    case "pr_review_prompt": {
      if (value.length > MAX_PR_REVIEW_PROMPT_LENGTH) {
        throw new Error(`Invalid value for ${key}: must be at most ${MAX_PR_REVIEW_PROMPT_LENGTH} characters`);
      }
      return value;
    }
    default:
      return value;
  }
}

/**
 * Fetches the current system settings.
 *
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the current system settings.
 *
 * @example
 * ```typescript
 * const settings = await getSettings();
 * console.log(`Worker concurrency: ${settings.worker_concurrency}`);
 * ```
 */
export async function getSettings(client?: ApiClient): Promise<GetSettingsResponse> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.get<GetSettingsResponse>("/api/config/settings");

  return response.data;
}

/**
 * Updates one or more system settings.
 *
 * @param settings - Object containing settings to update.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the update response.
 *
 * @example
 * ```typescript
 * // Update a single setting
 * await updateSettings({ worker_concurrency: 10 });
 *
 * // Update multiple settings
 * await updateSettings({
 *   worker_concurrency: 10,
 *   auto_resolve_merge_conflicts: true
 * });
 * ```
 */
export async function updateSettings(
  settings: UpdateSettingsOptions,
  client?: ApiClient
): Promise<UpdateSettingsResponse> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.post<UpdateSettingsResponse>("/api/config/settings", {
    body: { settings },
  });

  return response.data;
}

/**
 * Updates a single system setting by key.
 *
 * @param key - The setting key to update.
 * @param value - The new value for the setting.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the update response.
 *
 * @example
 * ```typescript
 * // Update worker concurrency
 * await updateSetting("worker_concurrency", 10);
 *
 * // Update merge-conflict resolution
 * await updateSetting("auto_resolve_merge_conflicts", true);
 * ```
 */
export async function updateSetting(
  key: SettingKey,
  value: number | string | string[] | boolean | null,
  client?: ApiClient
): Promise<UpdateSettingsResponse> {
  const settings: UpdateSettingsOptions = { [key]: value };
  return updateSettings(settings, client);
}

export async function getConfigValue<
  E extends NamedConfigEndpoint,
  T = NamedConfigValueByEndpoint[E],
>(
  endpoint: E,
  client?: ApiClient
): Promise<T> {
  const apiClient = client ?? (await createApiClient());
  const response = await apiClient.get<T>(endpoint);
  return response.data;
}

export async function updateConfigValue<
  E extends NamedConfigEndpoint,
  T = { success?: boolean },
>(
  endpoint: E,
  body: Partial<NamedConfigValueByEndpoint[E]>,
  client?: ApiClient
): Promise<T> {
  const apiClient = client ?? (await createApiClient());
  const response = await apiClient.post<T>(endpoint, { body });
  return response.data;
}

export async function triggerSummarizationReindexAll(
  ignoreCooldown: boolean = false,
  client?: ApiClient
): Promise<ReindexAllResponse> {
  const apiClient = client ?? (await createApiClient());
  const response = await apiClient.post<ReindexAllResponse>(
    "/api/config/summarization/reindex-all",
    { body: { ignoreCooldown } }
  );
  return response.data;
}

/**
 * Settings API namespace providing all system settings operations.
 *
 * @example
 * ```typescript
 * import { settingsApi } from "@propr/cli/api";
 *
 * // Get current settings
 * const settings = await settingsApi.getSettings();
 *
 * // Update settings
 * await settingsApi.updateSettings({ worker_concurrency: 10 });
 *
 * // Update a single setting
 * await settingsApi.updateSetting("auto_resolve_merge_conflicts", true);
 * ```
 */
export const settingsApi = {
  getSettings,
  updateSettings,
  updateSetting,
  getConfigValue,
  updateConfigValue,
  triggerSummarizationReindexAll,
  isValidSettingKey,
  parseSettingValue,
  VALID_SETTING_KEYS,
} as const;
