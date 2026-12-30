import { getIntegerSettingOrDefault, storedUltrafixValidation } from './configSettings.js';
import { DEFAULT_GOAL_QUESTION_MAX_WAIT_MS, DEFAULT_MAX_PROVIDER_REPLACEMENTS, GOAL_QUESTION_MAX_WAIT_SETTING, MIN_GOAL_QUESTION_MAX_WAIT_MS, parseMaxProviderReplacements, parseUsageTipsSettings, DEFAULT_ULTRAFIX_VALIDATION_MODE } from '@propr/shared';
import { assertConfigRevision } from './configRevision.js';
import { Request, Response } from 'express';
import { RedisClientType } from 'redis';
import * as configManager from '@propr/core';
import { DEFAULT_INSTRUCTIONS, DEFAULT_ULTRAFIX_STALL_LIMIT, invalidateConfigReadCache, RepoToMonitor } from '@propr/core';
import { ConfigRouteError, withConfigLock, SETTINGS_CONFIG_LOCK_KEY, resolveConfigStore, loadPersistedSettingsRecord } from './configHelpers.js';
import { createIndexingRoutes } from './configRoutesIndexing.js';
import { createModelCatalogRoutes } from './configModelCatalog.js';
import { createDotWakeEmailRoutes } from './configDotWakeEmail.js';
import { createAgentTankRoutes } from './configRoutesAgentTank.js';
import { createAgentsRoutes, validateDefaultAgentSetting } from './configRoutesAgents.js';
import { createProviderAccountGroupRoutes } from './configProviderAccountGroups.js';
import { createSyntheticAgentConfigRoutes } from './configRoutesSyntheticAgents.js';
import { agentNetworkSettingsResponse, agentWatchdogSettingsResponse, followupRequiresAssignmentResponse, reviewContextBudgetSettingsResponse, saveSettingsWithRollback, tokenOutlierSettingsResponse } from './configRoutesSettings.js';
import { publishCommittedConfigUpdate, saveThenPublishConfigUpdate } from './configRoutesPersistence.js';
import type { AgentPreparationDeps } from './configRoutesAgentsTypes.js';
import type { Knex } from 'knex';
import { normalizeRepoConfig, preserveRepoSettings } from './configRepoValidation.js';
import { appendMissingRepos, loadReposWithAttachmentCapacity, setRepositoryRevision } from './configRoutesRepos.js';
interface ConfigRoutesDeps { redisClient: RedisClientType; configStore?: Partial<typeof configManager>; database?: Pick<Knex, 'transaction'>; agentPreparationDeps?: Partial<AgentPreparationDeps>; }
interface JsonPostHandlerConfig<T> {
  lockKey: string;
  pickValue: (body: Record<string, unknown>) => unknown;
  validate: (value: unknown) => ValidationResult<T>;
  save: (value: T) => Promise<unknown>;
  subtype: string;
  body: (value: T) => Record<string, unknown>;
  committedErrorMessage: string;
  activity?: { description: (value: T) => string; idSuffix: string; type: string };
}
type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };
const CONFIG_EVENT_CHANNEL = 'system:config:events';
const DEFAULT_AUTO_FOLLOWUP_SCORE_THRESHOLD = 4;
const DEFAULT_ULTRAFIX_RATING_GOAL = 7;
const DEFAULT_ULTRAFIX_MAX_CYCLES = 5;
const DEFAULT_ULTRAFIX_PAUSE_SECONDS = 60;
const DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MAX_PR_REVIEW_PROMPT_LENGTH = 20000;
function validateStringArray(value: unknown, fieldName: string): string[] | string {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return `${fieldName} must be an array of strings`;
  return value;
}

// These endpoints intentionally persist trimmed, de-duplicated string arrays.
function normalizeStringEntries(values: string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function success<T>(value: T): ValidationResult<T> { return { ok: true, value }; }
function failure<T>(error: string): ValidationResult<T> { return { ok: false, error }; }
function parseNormalizedStringArrayResult(value: unknown, fieldName: string): ValidationResult<string[]> {
  const validated = validateStringArray(value, fieldName);
  return typeof validated === 'string' ? failure(validated) : success(normalizeStringEntries(validated));
}
function validateJsonObjectBody(value: unknown): ValidationResult<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('Request body must be a JSON object');
  return success(value as Record<string, unknown>);
}
function createJsonGetHandler<T>(load: () => Promise<T>, body: (value: T) => Record<string, unknown>, errorMessage: string, logContext: string) {
  return async (_req: Request, res: Response): Promise<void> => {
    try {
      res.json(body(await load()));
    } catch (error) {
      console.error(`Error in ${logContext}:`, error);
      res.status(500).json({ error: errorMessage });
    }
  };
}
export function createConfigRoutes(deps: ConfigRoutesDeps) {
  const { redisClient, database = configManager.db } = deps;
  const configStore = resolveConfigStore(deps.configStore);
  const publishConfigUpdate = async (subtype: string): Promise<void> => {
    invalidateConfigReadCache();
    try {
      await redisClient.publish(CONFIG_EVENT_CHANNEL, JSON.stringify({ type: 'config_update', subtype, timestamp: Date.now() }));
    } catch (error) {
      console.error(`Failed to publish config update event for ${subtype}:`, error);
      throw error;
    }
  };

  const logActivityHelper = async (description: string, idSuffix: string, type: string, username?: string): Promise<void> => {
    const activity = {
      id: `activity-${Date.now()}-${idSuffix}`,
      type,
      timestamp: new Date().toISOString(),
      user: username,
      description,
      status: 'success'
    };
    await redisClient.lPush('system:activity:log', JSON.stringify(activity));
    await redisClient.lTrim('system:activity:log', 0, 999);
  };

  const indexingRoutes = createIndexingRoutes({ redisClient, publishConfigUpdate, logActivityHelper });
  const agentTankRoutes = createAgentTankRoutes();
  const agentsRoutes = createAgentsRoutes({
    redisClient,
    publishConfigUpdate,
    logActivityHelper,
    configStore,
    database,
    preparationDeps: deps.agentPreparationDeps,
  });
  const syntheticAgentRoutes = createSyntheticAgentConfigRoutes({
    redisClient,
    configStore,
    publishConfigUpdate,
    logActivityHelper,
    refreshAgentRegistry: () => configManager.AgentRegistry.getInstance().refresh(),
  });
  const createJsonPostHandler = <T>({ lockKey, pickValue, validate, save, subtype, body, committedErrorMessage, activity }: JsonPostHandlerConfig<T>) => async (req: Request, res: Response): Promise<void> => {
    const bodyValidation = validateJsonObjectBody(req.body);
    if (!bodyValidation.ok) {
      res.status(400).json({ error: bodyValidation.error });
      return;
    }
    const rawValue = pickValue(bodyValidation.value);
    const validated = validate(rawValue);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }
    const result = await withConfigLock(redisClient, lockKey, async lock => {
      return saveThenPublishConfigUpdate({
        save: () => save(validated.value),
        publish: () => publishConfigUpdate(subtype),
        lock,
        publicationContext: subtype,
        committedErrorMessage,
        successBody: { success: true, ...body(validated.value) }
      });
    });
    if (result.status === 200 && activity) {
      try {
        await logActivityHelper(activity.description(validated.value), activity.idSuffix, activity.type, req.user?.username);
      } catch (error) { console.error(`Failed to log config activity for ${subtype}:`, error); }
    }
    res.status(result.status).json(result.body);
  };
  const getFollowupKeywords = createJsonGetHandler(() => configStore.loadFollowupKeywords(), followup_keywords => ({ followup_keywords }), 'Failed to load followup keywords', '/api/config/followup-keywords GET');
  const postFollowupKeywords = createJsonPostHandler({ lockKey: 'config:keywords:lock', pickValue: body => body.followup_keywords, validate: followup_keywords => parseNormalizedStringArrayResult(followup_keywords, 'followup_keywords'), save: followup_keywords => configStore.saveFollowupKeywords(followup_keywords), subtype: 'followup_keywords_update', body: followup_keywords => ({ followup_keywords }), committedErrorMessage: 'Follow-up keywords were saved, but publishing the config update notification failed. Persisted config may require a follow-up check.' });
  const getFollowupIgnoreKeywords = createJsonGetHandler(() => configStore.loadFollowupIgnoreKeywords(), followup_ignore_keywords => ({ followup_ignore_keywords }), 'Failed to load followup ignore keywords', '/api/config/followup-ignore-keywords GET');
  const postFollowupIgnoreKeywords = createJsonPostHandler({ lockKey: 'config:ignore-keywords:lock', pickValue: body => body.followup_ignore_keywords, validate: followup_ignore_keywords => parseNormalizedStringArrayResult(followup_ignore_keywords, 'followup_ignore_keywords'), save: followup_ignore_keywords => configStore.saveFollowupIgnoreKeywords(followup_ignore_keywords), subtype: 'followup_ignore_keywords_update', body: followup_ignore_keywords => ({ followup_ignore_keywords }), committedErrorMessage: 'Follow-up ignore keywords were saved, but publishing the config update notification failed. Persisted config may require a follow-up check.' });

  async function getRepos(_req: Request, res: Response): Promise<void> {
    try {
      const { stored, decorated } = await loadReposWithAttachmentCapacity(configStore);
      setRepositoryRevision(res, stored);
      res.json({ repos_to_monitor: decorated });
    } catch (error) {
      console.error('Error in /api/config/repos GET:', error);
      res.status(500).json({ error: 'Failed to load repository configuration' });
    }
  }

  async function postRepos(req: Request, res: Response): Promise<void> {
    const bodyValidation = validateJsonObjectBody(req.body);
    if (!bodyValidation.ok) {
      res.status(400).json({ error: bodyValidation.error });
      return;
    }

    const { repos_to_monitor, addOnly, expectedRevision } = bodyValidation.value;
    if (addOnly !== undefined && typeof addOnly !== 'boolean') {
      res.status(400).json({ error: 'addOnly must be a boolean' });
      return;
    }
    if (!Array.isArray(repos_to_monitor)) {
      res.status(400).json({ error: 'repos_to_monitor must be an array' });
      return;
    }
    // Validate and process repos before taking the lock to avoid blocking valid updates on malformed requests.
    const validatedRepos: RepoToMonitor[] = [];
    for (const repo of repos_to_monitor) {
      const normalized = normalizeRepoConfig(repo);
      if (!normalized.ok) {
        res.status(400).json({ error: normalized.error });
        return;
      }
      validatedRepos.push(normalized.value);
    }
    const result = await withConfigLock(redisClient, 'config:repos:lock', async lock => {
      // The persisted revision check, list normalization, write and index
      // cleanup share one SQLite writer transaction. The Redis lock still
      // fences other API processes and keeps publication ordered.
      const mutation = await database.transaction(async trx => {
        const previousRepos = await configStore.loadMonitoredReposRaw({ fresh: true }, trx);
        assertConfigRevision(expectedRevision, previousRepos);
        const processedRepos = addOnly
          ? appendMissingRepos(previousRepos, validatedRepos, repos_to_monitor)
          : preserveRepoSettings(previousRepos, validatedRepos, repos_to_monitor);
        if (processedRepos === previousRepos) return { repos: previousRepos, changed: false };
        await lock.assertLockHeld();
        const saved = await configStore.saveMonitoredRepos(processedRepos, trx);
        if (saved === false) {
          throw new ConfigRouteError(500, {
            error: 'Repository configuration was not persisted. No update notification was published.'
          });
        }
        await configStore.clearRemovedRepositoryIndexData(previousRepos, processedRepos, trx);
        await lock.assertLockHeld();
        // saveMonitoredRepos serializes this complete list verbatim; retain
        // it as the response snapshot rather than reading another writer's
        // list after committing.
        return { repos: processedRepos, changed: true };
      });
      const successBody = { success: true, repos_to_monitor: mutation.repos };
      if (!mutation.changed) return { status: 200, body: successBody };
      return publishCommittedConfigUpdate({
        publish: () => publishConfigUpdate('repos_update'),
        lock,
        publicationContext: 'repos_update',
        committedErrorMessage: 'Repository configuration was saved, but publishing the config update notification failed. Persisted config may require a follow-up check.',
        successBody
      });
    });
    if (result.status === 200) {
      setRepositoryRevision(res, result.body.repos_to_monitor);
      try {
        await logActivityHelper(`Updated monitored repositories list (${validatedRepos.length} repos)`, 'config-update', 'config_updated', req.user?.username);
      } catch (error) { console.error('Failed to log monitored repositories update activity:', error); }
    }
    res.status(result.status).json(result.body);
  }

  async function getSettings(_req: Request, res: Response): Promise<void> {
    try {
      const [loadedSettings, autoFollowupThreshold, autoResolveMergeConflicts, modelReasoningLevel, prReviewModel, ultrafixRatingGoal, ultrafixMaxCycles, ultrafixPauseSeconds, defaultMaxCostUsd, planUnattendedMaxIssues, defaultMaxPlanCostUsd] = await Promise.all([
        configStore.loadSettings(),
        configStore.loadAutoFollowupScoreThreshold(),
        configStore.loadAutoResolveMergeConflicts(),
        configStore.loadModelReasoningLevel(),
        configStore.loadPrReviewModel({ includeUnavailable: true }),
        configStore.loadUltrafixRatingGoal(),
        configStore.loadUltrafixMaxCycles(),
        configStore.loadUltrafixPauseSeconds(),
        configStore.loadDefaultMaxCostUsd(),
        configStore.loadPlanUnattendedMaxIssues(),
        configStore.loadDefaultMaxPlanCostUsd()
      ]);
      const settings = loadedSettings as Record<string, unknown>;
      const defaults = { worker_concurrency: parseInt(process.env.WORKER_CONCURRENCY || '5', 10), github_user_whitelist: [], analysis_model_fast: '', planner_context_model: '', planner_generation_model: '' };
      const invalidIntegerSettings: Record<string, unknown> = {};
      const autoFollowup = getIntegerSettingOrDefault({ name: 'auto_followup_score_threshold', value: autoFollowupThreshold, defaultValue: DEFAULT_AUTO_FOLLOWUP_SCORE_THRESHOLD, minimum: 0, maximum: 9 });
      const ultrafixGoal = getIntegerSettingOrDefault({ name: 'ultrafix_rating_goal', value: ultrafixRatingGoal, defaultValue: DEFAULT_ULTRAFIX_RATING_GOAL, minimum: 1, maximum: 10 });
      const ultrafixCycles = getIntegerSettingOrDefault({ name: 'ultrafix_max_cycles', value: ultrafixMaxCycles, defaultValue: DEFAULT_ULTRAFIX_MAX_CYCLES, minimum: 1 });
      const ultrafixPause = getIntegerSettingOrDefault({ name: 'ultrafix_pause_seconds', value: ultrafixPauseSeconds, defaultValue: DEFAULT_ULTRAFIX_PAUSE_SECONDS, minimum: 0 });
      const ultrafixStall = getIntegerSettingOrDefault({ name: 'ultrafix_stall_limit', value: await configStore.getConfig('ultrafix_stall_limit', DEFAULT_ULTRAFIX_STALL_LIMIT), defaultValue: DEFAULT_ULTRAFIX_STALL_LIMIT, minimum: 0 });
      const ultrafixCiWait = getIntegerSettingOrDefault({ name: 'ultrafix_ci_wait_timeout_ms', value: await configStore.getConfig('ultrafix_ci_wait_timeout_ms', DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS), defaultValue: DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS, minimum: 1 });
      const goalQuestionWait = getIntegerSettingOrDefault({ name: GOAL_QUESTION_MAX_WAIT_SETTING, value: await configStore.getConfig(GOAL_QUESTION_MAX_WAIT_SETTING, DEFAULT_GOAL_QUESTION_MAX_WAIT_MS), defaultValue: DEFAULT_GOAL_QUESTION_MAX_WAIT_MS, minimum: MIN_GOAL_QUESTION_MAX_WAIT_MS });
      for (const entry of [autoFollowup, ultrafixGoal, ultrafixCycles, ultrafixPause, ultrafixStall, ultrafixCiWait, goalQuestionWait]) {
        if (entry.invalid) invalidIntegerSettings[entry.invalid.name] = entry.invalid.value;
      }
      res.json({
        default_agent_alias: settings.default_agent_alias as string | undefined,
        planner_peer_review_enabled: settings.planner_peer_review_enabled ?? false,
        planner_peer_review_models: settings.planner_peer_review_models ?? [],
        planner_peer_review_panel_size: settings.planner_peer_review_panel_size ?? 2,
        planner_peer_review_max_cycles: settings.planner_peer_review_max_cycles ?? 1,
        worker_concurrency: settings.worker_concurrency ?? defaults.worker_concurrency,
        github_user_whitelist: settings.github_user_whitelist ?? defaults.github_user_whitelist,
        analysis_model_fast: settings.analysis_model_fast ?? defaults.analysis_model_fast,
        planner_context_model: settings.planner_context_model ?? defaults.planner_context_model,
        planner_generation_model: settings.planner_generation_model ?? defaults.planner_generation_model,
        max_provider_replacements: parseMaxProviderReplacements(settings.max_provider_replacements)
          ?? DEFAULT_MAX_PROVIDER_REPLACEMENTS,
        pr_review_prompt: typeof settings.pr_review_prompt === 'string' ? settings.pr_review_prompt : '',
        pr_review_context_enabled: typeof settings.pr_review_context_enabled === 'boolean' ? settings.pr_review_context_enabled : true,
        pr_review_context_model: typeof settings.pr_review_context_model === 'string' ? settings.pr_review_context_model : '',
        // Preserve the absence of an override; clients and admission use the same schema defaults.
        ...(Object.hasOwn(settings, 'plugin_outbound_endpoint_limit') && { plugin_outbound_endpoint_limit: settings.plugin_outbound_endpoint_limit }),
        ...(Object.hasOwn(settings, 'plugin_chat_destination_limit') && { plugin_chat_destination_limit: settings.plugin_chat_destination_limit }),
        ...reviewContextBudgetSettingsResponse(settings),
        auto_followup_score_threshold: autoFollowup.value,
        deprecated_settings: {
          auto_followup_score_threshold: 'Deprecated: retained for REST compatibility only; post-implementation analysis was removed and this setting has no effect.'
        },
        clean_branch_update_mode: await configStore.getConfig('clean_branch_update_mode', 'off'),
        auto_resolve_merge_conflicts: autoResolveMergeConflicts,
        auto_resolve_merge_conflicts_max_attempts: await configManager.loadAutoResolveMergeConflictsMaxAttempts({ readConfig: (key, fallback) => configStore.getConfig(key, fallback) }),
        usage_tips_enabled: parseUsageTipsSettings({ usage_tips_enabled: await configStore.getConfig('usage_tips_enabled', true) }).enabled,
        // Experimental and opt-in: only an explicitly saved true turns it on.
        dashboard_summary_enabled: (await configStore.getConfig('dashboard_summary_enabled', false)) === true,
        ultrafix_independent: await configStore.getConfig('ultrafix_independent', false), followup_requires_assignment: await followupRequiresAssignmentResponse(configStore),
        // Both on unless explicitly turned off; the epic tracking issue is off unless turned on.
        review_status_check_enabled: await configManager.loadReviewStatusCheckEnabled((key, fallback) => configStore.getConfig(key, fallback)), plan_dependency_links_readback: await configManager.loadPlanDependencyLinksReadback((key, fallback) => configStore.getConfig(key, fallback)), epic_tracking_issue_enabled: await configManager.loadEpicTrackingIssueEnabled((key, fallback) => configStore.getConfig(key, fallback)),
        model_reasoning_level: modelReasoningLevel,
        pr_review_model: prReviewModel,
        pr_review_use_panel: await configStore.loadPrReviewUsePanel(),
        ...await configStore.loadUltrafixEscalationSettings().then(escalation => ({
          ultrafix_escalation_enabled: escalation.enabled,
          ultrafix_escalation_models: escalation.models,
          ultrafix_escalation_patience: escalation.patience,
          ultrafix_escalation_max_reasoning_levels: escalation.maxReasoningLevels,
        })),
        ...await configStore.loadUltrafixReviewPanelSettings().then(panel => ({
          ultrafix_review_panel_size: panel.panelSize,
          ultrafix_review_models: panel.models,
          ultrafix_review_exclude_author: panel.excludeAuthor,
        })),
        ultrafix_rating_goal: ultrafixGoal.value,
        ultrafix_max_cycles: ultrafixCycles.value,
        ultrafix_pause_seconds: ultrafixPause.value,
        ultrafix_stall_limit: ultrafixStall.value,
        ultrafix_validation: storedUltrafixValidation(await configStore.getConfig('ultrafix_validation', DEFAULT_ULTRAFIX_VALIDATION_MODE)),
        default_max_cost_usd: defaultMaxCostUsd,
        plan_unattended_max_issues: planUnattendedMaxIssues,
        default_max_plan_cost_usd: defaultMaxPlanCostUsd,
        agent_run_usage_pause_percent: await configManager.loadUsagePauseThreshold({ readConfig: (key, fallback) => configStore.getConfig(key, fallback) }),
        automation_unproductive_run_threshold: await configManager.loadUnproductiveRunThreshold({ readConfig: (key, fallback) => configStore.getConfig(key, fallback) }),
        ultrafix_ci_wait_timeout_ms: ultrafixCiWait.value,
        goal_question_max_wait_ms: goalQuestionWait.value,
        ...await agentWatchdogSettingsResponse(configStore),
        ...await agentNetworkSettingsResponse(configStore),
        ...await tokenOutlierSettingsResponse(configStore),
        ...(Object.keys(invalidIntegerSettings).length > 0 ? { invalid_settings: invalidIntegerSettings } : {})
      });
    } catch (error) {
      console.error('Error in /api/config/settings GET:', error);
      res.status(500).json({ error: 'Failed to load settings' });
    }
  }

  async function postSettings(req: Request, res: Response): Promise<void> {
    const bodyValidation = validateJsonObjectBody(req.body);
    if (!bodyValidation.ok) {
      res.status(400).json({ error: bodyValidation.error });
      return;
    }
    const settingsValidation = validateJsonObjectBody(bodyValidation.value.settings);
    if (!settingsValidation.ok) {
      res.status(400).json({ error: 'settings object is required' });
      return;
    }
    if (Object.keys(settingsValidation.value).length === 0) {
      res.json({ success: true, settings: {}, noop: true });
      return;
    }
    if ('pr_review_prompt' in settingsValidation.value) {
      const prReviewPrompt = settingsValidation.value.pr_review_prompt;
      if (typeof prReviewPrompt !== 'string') {
        res.status(400).json({ error: 'pr_review_prompt must be a string' });
        return;
      }
      if (prReviewPrompt.length > MAX_PR_REVIEW_PROMPT_LENGTH) {
        res.status(400).json({ error: `pr_review_prompt must be at most ${MAX_PR_REVIEW_PROMPT_LENGTH} characters` });
        return;
      }
    }
    if (typeof settingsValidation.value.default_agent_alias === 'string') {
      settingsValidation.value.default_agent_alias = settingsValidation.value.default_agent_alias.trim();
    }

    const result = await withConfigLock(redisClient, SETTINGS_CONFIG_LOCK_KEY, async lock => {
      if (bodyValidation.value.expectedRevision !== undefined && 'github_user_whitelist' in settingsValidation.value) {
        const current = await loadPersistedSettingsRecord(configStore);
        assertConfigRevision(bodyValidation.value.expectedRevision, configManager.configuredGithubUserWhitelist(current));
      }
      await validateDefaultAgentSetting(settingsValidation.value, configStore);
      return saveSettingsWithRollback({ settings: settingsValidation.value, publishConfigUpdate, configStore, database, lock });
    });
    if (result.status === 200 && result.body.noop !== true) {
      try {
        const updatedKeys = Object.keys(settingsValidation.value);
        await logActivityHelper(`Updated system settings (${updatedKeys.length} keys)`, 'settings-update', 'settings_updated', req.user?.username);
      } catch (error) { console.error('Failed to log settings update activity:', error); }
    }
    res.status(result.status).json(result.body);
  }

  const getPrLabel = createJsonGetHandler(() => configStore.loadPrLabel(), pr_label => ({ pr_label }), 'Failed to load PR label', '/api/config/pr-label GET');
  const postPrLabel = createJsonPostHandler<string>({ lockKey: 'config:pr-label:lock', pickValue: body => body.pr_label, validate: pr_label => typeof pr_label === 'string' && pr_label.trim() !== '' ? success(pr_label.trim()) : failure('pr_label must be a non-empty string'), save: pr_label => configStore.savePrLabel(pr_label), subtype: 'pr_label_update', body: pr_label => ({ pr_label }), committedErrorMessage: 'PR label was saved, but publishing the config update notification failed. Persisted config may require a follow-up check.', activity: { description: pr_label => `Updated PR label to "${pr_label}"`, idSuffix: 'pr-label-update', type: 'config_updated' } });
  const getAiPrimaryTag = createJsonGetHandler(() => configStore.loadAiPrimaryTag(), ai_primary_tag => ({ ai_primary_tag }), 'Failed to load AI primary tag', '/api/config/ai-primary-tag GET');
  const postAiPrimaryTag = createJsonPostHandler<string>({ lockKey: 'config:ai-primary-tag:lock', pickValue: body => body.ai_primary_tag, validate: ai_primary_tag => typeof ai_primary_tag === 'string' && ai_primary_tag.trim() !== '' ? success(ai_primary_tag.trim()) : failure('ai_primary_tag must be a non-empty string'), save: ai_primary_tag => configStore.saveAiPrimaryTag(ai_primary_tag), subtype: 'ai_primary_tag_update', body: ai_primary_tag => ({ ai_primary_tag }), committedErrorMessage: 'AI primary tag was saved, but publishing the config update notification failed. Persisted config may require a follow-up check.', activity: { description: ai_primary_tag => `Updated AI primary tag to "${ai_primary_tag}"`, idSuffix: 'ai-primary-tag-update', type: 'config_updated' } });

  const getPrimaryProcessingLabels = createJsonGetHandler(() => configStore.loadPrimaryProcessingLabels(), primary_processing_labels => ({ primary_processing_labels }), 'Failed to load primary processing labels', '/api/config/primary-processing-labels GET');
  const postPrimaryProcessingLabels = createJsonPostHandler<string[]>({
    lockKey: 'config:primary-processing-labels:lock', pickValue: body => body.primary_processing_labels,
    validate: value => {
      const labels = validateStringArray(value, 'primary_processing_labels');
      if (typeof labels === 'string' || labels.length === 0) return failure('primary_processing_labels must be a non-empty array of strings');
      const normalized = normalizeStringEntries(labels);
      return normalized.length > 0 ? success(normalized) : failure('At least one valid label is required');
    },
    save: labels => configStore.savePrimaryProcessingLabels(labels), subtype: 'primary_processing_labels_update',
    body: labels => ({ primary_processing_labels: labels }),
    committedErrorMessage: 'Primary processing labels were saved, but publishing the config update notification failed. Persisted config may require a follow-up check.',
    activity: { description: labels => `Updated primary processing labels (${labels.length} labels)`, idSuffix: 'primary-processing-labels-update', type: 'config_updated' }
  });

  async function getSummarizationSettings(_req: Request, res: Response): Promise<void> {
    try {
      const settings = await configStore.loadSummarizationSettings();
      const runtime = await configStore.loadSummarizationRuntimeState();
      res.json({ ...settings, default_prompt: DEFAULT_INSTRUCTIONS, runtime });
    } catch (error) {
      console.error('Error in /api/config/summarization GET:', error);
      res.status(500).json({ error: 'Failed to load summarization settings' });
    }
  }

  return {
    getFollowupKeywords, postFollowupKeywords, getFollowupIgnoreKeywords, postFollowupIgnoreKeywords, getRepos, postRepos, getSettings, postSettings,
    getPrLabel, postPrLabel, getAiPrimaryTag, postAiPrimaryTag, getPrimaryProcessingLabels, postPrimaryProcessingLabels,
    ...createProviderAccountGroupRoutes(redisClient, database, publishConfigUpdate),
    getAgents: agentsRoutes.getAgents, postAgents: agentsRoutes.postAgents, patchAgentRuntime: agentsRoutes.patchAgentRuntime, getSyntheticAgents: syntheticAgentRoutes.getSyntheticAgents,
    postSyntheticAgents: syntheticAgentRoutes.postSyntheticAgents,
    ...createDotWakeEmailRoutes(),
    ...createModelCatalogRoutes(),
    getSummarizationSettings,
    postSummarizationSettings: indexingRoutes.postSummarizationSettings, getRepositoriesIndexingStatus: indexingRoutes.getRepositoriesIndexingStatus,
    triggerIndexing: indexingRoutes.triggerIndexing, triggerReindexAll: indexingRoutes.triggerReindexAll, stopIndexing: indexingRoutes.stopIndexing,
    getAgentTankSettings: agentTankRoutes.getAgentTankSettings, postAgentTankSettings: agentTankRoutes.postAgentTankSettings,
    getAgentTankStatus: agentTankRoutes.getAgentTankStatus, getAgentTankUsage: agentTankRoutes.getAgentTankUsage,
    getAgentTankHistory: agentTankRoutes.getAgentTankHistory,
    postAgentTankRefresh: agentTankRoutes.postAgentTankRefresh, getAgentTankDetect: agentTankRoutes.getAgentTankDetect
  };
}
