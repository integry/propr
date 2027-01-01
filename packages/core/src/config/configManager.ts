import {
    isConnectInlinePreviewPolicy, normalizeGitHubAttachmentPlanOverride,
    ROUTING_STATUS_REDIS_KEY,
    type GitHubAttachmentCapacity, type GitHubAttachmentPlanOverride,
    type ManagedPreviewStorageStatus,
    type ConnectInlinePreviewPolicy,
    type VisualPreviewOriginalCapability
} from '@propr/shared';
import { getIssueQueue } from '../queue/taskQueue.js';
import { createManagedPreviewStorageClient } from '../services/previewStorage/runtime.js';
import { loadGitHubAttachmentCapacity } from '../services/visualPreviewCapacityService.js';
import logger from '../utils/logger.js';
import { invalidateSettingsCache } from '../services/relevance/keywordExtractor.js';
import { getConfig, getConfigStrict, getConfigWithClient, saveConfig, type ConfigReadOptions } from './configStore.js';
import { loadInstanceAutoResolveMergeConflicts } from './mergeConflictSettings.js';
import type { Knex } from 'knex';
export {
    clearRemovedRepositoryIndexData,
    getRepositoriesIndexingStatus,
    getRepositoryIndexingStatus,
    type RepositoryIndexCleanupResult,
    type RepositoryIndexingProgress,
    type RepositoryIndexingStatus
} from './configManagerIndexing.js';

// --- Interfaces ---

export interface RepoToMonitor {
    id: string;              // UUID, required for uniqueness
    name: string;            // owner/repo
    enabled: boolean;
    /** Agent context reads: installation-wide (default), task only, or an explicit list. */
    contextRepositories?: 'all' | 'none' | string[];
    autoPlanOnIntake?: boolean;
    needsInputLabel?: string;
    autoFollowupOnFailedCi?: boolean; // Defaults to false for legacy configurations
    cancelCiDuringFollowup?: boolean; // Defaults to false; cancels obsolete PR validation while a follow-up implements
    // Exactly which validation workflows that option may cancel: workflow file
    // paths, file names, display names or numeric workflow IDs. Nothing is
    // cancelled while this is empty; eligibility is never inferred from a name.
    cancelCiDuringFollowupWorkflows?: string[];
    // Check runs (by name; `*` matches any text) that never block ProPR's
    // CI-driven automation: auto-merge, ultrafix continuation, failed-CI
    // follow-ups and the check status reviews see. GitHub still shows them.
    nonBlockingChecks?: string[];
    notificationsEnabled?: boolean; // Defaults to true; undefined (legacy configurations) reads as enabled
    // Repository-wide override of the instance `auto_resolve_merge_conflicts` default.
    // undefined/null inherits the instance default; never defaulted to false.
    autoResolveMergeConflicts?: boolean | null;
    autoUpdateCleanBranches?: boolean | null;
    visualPreview?: VisualPreviewSettings; // Defaults to disabled for legacy configurations
    // Without .propr/pr-template.md, append the repository's GitHub pull request
    // template to ProPR's summary and run block. Defaults to true; undefined reads as enabled.
    githubPrTemplateFallback?: boolean;
    // Automatic pull request assignment, repository-wide across branch entries.
    // Defaults to false; undefined (legacy configurations) reads as disabled.
    autoAssignPullRequests?: boolean;
    // GitHub login assigned instead of the issue author. null or undefined
    // means the issue author is assigned.
    autoAssignDefaultAssignee?: string | null;
    // Also request a GitHub review from the assigned user. Defaults to false.
    autoAssignRequestReview?: boolean;
    // Show the PR state as a leading emoji in the pull request title,
    // repository-wide across branch entries. Controls the title only; the
    // status block in the body is always written. Defaults to true.
    prTitleStatus?: boolean;
    alias?: string;          // Optional display name
    baseBranch?: string;     // Optional specific branch to monitor
    defaultBranch?: string;  // Optional repository default branch for demo metadata
}

export type VisualPreviewType = 'image' | 'video';

export interface VisualPreviewSettings {
    githubAttachmentPlan?: GitHubAttachmentPlanOverride;
    connectInlinePreview?: ConnectInlinePreviewPolicy;
    /** Computed at runtime; never trusted from stored settings. */
    githubAttachmentCapacity?: GitHubAttachmentCapacity;
    /** Trusted runtime capability supplied by managed storage; never persisted or accepted from repository settings. */
    originalEvidenceCapability?: VisualPreviewOriginalCapability;
    enabled: boolean;
    /** Types the agent captures on its own initiative. */
    types: VisualPreviewType[];
    /**
     * Types a user may still ask for explicitly in a run, beyond `types`. Computed at
     * runtime (a repository workflow can narrow it); never read from stored settings.
     * Undefined means every type.
     */
    requestableTypes?: VisualPreviewType[];
    instructions?: string;
}

export function normalizeStoredVisualPreviewSettings(value: unknown): VisualPreviewSettings {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { enabled: false, types: ['image'] };

    const candidate = value as Partial<VisualPreviewSettings>;
    const types = Array.isArray(candidate.types)
        ? [...new Set(candidate.types.filter((type): type is VisualPreviewType => type === 'image' || type === 'video'))]
        : [];
    const instructions = typeof candidate.instructions === 'string' && candidate.instructions.trim()
        ? candidate.instructions.trim()
        : undefined;

    return {
        enabled: candidate.enabled === true,
        ...(candidate.githubAttachmentPlan !== undefined ? { githubAttachmentPlan: normalizeGitHubAttachmentPlanOverride(candidate.githubAttachmentPlan) } : {}),
        ...(isConnectInlinePreviewPolicy(candidate.connectInlinePreview) ? { connectInlinePreview: candidate.connectInlinePreview } : {}),
        types: types.length > 0 ? types : ['image'],
        ...(instructions ? { instructions } : {})
    };
}

interface ConfigSettings {
    worker_concurrency?: number;
    analysis_model_fast?: string;
    planner_context_model?: string;
    planner_peer_review_enabled?: boolean;
    planner_peer_review_models?: string[];
    planner_peer_review_panel_size?: number;
    planner_peer_review_max_cycles?: number;
    planner_generation_model?: string;
    [key: string]: unknown;
}

function redactSettingsForLog(settings: ConfigSettings): ConfigSettings {
    const redacted: ConfigSettings = {};
    for (const [key, value] of Object.entries(settings)) {
        redacted[key] = /(api[_-]?key|token|secret|password|credential)/i.test(key) ? '[REDACTED]' : value;
    }
    return redacted;
}

// --- Legacy API compatibility for retired analysis follow-up settings ---

/**
 * Historical default retained for REST compatibility; it no longer affects execution.
 */
const DEFAULT_AUTO_FOLLOWUP_SCORE_THRESHOLD = 4;

/**
 * Loads the auto-followup score threshold from the database.
 * Falls back to default if the stored value is malformed or out of range.
 * @deprecated REST compatibility only; post-implementation analysis was removed.
 */
export async function loadAutoFollowupScoreThreshold(): Promise<number> {
    const threshold = await getConfig<number>('auto_followup_score_threshold', DEFAULT_AUTO_FOLLOWUP_SCORE_THRESHOLD);
    if (typeof threshold !== 'number' || isNaN(threshold) || threshold < 0 || threshold > 9) {
        logger.warn({ stored_value: threshold }, 'Invalid auto_followup_score_threshold in DB, using default');
        return DEFAULT_AUTO_FOLLOWUP_SCORE_THRESHOLD;
    }
    logger.debug({ auto_followup_score_threshold: threshold }, 'Successfully loaded auto-followup score threshold');
    return threshold;
}

/**
 * Saves the auto-followup score threshold to the database.
 * @deprecated REST compatibility only; this setting has no effect.
 * @param threshold - Value 0-9 (0 = disabled, 1-9 = threshold value)
 * @throws Error if threshold is not a valid integer in range 0-9
 */
export async function saveAutoFollowupScoreThreshold(threshold: number): Promise<boolean> {
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 9) {
        throw new Error('auto_followup_score_threshold must be an integer between 0 and 9');
    }
    await saveConfig('auto_followup_score_threshold', threshold);
    logger.info({ auto_followup_score_threshold: threshold }, 'Successfully saved auto-followup score threshold');
    return true;
}

export async function loadFollowupKeywords(): Promise<string[]> {
    const keywords = await getConfig<string[]>('followup_keywords', ['!propr']);
    logger.debug({ followup_keywords: keywords }, 'Successfully loaded followup keywords');
    return keywords;
}

export async function saveFollowupKeywords(keywords: string[]): Promise<boolean> {
    await saveConfig('followup_keywords', keywords);
    logger.info({ keywords }, 'Successfully saved followup keywords');
    return true;
}

export async function loadFollowupIgnoreKeywords(): Promise<string[]> {
    const keywords = await getConfig<string[]>('followup_ignore_keywords', []);
    logger.debug({ followup_ignore_keywords: keywords }, 'Successfully loaded followup ignore keywords');
    return keywords;
}

export async function saveFollowupIgnoreKeywords(keywords: string[]): Promise<boolean> {
    await saveConfig('followup_ignore_keywords', keywords);
    logger.info({ keywords }, 'Successfully saved followup ignore keywords');
    return true;
}

export async function loadMonitoredRepos(): Promise<string[]> {
    const rawRepos = await getConfig<RepoToMonitor[]>('repos_to_monitor', []);
    const repos = rawRepos.filter(r => r.enabled).map(r => r.name);
    logger.debug({ repos_to_monitor: repos, total_configured: rawRepos.length }, 'Successfully loaded enabled monitored repositories');
    return repos;
}

/** Agent launches must fail closed when repository access policy cannot be read. */
export async function loadMonitoredReposStrict(): Promise<RepoToMonitor[]> {
    return getConfigStrict<RepoToMonitor[]>('repos_to_monitor', []);
}

/**
 * Loads all monitored repos including disabled ones.
 * Returns the raw repo objects with enabled flags.
 */
export async function loadMonitoredReposRaw(options?: ConfigReadOptions, client?: Knex | Knex.Transaction): Promise<RepoToMonitor[]> {
    // Transactional callers must read the same persisted snapshot they will
    // mutate, not a separate connection or the process-local read cache.
    const rawRepos = client
        ? await getConfigWithClient<RepoToMonitor[]>('repos_to_monitor', [], client, true)
        : await getConfig<RepoToMonitor[]>('repos_to_monitor', [], options);
    logger.debug({ total_repos: rawRepos.length }, 'Successfully loaded all monitored repositories');
    return rawRepos;
}

/**
 * Resolve the branch-independent visual-preview policy for a repository.
 * Multiple branch entries may exist for one repository; an explicitly enabled
 * entry wins over disabled or legacy entries until the next synchronized save.
 */
export function resolveRepositoryVisualPreviewSettings(
    repos: readonly RepoToMonitor[],
    repository: string
): VisualPreviewSettings {
    const normalizedRepository = repository.trim().toLowerCase();
    if (!normalizedRepository) return { enabled: false, types: ['image'] };

    const matching = repos.filter(repo => repo.name.trim().toLowerCase() === normalizedRepository);
    const configured = matching.find(repo => normalizeStoredVisualPreviewSettings(repo.visualPreview).enabled)
        ?? matching.find(repo => repo.visualPreview !== undefined);
    return normalizeStoredVisualPreviewSettings(configured?.visualPreview);
}

export async function loadRepositoryVisualPreviewSettings(repository: string): Promise<VisualPreviewSettings> {
    try {
        const settings = resolveRepositoryVisualPreviewSettings(await loadMonitoredReposRaw(), repository);
        logger.info({ repository, enabled: settings.enabled, types: settings.types }, 'Loaded repository visual-preview settings');
        const [githubAttachmentCapacity, originalEvidenceCapability] = await Promise.all([
            loadGitHubAttachmentCapacity(settings.githubAttachmentPlan, repository),
            settings.enabled ? loadOriginalEvidenceCapability() : undefined
        ]);
        return {
            ...settings,
            githubAttachmentCapacity,
            ...(originalEvidenceCapability ? { originalEvidenceCapability } : {})
        };
    } catch (error) {
        logger.warn({ repository, error: (error as Error).message }, 'Failed to load visual-preview settings; treating previews as disabled');
        return { enabled: false, types: ['image'] };
    }
}

/**
 * The GitHub pull request template fallback is a repository-wide option: it is
 * off only when an entry for the repository explicitly disables it.
 */
export function resolveRepositoryGitHubPrTemplateFallback(repos: readonly RepoToMonitor[], repository: string): boolean {
    const normalizedRepository = repository.trim().toLowerCase();
    return !repos.some(repo => repo.name.trim().toLowerCase() === normalizedRepository && repo.githubPrTemplateFallback === false);
}

export async function loadRepositoryGitHubPrTemplateFallback(repository: string): Promise<boolean> {
    try {
        return resolveRepositoryGitHubPrTemplateFallback(await loadMonitoredReposRaw(), repository);
    } catch (error) {
        logger.warn({ repository, error: (error as Error).message }, 'Failed to load the GitHub pull request template fallback setting; using the default');
        return true;
    }
}

async function loadManagedPreviewStorageStatus(): Promise<ManagedPreviewStorageStatus> {
    const queue = await getIssueQueue();
    const client = createManagedPreviewStorageClient(async () => (await queue.getBackend().client).get(ROUTING_STATUS_REDIS_KEY));
    return client.getStatus();
}

export async function loadOriginalEvidenceCapability(
    loadStatus: () => Promise<ManagedPreviewStorageStatus> = loadManagedPreviewStorageStatus
): Promise<VisualPreviewOriginalCapability | undefined> {
    try {
        const status = await loadStatus();
        return status.state === 'enabled' && status.enabled && status.effective?.enabled
            ? {
                maxBytes: status.effective.maxObjectBytes,
                allowedContentTypes: [...status.effective.allowedContentTypes]
            }
            : undefined;
    } catch {
        return undefined;
    }
}

export async function saveMonitoredRepos(repos: RepoToMonitor[], client?: Knex | Knex.Transaction): Promise<boolean> {
    await saveConfig('repos_to_monitor', repos, client);
    logger.info({ repos }, 'Successfully saved monitored repositories');
    return true;
}

export function configuredGithubUserWhitelist(settings: Record<string, unknown>): string[] {
    const value = settings.github_user_whitelist;
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === 'string').map(entry => entry.trim()).filter(Boolean)
        : [];
}

export async function loadSettings(options?: ConfigReadOptions): Promise<ConfigSettings> {
    const settings = await getConfig<ConfigSettings>('settings', {}, options);
    logger.debug({ settings: redactSettingsForLog(settings) }, 'Successfully loaded settings');
    return settings;
}

export async function saveSettings(settings: ConfigSettings): Promise<boolean> {
    // Merge with existing settings to avoid overwriting unrelated keys
    const existing = await getConfigStrict<ConfigSettings>('settings', {});
    const merged = { ...existing, ...settings };

    await saveConfig('settings', merged);
    handleSettingsSaveSideEffects();
    logger.info({ settings: merged }, 'Successfully saved settings');
    return true;
}

export function handleSettingsSaveSideEffects(): void {
    invalidateSettingsCache();
}

export async function loadPrLabel(options?: ConfigReadOptions): Promise<string> {
    const label = await getConfig<string>('pr_label', 'propr', options);
    logger.debug({ pr_label: label }, 'Successfully loaded PR label');
    return label;
}

export async function savePrLabel(prLabel: string): Promise<boolean> {
    await saveConfig('pr_label', prLabel);
    logger.info({ pr_label: prLabel }, 'Successfully saved PR label');
    return true;
}

export async function loadAiPrimaryTag(options?: ConfigReadOptions): Promise<string> {
    const tag = await getConfig<string>('ai_primary_tag', 'AI', options);
    logger.debug({ ai_primary_tag: tag }, 'Successfully loaded AI primary tag');
    return tag;
}

export async function saveAiPrimaryTag(aiPrimaryTag: string): Promise<boolean> {
    await saveConfig('ai_primary_tag', aiPrimaryTag);
    logger.info({ ai_primary_tag: aiPrimaryTag }, 'Successfully saved AI primary tag');
    return true;
}

export async function loadPrimaryProcessingLabels(options?: ConfigReadOptions): Promise<string[]> {
    const configuredLabels = await getConfig<string[] | null>('primary_processing_labels', null, options);
    const labels = configuredLabels ?? [await loadAiPrimaryTag(options)];
    logger.debug({ primary_processing_labels: labels }, 'Successfully loaded primary processing labels');
    return labels;
}

export async function savePrimaryProcessingLabels(primaryLabels: string[] | string): Promise<boolean> {
    const labels = Array.isArray(primaryLabels) ? primaryLabels : primaryLabels.split(',').map(l => l.trim()).filter(l => l);
    await saveConfig('primary_processing_labels', labels);
    logger.info({ primary_processing_labels: labels }, 'Successfully saved primary processing labels');
    return true;
}

/**
 * Resolves the full set of labels that opt a pull request into ProPR automation.
 * Combines the primary processing labels, the PR label, and the AI primary tag
 * into a deduplicated list of non-empty strings.
 */
export async function loadValidTriggerLabels(options?: ConfigReadOptions): Promise<string[]> {
    const [primaryLabels, prLabel, aiPrimaryTag] = await Promise.all([
        loadPrimaryProcessingLabels(options),
        loadPrLabel(options),
        loadAiPrimaryTag(options),
    ]);

    const candidates = [...(Array.isArray(primaryLabels) ? primaryLabels : []), prLabel, aiPrimaryTag];
    const unique = new Set<string>();
    for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const trimmed = candidate.trim();
        if (trimmed) unique.add(trimmed);
    }
    return [...unique];
}

/**
 * Returns true when at least one of the given PR labels is a valid trigger label.
 * Matching is case-sensitive, mirroring how GitHub labels are compared elsewhere.
 * Accepts label objects (`{ name }`) or plain strings; null/undefined yields false.
 */
export async function hasValidTriggerLabel(labels: Array<{ name: string } | string> | null | undefined, options?: ConfigReadOptions): Promise<boolean> {
    if (!labels || !Array.isArray(labels) || labels.length === 0) return false;

    const labelNames = labels
        .map(label => (typeof label === 'string' ? label : label?.name))
        .filter((name): name is string => typeof name === 'string' && name.length > 0);
    if (labelNames.length === 0) return false;

    const triggerLabels = await loadValidTriggerLabels(options);
    return labelNames.some(name => triggerLabels.includes(name));
}

export {
    loadPrReviewModel, savePrReviewModel, loadPrReviewUsePanel, savePrReviewUsePanel,
    loadUltrafixEscalationSettings, type UltrafixEscalationSettings,
    loadUltrafixReviewPanelSize, saveUltrafixReviewPanelSize, loadUltrafixReviewModels, saveUltrafixReviewModels,
    loadUltrafixReviewExcludeAuthor, saveUltrafixReviewExcludeAuthor, loadUltrafixReviewPanelSettings,
    loadUltrafixRatingGoal, saveUltrafixRatingGoal, loadUltrafixMaxCycles, saveUltrafixMaxCycles,
    loadUltrafixPauseSeconds, saveUltrafixPauseSeconds,
    loadUltrafixStallLimit, saveUltrafixStallLimit, DEFAULT_ULTRAFIX_STALL_LIMIT,
    loadUltrafixValidation, saveUltrafixValidation,
    loadDefaultMaxCostUsd, saveDefaultMaxCostUsd,
    loadDefaultMaxPlanCostUsd, saveDefaultMaxPlanCostUsd,
    loadPlanUnattendedMaxIssues, savePlanUnattendedMaxIssues,
    DEFAULT_PLAN_UNATTENDED_MAX_ISSUES, MAX_PLAN_UNATTENDED_MAX_ISSUES,
    loadUltrafixCiWaitTimeoutMs, saveUltrafixCiWaitTimeoutMs, DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS
} from './configManagerUltrafix.js';

export {
    AGENT_WATCHDOG_SETTING_DEFINITIONS,
    DEFAULT_AGENT_STALL_TIMEOUT_MS,
    DEFAULT_AGENT_TOOL_STALL_TIMEOUT_MS,
    DEFAULT_AGENT_DEGENERATE_OUTPUT_LIMIT,
    loadAgentWatchdogOverrides,
    loadAgentWatchdogSettings,
    resolveAgentWatchdogEnvDefault,
    resolveAgentWatchdogSettings,
    saveAgentWatchdogSetting,
    type AgentWatchdogSettingKey
} from './configManagerAgentWatchdog.js';

export {
    loadModelReasoningLevel,
    saveModelReasoningLevel,
    normalizeModelReasoningLevel,
    resolveClaudeReasoningLevel,
    resolveCodexReasoningLevel,
    resolvePiReasoningLevel,
    resolveAgentModelReasoningLevel,
    validateModelReasoningLevel,
    resolveRuntimeModelReasoningLevel,
    assertReasoningLevelCliVersionSupported,
    getReasoningLevelCliVersionError,
    findReasoningLevelCliVersionWarnings,
    type ModelReasoningLevel,
    type ClaudeRuntimeReasoningLevel,
    type CodexRuntimeReasoningLevel,
    type PiThinkingLevel,
    type RuntimeReasoningLevel
} from './configManagerReasoning.js';

export { validatePrReviewModelValue, type PrReviewModelValidationResult } from './prReviewModelValidator.js';
export { getConfig, getConfigStrict, getConfigWithClient, saveConfig } from './configStore.js';
export {
    clearSummarizationCooldown,
    clearSummarizationPrimaryQuotaFailures,
    clearSummarizationRuntimeState,
    clearSummarizationRuntimeStateForSettingsChange,
    getSummarizationCooldown,
    loadSummarizationRuntimeState,
    loadSummarizationSettings,
    normalizeSummarizationBranch,
    promoteSummarizationFallbackIfNeeded,
    recordPrimarySummarizationQuotaFailure,
    recordPrimarySummarizationResponseFailure,
    recordSummarizationCooldown,
    saveSummarizationSettings,
    isSummarizationInvalidResponseError,
    type SummarizationCooldown,
    type SummarizationDegradationWarning,
    type SummarizationRuntimeState,
    type SummarizationSettings
} from './configManagerSummarization.js';
export {
    type CliVersionType,
    type AgentConfig,
    AgentConfigPathUnavailableError,
    DEFAULT_CONFIG_PATHS,
    assertCodexConfigPathAvailable,
    resolveCodexConfigPath,
    resolveConfigPath,
    resolveDefaultConfigPath,
    getDefaultConfigPath,
    loadAgents,
    loadEffectiveAgentBaseImages,
    saveAgents,
    migrateAgentConfigs,
    type AgentTankSettings,
    DEFAULT_AGENT_TANK_URL,
    normalizeAgentTankSettings,
    loadAgentTankSettings,
    saveAgentTankSettings
} from './configManagerAgents.js';

export { SYNTHETIC_AGENTS_CONFIG_KEY, loadSyntheticAgents, saveSyntheticAgents } from './configManagerSyntheticAgents.js';

// --- Auto Resolve Merge Conflicts ---

/**
 * Loads the auto_resolve_merge_conflicts setting from the database.
 * Returns false if the setting has not been explicitly set (backward-compatible default).
 */
export async function loadAutoResolveMergeConflicts(): Promise<boolean> {
    const value = await loadInstanceAutoResolveMergeConflicts();
    logger.debug({ auto_resolve_merge_conflicts: value }, 'Successfully loaded auto-resolve merge conflicts setting');
    return value;
}

/**
 * Saves the auto_resolve_merge_conflicts setting to the database.
 */
export async function saveAutoResolveMergeConflicts(enabled: boolean): Promise<boolean> {
    await saveConfig('auto_resolve_merge_conflicts', enabled);
    logger.info({ auto_resolve_merge_conflicts: enabled }, 'Successfully saved auto-resolve merge conflicts setting');
    return true;
}
export { loadAgentNetworkOverrides, loadInstanceNetworkPolicy, saveAgentNetworkSetting } from './configManagerAgentNetwork.js';

export {
    FOLLOWUP_REQUIRES_ASSIGNMENT_CONFIG_KEY,
    loadFollowupRequiresAssignment,
    saveFollowupRequiresAssignment,
} from './configManagerAssignment.js';

export * from './providerAccountGroups.js';
