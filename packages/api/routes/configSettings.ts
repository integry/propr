import { AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MAX, AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MIN, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN, MAX_RUN_COST_CAP_USD, MIN_GOAL_QUESTION_MAX_WAIT_MS, TOKEN_OUTLIER_SETTING_NAMES, ULTRAFIX_REVIEW_PANEL_SIZE_MAX, ULTRAFIX_REVIEW_PANEL_SIZE_MIN, describeTokenOutlierSettingRange, parseTokenOutlierSetting, isUltrafixValidationMode, ultrafixReviewPanelSizeError, ultrafixValidationModeError, DEFAULT_ULTRAFIX_VALIDATION_MODE, type TokenOutlierSettingName, type UltrafixValidationMode } from '@propr/shared';
import { AGENT_RUN_USAGE_PAUSE_PERCENT_MAX, AGENT_RUN_USAGE_PAUSE_PERCENT_MIN, MAX_PLAN_UNATTENDED_MAX_ISSUES, validateAgentNetworkSetting, validateModelReasoningLevel, validatePrReviewModelValue } from '@propr/core';

interface SettingFields extends Partial<Record<TokenOutlierSettingName, unknown>> {
  usage_tips_enabled?: unknown;
  auto_followup_score_threshold?: unknown;
  clean_branch_update_mode?: unknown;
  auto_resolve_merge_conflicts?: unknown;
  auto_resolve_merge_conflicts_max_attempts?: unknown;
  dashboard_summary_enabled?: unknown;
  ultrafix_independent?: unknown;
  followup_requires_assignment?: unknown;
  review_status_check_enabled?: unknown;
  plan_dependency_links_readback?: unknown;
  epic_tracking_issue_enabled?: unknown;
  model_reasoning_level?: unknown;
  pr_review_model?: unknown;
  pr_review_use_panel?: unknown;
  ultrafix_escalation_enabled?: unknown;
  ultrafix_escalation_models?: unknown;
  ultrafix_escalation_patience?: unknown;
  ultrafix_escalation_max_reasoning_levels?: unknown;
  ultrafix_review_panel_size?: unknown;
  ultrafix_review_models?: unknown;
  ultrafix_review_exclude_author?: unknown;
  ultrafix_rating_goal?: unknown;
  ultrafix_max_cycles?: unknown;
  ultrafix_pause_seconds?: unknown;
  ultrafix_stall_limit?: unknown;
  ultrafix_validation?: unknown;
  default_max_cost_usd?: unknown;
  default_max_plan_cost_usd?: unknown;
  plan_unattended_max_issues?: unknown;
  agent_run_usage_pause_percent?: unknown;
  automation_unproductive_run_threshold?: unknown;
  ultrafix_ci_wait_timeout_ms?: unknown;
  goal_question_max_wait_ms?: unknown;
  agent_stall_timeout_ms?: unknown;
  agent_tool_stall_timeout_ms?: unknown;
  agent_degenerate_output_limit?: unknown;
  agent_network_mode?: unknown;
  agent_network_mode_enforced?: unknown;
  agent_network_allow?: unknown;
  agent_network_ignore_repository_allow?: unknown;
}

export type SettingSaveName =
  | 'usage_tips_enabled'
  | 'auto_followup_score_threshold'
  | 'clean_branch_update_mode'
  | 'auto_resolve_merge_conflicts'
  | 'auto_resolve_merge_conflicts_max_attempts'
  | 'dashboard_summary_enabled'
  | 'ultrafix_independent'
  | 'followup_requires_assignment'
  | 'review_status_check_enabled'
  | 'plan_dependency_links_readback'
  | 'epic_tracking_issue_enabled'
  | 'model_reasoning_level'
  | 'pr_review_model'
  | 'pr_review_use_panel'
  | 'ultrafix_escalation_enabled'
  | 'ultrafix_escalation_models'
  | 'ultrafix_escalation_patience'
  | 'ultrafix_escalation_max_reasoning_levels'
  | 'ultrafix_review_panel_size'
  | 'ultrafix_review_models'
  | 'ultrafix_review_exclude_author'
  | 'ultrafix_rating_goal'
  | 'ultrafix_max_cycles'
  | 'ultrafix_pause_seconds'
  | 'ultrafix_stall_limit'
  | 'ultrafix_validation'
  | 'default_max_cost_usd'
  | 'default_max_plan_cost_usd'
  | 'plan_unattended_max_issues'
  | 'agent_run_usage_pause_percent'
  | 'automation_unproductive_run_threshold'
  | 'ultrafix_ci_wait_timeout_ms'
  | 'goal_question_max_wait_ms'
  | AgentWatchdogSettingName
  | AgentNetworkSettingName
  | TokenOutlierSettingName;

export const AGENT_WATCHDOG_SETTING_NAMES = ['agent_stall_timeout_ms', 'agent_tool_stall_timeout_ms', 'agent_degenerate_output_limit'] as const;
export type AgentWatchdogSettingName = typeof AGENT_WATCHDOG_SETTING_NAMES[number];
export const AGENT_NETWORK_SETTING_NAMES = ['agent_network_mode', 'agent_network_mode_enforced', 'agent_network_allow', 'agent_network_ignore_repository_allow'] as const;
export type AgentNetworkSettingName = typeof AGENT_NETWORK_SETTING_NAMES[number];

export interface LabeledSaveDescriptor {
  name: SettingSaveName;
}

function validateStrictInt(raw: unknown, min: number, max: number): number | null {
  const str = String(raw);
  if (!/^-?\d+$/.test(str)) return null;
  const value = Number(str);
  if (!Number.isSafeInteger(value)) return null;
  return value < min || value > max ? null : value;
}

/** A USD amount from 0 (no cap) up to the cap ceiling; an empty value or null clears the cap. */
export function validateCostCapUsd(raw: unknown): number | null {
  if (raw === null || raw === '') return 0;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isFinite(value) && value >= 0 && value <= MAX_RUN_COST_CAP_USD ? value : null;
}

async function validatePrReviewModel(raw: unknown): Promise<{ error?: string; value?: string }> {
  if (typeof raw !== 'string') return { error: 'pr_review_model must be a string' };
  const val = raw.trim();
  if (val === '' && raw.length > 0) {
    return { error: 'pr_review_model must not be whitespace-only; use an empty string to clear' };
  }
  const result = await validatePrReviewModelValue(val);
  if (!result.valid) return { error: result.error };
  return { value: val };
}

interface SettingSavesResult {
  error?: string;
  saves: LabeledSaveDescriptor[];
  normalized: Record<string, unknown>;
}

function extractUsageTipSettingSaves(fields: SettingFields): SettingSavesResult {
  const saves: LabeledSaveDescriptor[] = [];
  const normalized: Record<string, unknown> = {};

  if (fields.usage_tips_enabled !== undefined) {
    if (typeof fields.usage_tips_enabled !== 'boolean') return { error: 'usage_tips_enabled must be a boolean', saves: [], normalized };
    normalized.usage_tips_enabled = fields.usage_tips_enabled;
    saves.push({ name: 'usage_tips_enabled' });
  }

  return { saves, normalized };
}

function isCleanBranchUpdateMode(value: unknown) {
  return value === 'off' || value === 'failing_or_active' || value === 'all_open';
}

export async function extractSettingSaves(fields: SettingFields): Promise<SettingSavesResult> {
  const result = extractUsageTipSettingSaves(fields);
  if (result.error) return result;
  const { saves, normalized } = result;

  if (fields.clean_branch_update_mode !== undefined) {
    const mode = fields.clean_branch_update_mode;
    if (!isCleanBranchUpdateMode(mode)) {
      return { error: 'Invalid clean_branch_update_mode', saves: [], normalized };
    }
    normalized.clean_branch_update_mode = mode;
    saves.push({ name: 'clean_branch_update_mode' });
  }
  if (fields.auto_followup_score_threshold !== undefined) {
    const v = validateStrictInt(fields.auto_followup_score_threshold, 0, 9);
    if (v === null) return { error: 'auto_followup_score_threshold must be an integer between 0 and 9', saves: [], normalized };
    normalized.auto_followup_score_threshold = v;
    saves.push({ name: 'auto_followup_score_threshold' });
  }

  for (const name of ['auto_resolve_merge_conflicts', 'dashboard_summary_enabled', 'ultrafix_independent', 'followup_requires_assignment', 'review_status_check_enabled',
    'plan_dependency_links_readback', 'epic_tracking_issue_enabled'] as const) {
    const value = fields[name];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return { error: `${name} must be a boolean`, saves: [], normalized };
    normalized[name] = value;
    saves.push({ name });
  }

  if (fields.model_reasoning_level !== undefined) {
    const result = validateModelReasoningLevel(fields.model_reasoning_level);
    if (!result.valid) return { error: result.error, saves: [], normalized };
    normalized.model_reasoning_level = result.value;
    saves.push({ name: 'model_reasoning_level' });
  }

  if (fields.pr_review_model !== undefined) {
    const result = await validatePrReviewModel(fields.pr_review_model);
    if (result.error) return { error: result.error, saves: [], normalized };
    normalized.pr_review_model = result.value!;
    saves.push({ name: 'pr_review_model' });
  }

  if (fields.ultrafix_rating_goal !== undefined) {
    const v = validateStrictInt(fields.ultrafix_rating_goal, 1, 10);
    if (v === null) return { error: 'ultrafix_rating_goal must be an integer between 1 and 10', saves: [], normalized };
    normalized.ultrafix_rating_goal = v;
    saves.push({ name: 'ultrafix_rating_goal' });
  }

  if (fields.ultrafix_max_cycles !== undefined) {
    const v = validateStrictInt(fields.ultrafix_max_cycles, 1, Infinity);
    if (v === null) return { error: 'ultrafix_max_cycles must be a positive integer', saves: [], normalized };
    normalized.ultrafix_max_cycles = v;
    saves.push({ name: 'ultrafix_max_cycles' });
  }

  if (fields.ultrafix_pause_seconds !== undefined) {
    const v = validateStrictInt(fields.ultrafix_pause_seconds, 0, Infinity);
    if (v === null) return { error: 'ultrafix_pause_seconds must be a non-negative integer', saves: [], normalized };
    normalized.ultrafix_pause_seconds = v;
    saves.push({ name: 'ultrafix_pause_seconds' });
  }

  const limitResult = extractRunLimitSettingSaves(fields, result);
  if (limitResult.error) return limitResult;
  return extractTrailingSettingSaves(fields, result);
}

function extractRunLimitSettingSaves(fields: SettingFields, result: SettingSavesResult): SettingSavesResult {
  const { saves, normalized } = result;
  if (fields.default_max_cost_usd !== undefined) {
    const v = validateCostCapUsd(fields.default_max_cost_usd);
    if (v === null) return { error: `default_max_cost_usd must be a number from 0 (no cap) to ${MAX_RUN_COST_CAP_USD}`, saves: [], normalized };
    normalized.default_max_cost_usd = v;
    saves.push({ name: 'default_max_cost_usd' });
  }
  if (fields.default_max_plan_cost_usd !== undefined) {
    const v = validateCostCapUsd(fields.default_max_plan_cost_usd);
    if (v === null) return { error: `default_max_plan_cost_usd must be a number from 0 (no ceiling) to ${MAX_RUN_COST_CAP_USD}`, saves: [], normalized };
    normalized.default_max_plan_cost_usd = v;
    saves.push({ name: 'default_max_plan_cost_usd' });
  }
  if (fields.plan_unattended_max_issues !== undefined) {
    const v = validateStrictInt(fields.plan_unattended_max_issues, 0, MAX_PLAN_UNATTENDED_MAX_ISSUES);
    if (v === null) return { error: `plan_unattended_max_issues must be an integer from 0 (no limit) to ${MAX_PLAN_UNATTENDED_MAX_ISSUES}`, saves: [], normalized };
    normalized.plan_unattended_max_issues = v;
    saves.push({ name: 'plan_unattended_max_issues' });
  }
  if (fields.agent_run_usage_pause_percent !== undefined) {
    const v = validateStrictInt(fields.agent_run_usage_pause_percent, AGENT_RUN_USAGE_PAUSE_PERCENT_MIN, AGENT_RUN_USAGE_PAUSE_PERCENT_MAX);
    if (v === null) return { error: `agent_run_usage_pause_percent must be an integer from ${AGENT_RUN_USAGE_PAUSE_PERCENT_MIN} to ${AGENT_RUN_USAGE_PAUSE_PERCENT_MAX}`, saves: [], normalized };
    normalized.agent_run_usage_pause_percent = v;
    saves.push({ name: 'agent_run_usage_pause_percent' });
  }
  if (fields.automation_unproductive_run_threshold !== undefined) {
    const v = validateStrictInt(fields.automation_unproductive_run_threshold, AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MIN, AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MAX);
    if (v === null) return { error: `automation_unproductive_run_threshold must be an integer from ${AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MIN} to ${AUTOMATION_UNPRODUCTIVE_RUN_THRESHOLD_MAX}`, saves: [], normalized };
    normalized.automation_unproductive_run_threshold = v;
    saves.push({ name: 'automation_unproductive_run_threshold' });
  }
  if (fields.auto_resolve_merge_conflicts_max_attempts !== undefined) {
    const v = validateStrictInt(fields.auto_resolve_merge_conflicts_max_attempts, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN, AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX);
    if (v === null) return { error: `auto_resolve_merge_conflicts_max_attempts must be an integer from ${AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN} to ${AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX}`, saves: [], normalized };
    normalized.auto_resolve_merge_conflicts_max_attempts = v;
    saves.push({ name: 'auto_resolve_merge_conflicts_max_attempts' });
  }
  if (fields.ultrafix_ci_wait_timeout_ms !== undefined) {
    const v = validateStrictInt(fields.ultrafix_ci_wait_timeout_ms, 1, Infinity);
    if (v === null) return { error: 'ultrafix_ci_wait_timeout_ms must be a positive integer', saves: [], normalized };
    normalized.ultrafix_ci_wait_timeout_ms = v;
    saves.push({ name: 'ultrafix_ci_wait_timeout_ms' });
  }
  if (fields.goal_question_max_wait_ms !== undefined) {
    const v = validateStrictInt(fields.goal_question_max_wait_ms, MIN_GOAL_QUESTION_MAX_WAIT_MS, Infinity);
    if (v === null) return { error: `goal_question_max_wait_ms must be an integer of at least ${MIN_GOAL_QUESTION_MAX_WAIT_MS}`, saves: [], normalized };
    normalized.goal_question_max_wait_ms = v;
    saves.push({ name: 'goal_question_max_wait_ms' });
  }
  return result;
}

async function extractTrailingSettingSaves(fields: SettingFields, result: SettingSavesResult): Promise<SettingSavesResult> {
  const watchdog = extractAgentWatchdogSettingSaves(fields, result);
  if (watchdog.error) return watchdog;
  const network = extractAgentNetworkSettingSaves(fields, result);
  if (network.error) return network;
  const tokenOutlier = extractTokenOutlierSettingSaves(fields, result);
  if (tokenOutlier.error) return tokenOutlier;
  return extractEscalationSettingSaves(fields, result);
}

/** Agent network policy: null uses the environment default (AGENT_NETWORK_MODE and friends). */
function extractAgentNetworkSettingSaves(fields: SettingFields, result: SettingSavesResult): SettingSavesResult {
  const { saves, normalized } = result;
  for (const name of AGENT_NETWORK_SETTING_NAMES) {
    const raw = fields[name];
    if (raw === undefined) continue;
    const error = validateAgentNetworkSetting(name, raw);
    if (error) return { error: `${error}, or null to use the environment default`, saves: [], normalized };
    normalized[name] = raw === null ? null
      : name === 'agent_network_mode' ? String(raw).trim().toLowerCase()
      : name === 'agent_network_allow' ? [...new Set((raw as string[]).map(entry => entry.trim().toLowerCase()))]
      : raw;
    saves.push({ name });
  }
  return result;
}

/** Token-outlier alert thresholds and the optional automation pause, each within its documented range. */
function extractTokenOutlierSettingSaves(fields: SettingFields, result: SettingSavesResult): SettingSavesResult {
  const { saves, normalized } = result;
  for (const name of TOKEN_OUTLIER_SETTING_NAMES) {
    const raw = fields[name];
    if (raw === undefined) continue;
    const value = parseTokenOutlierSetting(name, raw);
    if (value === null) return { error: describeTokenOutlierSettingRange(name), saves: [], normalized };
    normalized[name] = value;
    saves.push({ name });
  }
  return result;
}

/** Watchdog overrides: a non-negative integer (0 disables the rule) or null to use the environment default. */
function extractAgentWatchdogSettingSaves(fields: SettingFields, result: SettingSavesResult): SettingSavesResult {
  const { saves, normalized } = result;
  for (const name of AGENT_WATCHDOG_SETTING_NAMES) {
    const raw = fields[name];
    if (raw === undefined) continue;
    const value = raw === null ? null : validateStrictInt(raw, 0, Infinity);
    if (value === null && raw !== null) return { error: `${name} must be a non-negative integer, or null to use the environment default`, saves: [], normalized };
    normalized[name] = value;
    saves.push({ name });
  }
  return result;
}

async function extractEscalationSettingSaves(fields: SettingFields, result: SettingSavesResult): Promise<SettingSavesResult> {
  const { saves, normalized } = result;
  if (fields.ultrafix_escalation_enabled !== undefined) {
    if (typeof fields.ultrafix_escalation_enabled !== 'boolean') return { error: 'ultrafix_escalation_enabled must be a boolean', saves: [], normalized };
    normalized.ultrafix_escalation_enabled = fields.ultrafix_escalation_enabled;
    saves.push({ name: 'ultrafix_escalation_enabled' });
  }
  for (const [name, min] of [['ultrafix_escalation_patience', 1], ['ultrafix_escalation_max_reasoning_levels', 0], ['ultrafix_stall_limit', 0]] as const) {
    if (fields[name] === undefined) continue;
    const value = validateStrictInt(fields[name], min, Infinity);
    if (value === null) return { error: `${name} must be a safe integer >= ${min}`, saves: [], normalized };
    normalized[name] = value;
    saves.push({ name });
  }
  if (fields.ultrafix_validation !== undefined) {
    if (!isUltrafixValidationMode(fields.ultrafix_validation)) return { error: ultrafixValidationModeError('ultrafix_validation', fields.ultrafix_validation), saves: [], normalized };
    normalized.ultrafix_validation = fields.ultrafix_validation;
    saves.push({ name: 'ultrafix_validation' });
  }
  if (fields.ultrafix_escalation_models !== undefined) {
    const models = fields.ultrafix_escalation_models;
    if (!Array.isArray(models) || models.some(m => typeof m !== 'string' || !m.trim())) return { error: 'ultrafix_escalation_models must be an ordered array of nonempty model names', saves: [], normalized };
    for (const model of models) {
      const result = await validatePrReviewModel(model);
      if (result.error) return { error: result.error.replaceAll('pr_review_model', 'ultrafix_escalation_models'), saves: [], normalized };
    }
    normalized.ultrafix_escalation_models = [...new Set(models.map(m => m.trim()))];
    saves.push({ name: 'ultrafix_escalation_models' });
  }
  return extractReviewPanelSettingSaves(fields, { saves, normalized });
}

async function extractReviewPanelSettingSaves(fields: SettingFields, result: SettingSavesResult): Promise<SettingSavesResult> {
  const { saves, normalized } = result;
  if (fields.pr_review_use_panel !== undefined) {
    if (typeof fields.pr_review_use_panel !== 'boolean') return { error: 'pr_review_use_panel must be a boolean', saves: [], normalized };
    normalized.pr_review_use_panel = fields.pr_review_use_panel;
    saves.push({ name: 'pr_review_use_panel' });
  }
  if (fields.ultrafix_review_panel_size !== undefined) {
    const size = validateStrictInt(fields.ultrafix_review_panel_size, ULTRAFIX_REVIEW_PANEL_SIZE_MIN, ULTRAFIX_REVIEW_PANEL_SIZE_MAX);
    if (size === null) return { error: ultrafixReviewPanelSizeError('ultrafix_review_panel_size', fields.ultrafix_review_panel_size), saves: [], normalized };
    normalized.ultrafix_review_panel_size = size;
    saves.push({ name: 'ultrafix_review_panel_size' });
  }
  if (fields.ultrafix_review_exclude_author !== undefined) {
    if (typeof fields.ultrafix_review_exclude_author !== 'boolean') return { error: 'ultrafix_review_exclude_author must be a boolean', saves: [], normalized };
    normalized.ultrafix_review_exclude_author = fields.ultrafix_review_exclude_author;
    saves.push({ name: 'ultrafix_review_exclude_author' });
  }
  if (fields.ultrafix_review_models !== undefined) {
    const models = fields.ultrafix_review_models;
    if (!Array.isArray(models) || models.some(m => typeof m !== 'string' || !m.trim())) return { error: 'ultrafix_review_models must be an ordered array of nonempty model names', saves: [], normalized };
    for (const model of models) {
      const validated = await validatePrReviewModel(model);
      if (validated.error) return { error: validated.error.replaceAll('pr_review_model', 'ultrafix_review_models'), saves: [], normalized };
    }
    normalized.ultrafix_review_models = [...new Set(models.map(m => m.trim()))];
    saves.push({ name: 'ultrafix_review_models' });
  }
  return { saves, normalized };
}

interface IntegerSettingConfig {
  name: string;
  value: unknown;
  defaultValue: number;
  minimum: number;
  maximum?: number;
}
interface InvalidIntegerSetting {
  name: string;
  value: unknown;
}

function parseStoredIntegerSetting(value: unknown, minimum: number, maximum: number = Number.MAX_SAFE_INTEGER): number | null {
  if (value === undefined || value === null) return null;
  const candidate = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= minimum && candidate <= maximum ? candidate : null;
}
export function getIntegerSettingOrDefault({ name, value, defaultValue, minimum, maximum = Number.MAX_SAFE_INTEGER }: IntegerSettingConfig): { value: number; invalid?: InvalidIntegerSetting } {
  const parsed = parseStoredIntegerSetting(value, minimum, maximum);
  if (parsed !== null) return { value: parsed };
  if (value === undefined || value === null) return { value: defaultValue };
  return { value: defaultValue, invalid: { name, value } };
}

/** The stored `ultrafix_validation`, or the default for a malformed value. */
export function storedUltrafixValidation(value: unknown): UltrafixValidationMode {
  return isUltrafixValidationMode(value) ? value : DEFAULT_ULTRAFIX_VALIDATION_MODE;
}
