import { useState, useEffect, useRef, useCallback } from 'react';
import {
  getSettings, updateSettings,
  getFollowupKeywords, updateFollowupKeywords,
  getFollowupIgnoreKeywords, updateFollowupIgnoreKeywords,
  getPrLabel, updatePrLabel,
  getPrimaryProcessingLabels, updatePrimaryProcessingLabels,
  getAgents, getInstanceCatalog,
  getSummarizationSettings, updateSummarizationSettings,
  triggerReindexAll,
  AgentConfig, SummarizationSettings
} from '../../api/proprApi';
import { DEFAULT_MAX_PROVIDER_REPLACEMENTS, DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT, DEFAULT_REVIEW_REPOSITORY_ACCESS, type InstanceCatalogAgent } from '@propr/shared';
import { getAgentTankSettings } from '../../api/revertApi';
import { Settings, type AgentNetworkSettingName, type AgentNetworkValues, type AgentWatchdogSettingName } from './types';
import { parseLoadedData, runLimitSettingsToSave } from './parseLoadedData';
import { useAgentTankSettings } from './useAgentTankSettings';
import { useListManagement } from './useListManagement';
import { isCommittedConfigWriteError } from '../../api/apiClient';
import { buildReindexAllSkipMessage } from './reindexAllSkipMessage';

// Debounce delay for prompt changes (in milliseconds)
const PROMPT_DEBOUNCE_DELAY = 800;
// Timeout for waiting on in-flight save operations (in milliseconds)
const SAVE_WAIT_TIMEOUT = 5000;

export function useSettingsState() {
  const [loading, setLoading] = useState(true);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'warning' | 'error'>('idle');
  const [globalError, setGlobalError] = useState<string | null>(null);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const summarizationSaveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const summarizationSaveInProgressRef = useRef<Promise<void> | null>(null);
  const pendingSummarizationSettingsRef = useRef<SummarizationSettings | null>(null);
  const reloadConfigurationRef = useRef<() => Promise<void>>(async () => {
    throw new Error('Configuration reload is not ready');
  });
  const configurationReloadRequiredRef = useRef(false);

  const [settings, setSettings] = useState<Settings>({
    worker_concurrency: '',
    max_provider_replacements: DEFAULT_MAX_PROVIDER_REPLACEMENTS,
    analysis_model_fast: '',
    planner_context_model: '',
    planner_generation_model: '',
    default_agent_alias: '',
    auto_resolve_merge_conflicts: false, followup_requires_assignment: false, review_status_check_enabled: true, plan_dependency_links_readback: true, epic_tracking_issue_enabled: false,
    dashboard_summary_enabled: false,
    usage_tips_enabled: true,
    model_reasoning_level: '',
    pr_review_model: '',
    pr_review_use_panel: false,
    pr_review_prompt: '',
    pr_review_context_enabled: true,
    pr_review_context_model: '',
    pr_review_max_context_tokens: 0,
    pr_review_context_budget_percent: DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT,
    pr_review_repository_access: DEFAULT_REVIEW_REPOSITORY_ACCESS,
    ultrafix_escalation_enabled: false,
    ultrafix_escalation_models: [], ultrafix_escalation_patience: 3, ultrafix_escalation_max_reasoning_levels: 2,
    ultrafix_review_panel_size: 1, ultrafix_review_models: [], ultrafix_review_exclude_author: true,
    ultrafix_rating_goal: 7, ultrafix_max_cycles: 5, ultrafix_pause_seconds: 60,
    ultrafix_stall_limit: 4,
    ultrafix_validation: 'on_stall',
    default_max_cost_usd: '',
    default_max_plan_cost_usd: '',
    plan_unattended_max_issues: '',
    agent_stall_timeout_ms: null,
    agent_tool_stall_timeout_ms: null,
    agent_degenerate_output_limit: null,
    agent_network_mode: null, agent_network_mode_enforced: null, agent_network_allow: null, agent_network_ignore_repository_allow: null
  });
  const [prLabel, setPrLabel] = useState('');
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [catalogAgents, setCatalogAgents] = useState<InstanceCatalogAgent[]>([]);
  const [summarizationSettings, setSummarizationSettings] = useState<SummarizationSettings>({
    enabled: false,
    agent_alias: '',
    fallback_agent_alias: ''
  });
  const [isReindexing, setIsReindexing] = useState(false);
  // Reported rather than logged: a refused mode change must not leave the UI
  // showing the mode that was clicked as though it had been saved.
  const reportAgentTankError = useCallback((message: string | null) => {
    setGlobalError(message);
    if (message) setSaveStatus('error');
  }, []);
  const {
    settings: agentTankSettings,
    available: agentTankAvailable, unavailableReason: agentTankUnavailableReason,
    checkingStatus: agentTankCheckingStatus,
    adopt: adoptAgentTankSettings,
    change: handleAgentTankChange,
  } = useAgentTankSettings(reportAgentTankError);

  const beginSave = useCallback((): boolean => {
    if (configurationReloadRequiredRef.current) {
      setSaveStatus('error');
      setGlobalError('Reload the current configuration before saving again.');
      return false;
    }
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }
    setSaveStatus('saving');
    setGlobalError(null);
    return true;
  }, []);

  const completeSave = useCallback((warnings: string[] = []) => {
    if (warnings.length > 0) {
      setSaveStatus('warning');
      setGlobalError(warnings.join(' '));
      return;
    }
    setSaveStatus('saved');
    saveTimeoutRef.current = setTimeout(() => setSaveStatus('idle'), 3000);
  }, []);

  const failSave = useCallback((err: unknown, fallbackMessage: string) => {
    setSaveStatus('error');
    setGlobalError((err as Error).message || fallbackMessage);
  }, []);

  const reconcileSaveFailure = useCallback(async (err: unknown): Promise<unknown> => {
    if (!isCommittedConfigWriteError(err)) return err;
    try {
      // Keep this save pending until every configuration field has been
      // replaced with the authoritative persisted state.
      await reloadConfigurationRef.current();
      return err;
    } catch (refreshError) {
      configurationReloadRequiredRef.current = true;
      const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
      return new Error(`${err.message} Automatic refresh failed (${refreshMessage}). Reload this page before editing configuration again.`);
    }
  }, []);

  const saveSettingsOnly = useCallback(async (settingsToSave: Settings) => {
    if (!beginSave()) return;
    try {
      const concurrency = parseInt(settingsToSave.worker_concurrency);
      if (settingsToSave.worker_concurrency && isNaN(concurrency)) {
        throw new Error('Worker concurrency must be a number');
      }
      const result = await updateSettings({
        worker_concurrency: settingsToSave.worker_concurrency ? concurrency : undefined,
        max_provider_replacements: settingsToSave.max_provider_replacements,
        analysis_model_fast: settingsToSave.analysis_model_fast,
        planner_context_model: settingsToSave.planner_context_model,
        planner_generation_model: settingsToSave.planner_generation_model,
        default_agent_alias: settingsToSave.default_agent_alias,
        auto_resolve_merge_conflicts: settingsToSave.auto_resolve_merge_conflicts,
        followup_requires_assignment: settingsToSave.followup_requires_assignment,
        review_status_check_enabled: settingsToSave.review_status_check_enabled, plan_dependency_links_readback: settingsToSave.plan_dependency_links_readback, epic_tracking_issue_enabled: settingsToSave.epic_tracking_issue_enabled,
        usage_tips_enabled: settingsToSave.usage_tips_enabled ?? true,
        model_reasoning_level: settingsToSave.model_reasoning_level,
        pr_review_model: settingsToSave.pr_review_model,
        pr_review_use_panel: settingsToSave.pr_review_use_panel,
        pr_review_prompt: settingsToSave.pr_review_prompt,
        pr_review_context_enabled: settingsToSave.pr_review_context_enabled,
        pr_review_context_model: settingsToSave.pr_review_context_model,
        pr_review_max_context_tokens: settingsToSave.pr_review_max_context_tokens,
        pr_review_context_budget_percent: settingsToSave.pr_review_context_budget_percent,
        pr_review_repository_access: settingsToSave.pr_review_repository_access,
        ultrafix_escalation_enabled: settingsToSave.ultrafix_escalation_enabled,
        ultrafix_escalation_models: settingsToSave.ultrafix_escalation_models.filter(Boolean),
        ultrafix_escalation_patience: settingsToSave.ultrafix_escalation_patience,
        ultrafix_escalation_max_reasoning_levels: settingsToSave.ultrafix_escalation_max_reasoning_levels,
        ultrafix_review_panel_size: settingsToSave.ultrafix_review_panel_size,
        ultrafix_review_models: settingsToSave.ultrafix_review_models.filter(Boolean),
        ultrafix_review_exclude_author: settingsToSave.ultrafix_review_exclude_author,
        ultrafix_rating_goal: settingsToSave.ultrafix_rating_goal, ultrafix_max_cycles: settingsToSave.ultrafix_max_cycles, ultrafix_pause_seconds: settingsToSave.ultrafix_pause_seconds,
        ultrafix_stall_limit: settingsToSave.ultrafix_stall_limit,
        ultrafix_validation: settingsToSave.ultrafix_validation,
        ...runLimitSettingsToSave(settingsToSave)
      });
      completeSave(result.warnings);
    } catch (err) {
      failSave(await reconcileSaveFailure(err), 'Failed to save settings');
    }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  const saveWhitelistOnly = useCallback(async (whitelistToSave: string[]) => {
    if (!beginSave()) return;
    try {
      await updateSettings({ github_user_whitelist: whitelistToSave });
      completeSave();
    } catch (err) {
      failSave(await reconcileSaveFailure(err), 'Failed to save whitelist');
    }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  // The experimental dashboard summary is opt-in, so only its own toggle
  // writes it; other settings saves never persist an implicit value.
  const handleDashboardSummaryChange = useCallback(async (enabled: boolean) => {
    setSettings(previous => ({ ...previous, dashboard_summary_enabled: enabled }));
    if (!beginSave()) return;
    try { completeSave((await updateSettings({ dashboard_summary_enabled: enabled })).warnings); }
    catch (err) { failSave(await reconcileSaveFailure(err), 'Failed to save dashboard AI summaries'); }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  const savePrLabelOnly = useCallback(async (prLabelToSave: string) => {
    if (!beginSave()) return;
    try {
      if (!prLabelToSave.trim()) {
        throw new Error('PR Label cannot be empty');
      }
      await updatePrLabel(prLabelToSave.trim());
      completeSave();
    } catch (err) {
      failSave(await reconcileSaveFailure(err), 'Failed to save PR label');
    }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  const savePrimaryLabelsOnly = useCallback(async (primaryLabelsToSave: string[]) => {
    if (!beginSave()) return;
    try {
      if (primaryLabelsToSave.length === 0) {
        throw new Error('At least one primary processing label is required');
      }
      await updatePrimaryProcessingLabels(primaryLabelsToSave);
      completeSave();
    } catch (err) {
      failSave(await reconcileSaveFailure(err), 'Failed to save primary processing labels');
    }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  const saveKeywordsOnly = useCallback(async (keywordsToSave: string[]) => {
    if (!beginSave()) return;
    try {
      await updateFollowupKeywords(keywordsToSave);
      completeSave();
    } catch (err) {
      failSave(await reconcileSaveFailure(err), 'Failed to save follow-up keywords');
    }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  const saveIgnoreKeywordsOnly = useCallback(async (ignoreKeywordsToSave: string[]) => {
    if (!beginSave()) return;
    try {
      await updateFollowupIgnoreKeywords(ignoreKeywordsToSave);
      completeSave();
    } catch (err) {
      failSave(await reconcileSaveFailure(err), 'Failed to save follow-up ignore keywords');
    }
  }, [beginSave, completeSave, failSave, reconcileSaveFailure]);

  const lists = useListManagement(
    saveWhitelistOnly,
    savePrimaryLabelsOnly,
    saveKeywordsOnly,
    saveIgnoreKeywordsOnly
  );

  const { setWhitelist, setKeywords, setIgnoreKeywords, setPrimaryLabels } = lists;
  const loadData = useCallback(async (requireCompleteConfiguration = false): Promise<void> => {
    setLoading(true);
    try {
      const agentTankSettingsRequest = requireCompleteConfiguration
        ? getAgentTankSettings()
        : getAgentTankSettings().catch(() => ({ mode: 'disabled', enabled: false, url: 'http://0.0.0.0:3456' }));
      const [results, catalog] = await Promise.all([
        Promise.all([
          getSettings(), getFollowupKeywords(), getFollowupIgnoreKeywords(),
          getPrLabel(), getPrimaryProcessingLabels(), getAgents(),
          getSummarizationSettings(),
          agentTankSettingsRequest
        ]),
        getInstanceCatalog().catch(() => ({ agents: [], repositories: [] }))
      ]);
      const parsed = parseLoadedData(results);
      configurationReloadRequiredRef.current = false;
      setSettings(parsed.settings);
      setWhitelist(parsed.whitelist);
      setKeywords(parsed.keywords);
      setIgnoreKeywords(parsed.ignoreKeywords);
      setPrLabel(parsed.prLabel);
      setPrimaryLabels(parsed.primaryLabels);
      setAgents(parsed.agents);
      setCatalogAgents(catalog.agents);
      setSummarizationSettings(parsed.summarizationSettings);
      adoptAgentTankSettings(parsed.agentTankSettings);
    } catch (err) {
      setGlobalError((err as Error).message || 'Failed to load settings');
      throw err;
    } finally {
      setLoading(false);
    }
  }, [adoptAgentTankSettings, setIgnoreKeywords, setKeywords, setPrimaryLabels, setWhitelist]);
  reloadConfigurationRef.current = () => loadData(true);

  // Load all configuration once, and reuse the same authoritative refresh
  // after a server reports that a write committed with a warning.
  useEffect(() => {
    void loadData().catch(() => undefined);
  }, [loadData]);

  useEffect(() => {
    return () => {
      if (summarizationSaveTimeoutRef.current) clearTimeout(summarizationSaveTimeoutRef.current);
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    };
  }, []);

  const triggerSettingsSave = useCallback(() => {
    saveSettingsOnly(settings);
  }, [settings, saveSettingsOnly]);

  const handleModelSelectionChange = useCallback((e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) => {
    const value = e.target instanceof HTMLInputElement && e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    const newSettings = { ...settings, [e.target.name]: value };
    setSettings(newSettings);
    saveSettingsOnly(newSettings);
  }, [settings, saveSettingsOnly]);

  const handleEscalationModelsChange = useCallback((models: string[]) => { const next = { ...settings, ultrafix_escalation_models: models }; setSettings(next); saveSettingsOnly(next); }, [settings, saveSettingsOnly]);
  const handleReviewPanelModelsChange = useCallback((models: string[]) => { const next = { ...settings, ultrafix_review_models: models }; setSettings(next); saveSettingsOnly(next); }, [settings, saveSettingsOnly]);

  // Saves one agent run override (watchdog or network) immediately.
  const handleAgentRunSettingChange = useCallback((name: AgentWatchdogSettingName | AgentNetworkSettingName, value: number | null | AgentNetworkValues[AgentNetworkSettingName]) => {
    const newSettings = { ...settings, [name]: value };
    setSettings(newSettings);
    saveSettingsOnly(newSettings);
  }, [settings, saveSettingsOnly]);

  const handleReviewContextEnabledChange = useCallback((enabled: boolean) => {
    const newSettings = { ...settings, pr_review_context_enabled: enabled };
    setSettings(newSettings);
    saveSettingsOnly(newSettings);
  }, [settings, saveSettingsOnly]);

  const handleReviewContextBudgetPercentCommit = useCallback((percent: number) => {
    const newSettings = { ...settings, pr_review_context_budget_percent: percent };
    setSettings(newSettings);
    saveSettingsOnly(newSettings);
  }, [settings, saveSettingsOnly]);

  // Removing a legacy absolute cap is always an explicit action; moving the
  // slider never clears it.
  const handleRemoveLegacyReviewCap = useCallback(() => {
    const newSettings = { ...settings, pr_review_max_context_tokens: 0 };
    setSettings(newSettings);
    saveSettingsOnly(newSettings);
  }, [settings, saveSettingsOnly]);

  const handleSummarizationChange = useCallback((newSettings: SummarizationSettings, isPromptChange = false) => {
    setSummarizationSettings(newSettings);
    if (summarizationSaveTimeoutRef.current) clearTimeout(summarizationSaveTimeoutRef.current);
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);

    const performSave = async (settingsToSave: SummarizationSettings) => {
      if (summarizationSaveInProgressRef.current) {
        try {
          await Promise.race([
            summarizationSaveInProgressRef.current,
            new Promise((_, reject) => setTimeout(() => reject(new Error('Save operation timed out')), SAVE_WAIT_TIMEOUT))
          ]);
        } catch { /* Continue with save even if previous operation timed out */ }
      }
      if (pendingSummarizationSettingsRef.current && pendingSummarizationSettingsRef.current !== settingsToSave) return;
      if (!beginSave()) {
        pendingSummarizationSettingsRef.current = null;
        return;
      }
      const savePromise = (async () => {
        try {
          await updateSummarizationSettings(settingsToSave);
          setSaveStatus('saved');
          saveTimeoutRef.current = setTimeout(() => setSaveStatus('idle'), 3000);
        } catch (err) {
          const reconciledError = await reconcileSaveFailure(err);
          setSaveStatus('error');
          setGlobalError((reconciledError as Error).message || 'Failed to save summarization settings');
        } finally {
          summarizationSaveInProgressRef.current = null;
          pendingSummarizationSettingsRef.current = null;
        }
      })();
      summarizationSaveInProgressRef.current = savePromise;
      await savePromise;
    };

    pendingSummarizationSettingsRef.current = newSettings;
    if (isPromptChange) {
      summarizationSaveTimeoutRef.current = setTimeout(() => performSave(newSettings), PROMPT_DEBOUNCE_DELAY);
    } else {
      performSave(newSettings);
    }
  }, [beginSave, reconcileSaveFailure]);

  const handleSummarizationModelChange = useCallback((agentAlias: string) => {
    handleSummarizationChange({ ...summarizationSettings, agent_alias: agentAlias });
  }, [summarizationSettings, handleSummarizationChange]);

  const handleSummarizationFallbackModelChange = useCallback((agentAlias: string) => {
    handleSummarizationChange({ ...summarizationSettings, fallback_agent_alias: agentAlias });
  }, [summarizationSettings, handleSummarizationChange]);

  const handleDefaultAgentChange = useCallback((agentAlias: string) => {
    const newSettings = { ...settings, default_agent_alias: agentAlias };
    setSettings(newSettings);
    saveSettingsOnly(newSettings);
  }, [settings, saveSettingsOnly]);

  const handleReindexAll = useCallback(async (ignoreCooldown = false) => {
    setIsReindexing(true);
    setGlobalError(null);
    try {
      const result = await triggerReindexAll(ignoreCooldown);
      if (result.success) {
        const skippedCount = (result.repositoriesSkippedCooldown ?? 0) + (result.repositoriesSkippedAlreadyQueued ?? 0) + (result.repositoriesFailedClone ?? 0);
        if (result.repositoriesQueued === 0 && skippedCount > 0) {
          setGlobalError(buildReindexAllSkipMessage(result));
          setSaveStatus('error');
          return;
        }
        setSaveStatus('saved');
        if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = setTimeout(() => setSaveStatus('idle'), 3000);
      }
    } catch (err) {
      setGlobalError((err as Error).message || 'Failed to trigger reindexing');
      setSaveStatus('error');
    } finally {
      setIsReindexing(false);
    }
  }, []);

  return {
    loading, saveStatus, globalError, settings, prLabel, agents, catalogAgents,
    summarizationSettings, isReindexing, agentTankSettings,
    agentTankAvailable, agentTankUnavailableReason, agentTankCheckingStatus,
    setSettings, setPrLabel,
    triggerSettingsSave, handleModelSelectionChange, handleEscalationModelsChange, handleReviewPanelModelsChange, handleAgentRunSettingChange, handleReviewContextEnabledChange,
    handleReviewContextBudgetPercentCommit, handleRemoveLegacyReviewCap,
    handleSummarizationChange, handleSummarizationModelChange,
    handleSummarizationFallbackModelChange,
    handleDefaultAgentChange, handleReindexAll, handleAgentTankChange,
    handleDashboardSummaryChange, savePrLabelOnly,
    ...lists,
  };
}
