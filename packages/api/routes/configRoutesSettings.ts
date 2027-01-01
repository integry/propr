import { validateModelSetting, type ReadStoredModelSetting } from './configModelSetting.js';
import { db } from '@propr/core';
import * as configManager from '@propr/core';
import { extractSettingSaves, ConfigRouteError, buildMergedSettings, stripSpecializedSettings, loadPersistedSettingsRecord, type ConfigLockContext, type SettingSaveName } from './configHelpers.js';
import { AGENT_NETWORK_SETTING_NAMES, AGENT_WATCHDOG_SETTING_NAMES } from './configSettings.js';
import type { Knex } from 'knex';
import {
  REVIEW_CONTEXT_BUDGET_PERCENT_OPTIONS,
  REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MAX,
  REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MIN,
  isValidLegacyReviewMaxContextTokens,
  isValidReviewContextBudgetPercent,
  isValidReviewRepositoryAccess,
  MAX_PROVIDER_REPLACEMENTS_LIMIT,
  REVIEW_REPOSITORY_ACCESS_MODES,
  TOKEN_OUTLIER_SETTING_NAMES,
} from '@propr/shared';

import { validatePluginDestinationLimits } from './pluginDestinationSettings.js';
import { validateEpicCoverageSetting } from './epicReviewSettings.js';
export { reviewContextBudgetSettingsResponse } from './epicReviewSettings.js';

/** Unreadable or non-boolean stored values read as disabled. */
export async function followupRequiresAssignmentResponse(configStore: typeof configManager): Promise<boolean> {
  return configManager.parseBooleanSetting(await configStore.getConfig<unknown>(configManager.FOLLOWUP_REQUIRES_ASSIGNMENT_CONFIG_KEY, false)) ?? false;
}

/**
 * Watchdog thresholds: the stored override (null when the built-in default
 * applies), the built-in default and the value in force for the next run.
 */
export async function agentWatchdogSettingsResponse(configStore: typeof configManager): Promise<Record<string, unknown>> {
  const stored = Object.fromEntries(await Promise.all(AGENT_WATCHDOG_SETTING_NAMES.map(async name => [name, await configStore.getConfig<unknown>(name, null)] as const)));
  const effective = configManager.resolveAgentWatchdogSettings(stored);
  const defaults = Object.fromEntries(configManager.AGENT_WATCHDOG_SETTING_DEFINITIONS.map(definition => [definition.key, definition.defaultValue]));
  return {
    ...Object.fromEntries(AGENT_WATCHDOG_SETTING_NAMES.map(name => [name, stored[name] ?? null])),
    agent_watchdog_defaults: defaults,
    agent_watchdog_effective: {
      agent_stall_timeout_ms: effective.stallTimeoutMs,
      agent_tool_stall_timeout_ms: effective.toolStallTimeoutMs,
      agent_degenerate_output_limit: effective.degenerateOutputLimit,
    },
  };
}

/**
 * Agent network policy: the stored override (null when the built-in default
 * applies), the built-in default and the policy in force for the next run.
 */
export async function agentNetworkSettingsResponse(configStore: typeof configManager): Promise<Record<string, unknown>> {
  const stored = Object.fromEntries(await Promise.all(AGENT_NETWORK_SETTING_NAMES.map(async name => [name, await configStore.getConfig<unknown>(name, null)] as const)));
  const effective = configManager.resolveInstanceNetworkPolicy(stored);
  const defaults = configManager.resolveInstanceNetworkPolicyEnvDefault();
  return {
    ...Object.fromEntries(AGENT_NETWORK_SETTING_NAMES.map(name => [name, stored[name] ?? null])),
    agent_network_defaults: {
      agent_network_mode: defaults.mode, agent_network_mode_enforced: defaults.enforced, agent_network_allow: defaults.allow,
      agent_network_ignore_repository_allow: defaults.ignoreRepositoryAllow,
    },
    agent_network_effective: {
      agent_network_mode: effective.mode, agent_network_mode_enforced: effective.enforced, agent_network_allow: effective.allow,
      agent_network_ignore_repository_allow: effective.ignoreRepositoryAllow,
    },
  };
}

function pickSettings(settings: Record<string, unknown>, names: readonly string[]): { picked: Record<string, unknown>; rest: Record<string, unknown> } {
  const picked: Record<string, unknown> = {};
  const rest: Record<string, unknown> = { ...settings };
  for (const name of names) {
    if (!(name in rest)) continue;
    picked[name] = rest[name];
    delete rest[name];
  }
  return { picked, rest };
}

/** Token-outlier alert settings in force (stored value, or the default when unset or invalid). */
export async function tokenOutlierSettingsResponse(configStore: typeof configManager): Promise<Record<string, unknown>> {
  return { ...await configManager.loadTokenOutlierSettings({ readConfig: (key, fallback) => configStore.getConfig(key, fallback) }) };
}

interface SettingsStore {
  getConfig?: typeof configManager.getConfig;
  handleSettingsSaveSideEffects: typeof configManager.handleSettingsSaveSideEffects;
  loadSettings: typeof configManager.loadSettings;
  loadSettingsRecord?: () => Promise<Record<string, unknown>>;
  loadAgents?: typeof configManager.loadAgents;
}

interface SaveSettingsRequest {
  settings: Record<string, unknown>;
  publishConfigUpdate: (subtype: string) => Promise<void>;
  configStore?: SettingsStore;
  database?: Pick<Knex, 'transaction'>;
  lock?: ConfigLockContext;
}

type SaveResponse = { status: number; body: Record<string, unknown> };
type SpecializedSettingName = SettingSaveName;
interface PersistSettingsRequest {
  configStore: SettingsStore;
  otherSettings: Record<string, unknown>;
  normalizedSpecializedSettings: Partial<Record<SpecializedSettingName, unknown>>;
  specializedNames: SpecializedSettingName[];
  database: Pick<Knex, 'transaction'>;
  lock?: ConfigLockContext;
}

async function persistSettingsAtomically({
  configStore,
  otherSettings,
  normalizedSpecializedSettings,
  specializedNames,
  database,
  lock
}: PersistSettingsRequest): Promise<void> {
  let trx: Knex.Transaction | null = null;
  let committed = false;
  try {
    await lock?.assertLockHeld();
    const shouldRewriteGeneralSettings = Object.keys(otherSettings).length > 0 || specializedNames.length > 0;
    const generalSettingsPatch = Object.keys(otherSettings).length > 0 ? otherSettings : {};
    const mergedSettings = shouldRewriteGeneralSettings
      ? buildMergedSettings(
        stripSpecializedSettings(await loadPersistedSettingsRecord(configStore)),
        generalSettingsPatch
      )
      : null;
    trx = await database.transaction();
    const transaction = trx;

    if (mergedSettings !== null) {
      try {
        await configManager.saveConfig('settings', mergedSettings, transaction);
      } catch (saveError) {
        console.error('Settings save failed for general settings:', saveError);
        throw new ConfigRouteError(500, {
          error: 'Failed to save general settings. No settings were committed. Please retry or check system logs.'
        });
      }
    }

    for (const name of specializedNames) {
      try {
        await configManager.saveConfig(name, normalizedSpecializedSettings[name], transaction);
      } catch (saveError) {
        console.error(`Settings save failed for "${name}":`, saveError);
        throw new ConfigRouteError(500, {
          error: `Failed to save "${name}". No settings were committed. Please retry or check system logs.`
        });
      }
    }

    await lock?.assertLockHeld();
    await transaction.commit();
    committed = true;
    lock?.markCommitted();
  } catch (error) {
    if (trx && !committed) {
      try {
        await trx.rollback();
      } catch {
        // Ignore rollback errors after a failed transaction; the original error is more actionable.
      }
    }
    throw error;
  }
}

async function applyCommittedSettingsUpdate({
  configStore,
  publishConfigUpdate
}: {
  configStore: SettingsStore;
  publishConfigUpdate: (subtype: string) => Promise<void>;
}): Promise<void> {
  let sideEffectsError: unknown = null;

  try {
    await configStore.handleSettingsSaveSideEffects();
  } catch (error) {
    sideEffectsError = error;
    console.error('Settings save side effects failed after commit:', error);
  }

  try {
    await publishConfigUpdate('settings_update');
  } catch (error) {
    console.error('Settings update publish failed after commit:', error);
    throw new ConfigRouteError(500, {
      error: sideEffectsError
        ? 'Settings were saved, but post-commit side effects failed and the settings update notification could not be published. Persisted settings may require a follow-up check.'
        : 'Settings were saved, but publishing the settings update notification failed. Other processes may still be using stale configuration.',
      committed: true
    });
  }

  if (sideEffectsError) {
    throw new ConfigRouteError(500, {
      error: 'Settings were saved and distributed, but post-commit side effects failed on this API instance. Persisted settings may require a follow-up check.',
      committed: true
    });
  }
}

function isPlainSettingsObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizePlannerPeerReviewSettings(settings: Record<string, unknown>): Record<string, unknown> {
  for (const [name, maximum] of Object.entries({ planner_peer_review_panel_size: 5, planner_peer_review_max_cycles: 3 })) {
    const value = settings[name];
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum)) {
      throw new ConfigRouteError(400, { error: `${name} must be an integer from 1 to ${maximum}` });
    }
  }
  if ('planner_peer_review_enabled' in settings && typeof settings.planner_peer_review_enabled !== 'boolean') {
    throw new ConfigRouteError(400, { error: 'planner_peer_review_enabled must be a boolean' });
  }
  const models = settings.planner_peer_review_models;
  if (models !== undefined && (!Array.isArray(models) || models.length > 20 || models.some(model => typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/~-]*$/.test(model.trim()) || model.length > 256))) {
    throw new ConfigRouteError(400, { error: 'planner_peer_review_models must contain up to 20 nonempty model names' });
  }
  return Array.isArray(models)
    ? { ...settings, planner_peer_review_models: [...new Set(models.map(model => model.trim()))] }
    : settings;
}

async function normalizePrReviewContextSettings(settings: Record<string, unknown>, readStored: ReadStoredModelSetting): Promise<Record<string, unknown>> {
  if ('max_provider_replacements' in settings) {
    const value = settings.max_provider_replacements;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_PROVIDER_REPLACEMENTS_LIMIT) {
      throw new ConfigRouteError(400, { error: `max_provider_replacements must be an integer from 0 to ${MAX_PROVIDER_REPLACEMENTS_LIMIT}` });
    }
  }
  if ('pr_review_context_enabled' in settings && typeof settings.pr_review_context_enabled !== 'boolean') {
    throw new ConfigRouteError(400, { error: 'pr_review_context_enabled must be a boolean' });
  }

  let normalized = settings;
  if ('pr_review_context_model' in settings) {
    const checked = await validateModelSetting('pr_review_context_model', settings.pr_review_context_model, readStored);
    if ('error' in checked) throw new ConfigRouteError(400, { error: checked.error });
    normalized = { ...settings };
    if ('unchanged' in checked) delete normalized.pr_review_context_model;
    else normalized.pr_review_context_model = checked.value;
  }

  if ('pr_review_max_context_tokens' in settings && !isValidLegacyReviewMaxContextTokens(settings.pr_review_max_context_tokens)) {
    throw new ConfigRouteError(400, {
      error: `pr_review_max_context_tokens must be 0 (no legacy cap) or an integer between ${REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MIN} and ${REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MAX}`,
    });
  }
  if ('pr_review_context_budget_percent' in settings && !isValidReviewContextBudgetPercent(settings.pr_review_context_budget_percent)) {
    throw new ConfigRouteError(400, {
      error: `pr_review_context_budget_percent must be one of ${REVIEW_CONTEXT_BUDGET_PERCENT_OPTIONS.join(', ')}`,
    });
  }
  validatePluginDestinationLimits(settings);
  validateEpicCoverageSetting(settings);
  if ('pr_review_repository_access' in settings && !isValidReviewRepositoryAccess(settings.pr_review_repository_access)) {
    throw new ConfigRouteError(400, {
      error: `pr_review_repository_access must be one of ${REVIEW_REPOSITORY_ACCESS_MODES.join(', ')}`,
    });
  }
  return normalized;
}

async function saveNormalizedSettingsWithRollback({
  settings,
  publishConfigUpdate,
  configStore = configManager,
  database = db,
  lock
}: SaveSettingsRequest, readStored: ReadStoredModelSetting): Promise<SaveResponse> {
  const {
    auto_followup_score_threshold,
    clean_branch_update_mode,
    auto_resolve_merge_conflicts,
    auto_resolve_merge_conflicts_max_attempts,
    dashboard_summary_enabled,
    ultrafix_independent, followup_requires_assignment,
    review_status_check_enabled,
    plan_dependency_links_readback,
    epic_tracking_issue_enabled,
    usage_tips_enabled,
    model_reasoning_level,
    pr_review_model,
    pr_review_use_panel,
    ultrafix_escalation_enabled,
    ultrafix_escalation_models,
    ultrafix_escalation_patience,
    ultrafix_escalation_max_reasoning_levels,
    ultrafix_review_panel_size,
    ultrafix_review_models,
    ultrafix_review_exclude_author,
    ultrafix_rating_goal,
    ultrafix_max_cycles,
    ultrafix_pause_seconds,
    ultrafix_stall_limit,
    ultrafix_validation,
    default_max_cost_usd,
    default_max_plan_cost_usd,
    plan_unattended_max_issues,
    agent_run_usage_pause_percent,
    automation_unproductive_run_threshold,
    ultrafix_ci_wait_timeout_ms,
    goal_question_max_wait_ms,
    agent_stall_timeout_ms,
    agent_tool_stall_timeout_ms,
    agent_degenerate_output_limit,
    agent_network_mode,
    agent_network_mode_enforced,
    agent_network_allow,
    agent_network_ignore_repository_allow,
    ...remainingSettings
  } = settings;
  const { picked: tokenOutlierFields, rest: otherSettings } = pickSettings(remainingSettings, TOKEN_OUTLIER_SETTING_NAMES);

  const extracted = await extractSettingSaves({
    auto_followup_score_threshold,
    clean_branch_update_mode,
    auto_resolve_merge_conflicts,
    auto_resolve_merge_conflicts_max_attempts,
    dashboard_summary_enabled,
    ultrafix_independent, followup_requires_assignment,
    review_status_check_enabled,
    plan_dependency_links_readback,
    epic_tracking_issue_enabled,
    usage_tips_enabled,
    model_reasoning_level,
    pr_review_model,
    pr_review_use_panel,
    ultrafix_escalation_enabled,
    ultrafix_escalation_models,
    ultrafix_escalation_patience,
    ultrafix_escalation_max_reasoning_levels,
    ultrafix_review_panel_size,
    ultrafix_review_models,
    ultrafix_review_exclude_author,
    ultrafix_rating_goal,
    ultrafix_max_cycles,
    ultrafix_pause_seconds,
    ultrafix_stall_limit,
    ultrafix_validation,
    default_max_cost_usd,
    default_max_plan_cost_usd,
    plan_unattended_max_issues,
    agent_run_usage_pause_percent,
    automation_unproductive_run_threshold,
    ultrafix_ci_wait_timeout_ms,
    goal_question_max_wait_ms,
    agent_stall_timeout_ms,
    agent_tool_stall_timeout_ms,
    agent_degenerate_output_limit,
    agent_network_mode,
    agent_network_mode_enforced,
    agent_network_allow,
    agent_network_ignore_repository_allow,
    ...tokenOutlierFields
  }, readStored);

  if (extracted.error) return { status: 400, body: { error: extracted.error } };
  if (!Object.keys(otherSettings).length && !extracted.saves.length) {
    return { status: 200, body: { success: true, settings: {}, noop: true } };
  }

  try {
    await persistSettingsAtomically({
      configStore, otherSettings, normalizedSpecializedSettings: extracted.normalized,
      specializedNames: extracted.saves.map(({ name }) => name), database, lock
    });
  } catch (error) {
    if (error instanceof ConfigRouteError) return { status: error.status, body: error.body };
    if (lock?.hasLockBeenLost()) throw error;
    console.error('Settings save failed before commit:', error);
    return { status: 500, body: { error: 'Failed to save settings. No settings were committed. Please retry or check system logs.' } };
  }

  try {
    await applyCommittedSettingsUpdate({ configStore, publishConfigUpdate });
  } catch (error) {
    if (error instanceof ConfigRouteError) return { status: error.status, body: error.body };
    if (lock?.hasLockBeenLost()) throw error;
    console.error('Settings save failed after commit:', error);
    return { status: 500, body: { error: 'Settings were saved, but post-commit processing failed. Persisted settings may require a follow-up check.', committed: true } };
  }

  let warnings: string[] = [];
  const savedReasoningLevel = extracted.normalized.model_reasoning_level;
  if (typeof savedReasoningLevel === 'string' && configStore.loadAgents) {
    try {
      const validatedLevel = configManager.validateModelReasoningLevel(savedReasoningLevel);
      if (validatedLevel.valid) {
        warnings = configManager.findReasoningLevelCliVersionWarnings(
          await configStore.loadAgents(),
          validatedLevel.value
        );
      }
    } catch (warningError) {
      console.warn('Could not evaluate reasoning-level CLI compatibility after settings save:', warningError);
    }
  }

  return {
    status: 200,
    body: {
      success: true,
      settings: { ...otherSettings, ...extracted.normalized },
      ...(warnings.length > 0 ? { warnings } : {})
    }
  };
}

export async function saveSettingsWithRollback(request: SaveSettingsRequest): Promise<SaveResponse> {
  if (!isPlainSettingsObject(request.settings)) {
    return { status: 400, body: { error: 'settings object is required' } };
  }
  if (Object.keys(request.settings).length === 0) {
    return { status: 200, body: { success: true, settings: {}, noop: true } };
  }

  try {
    const store = request.configStore ?? configManager;
    const readStored: ReadStoredModelSetting = async key => ({
      value: key === 'pr_review_context_model' ? (await loadPersistedSettingsRecord(store))[key]
        : await store.getConfig?.(key, undefined, { fresh: true }),
      explicitListEdit: Object.keys(request.settings).length === 1,
    });
    const settings = await normalizePrReviewContextSettings(normalizePlannerPeerReviewSettings(request.settings), readStored);
    return await saveNormalizedSettingsWithRollback({ ...request, settings }, readStored);
  } catch (error) {
    if (error instanceof ConfigRouteError) return { status: error.status, body: error.body };
    throw error;
  }
}
