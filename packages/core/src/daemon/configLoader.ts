import { getGithubUserWhitelist, isGitHubLogin, parseMaxProviderReplacements } from '@propr/shared';
import logger from '../utils/logger.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { loadMonitoredRepos, loadMonitoredReposRaw, loadAiPrimaryTag, loadPrimaryProcessingLabels, loadFollowupKeywords, configuredGithubUserWhitelist } from '../config/configManager.js';
import { db } from '../db/connection.js';
import { AGENT_WATCHDOG_SETTING_DEFINITIONS, resolveAgentWatchdogEnvDefault } from '../config/agentWatchdogSettings.js';
import { resolveInstanceNetworkPolicyEnvDefault } from '../network/networkPolicy.js';
import { normalizeAgentTankSettings } from '../config/configManagerAgents.js';
import { getConfigStrict, getConfigWithClient, saveConfig } from '../config/configStore.js';
import { invalidateSettingsCache } from '../services/relevance/keywordExtractor.js';
import { loadAgentRunnerDefinitions } from '../agents/runtime/agentRunnerStore.js';
import type { RepositoryFilter } from '../webhook/webhookHandler.js';
import type { Knex } from 'knex';

let aiPrimaryTag = 'AI';
let primaryProcessingLabels = ['AI'];
let followupKeywords: string[] = [];
let monitoredRepos: string[] = [];
let userWhitelist: string[] = [];
let botUsername: string | undefined;
let botUsernameVerified = false;
let warnedAboutRemovedEnvironmentSettings = false;

const removedEnvironmentSettings = {
    GITHUB_REPOS_TO_MONITOR: 'propr repo add or Repositories',
    AI_PRIMARY_TAG: 'propr setting update ai-primary-tag',
    PRIMARY_PROCESSING_LABELS: 'Settings → Workflow & PR rules',
    PR_LABEL: 'Settings → Workflow & PR rules',
    PR_FOLLOWUP_TRIGGER_KEYWORDS: 'Settings → Workflow & PR rules',
    GITHUB_BOT_USERNAME: 'the GitHub App identity detected from the installation',
    CANCEL_CI_FOLLOWUP_WORKFLOWS: 'Repositories → Automation',
    ANALYSIS_MODEL_FAST: 'Settings → AI models & reasoning',
    PLANNER_CONTEXT_MODEL: 'Settings → AI models & reasoning',
    PLANNER_GENERATION_MODEL: 'Settings → AI models & reasoning',
};

export function warnAboutRemovedEnvironmentSettings(environment: NodeJS.ProcessEnv = process.env): void {
    for (const [variable, replacement] of Object.entries(removedEnvironmentSettings)) {
        if (environment[variable] !== undefined) {
            logger.warn({ variable }, `${variable} is no longer used. Use ${replacement}.`);
        }
    }
}

export function getRepos(): string[] {
    return monitoredRepos;
}

export const normalizeMonitoredRepositoryName = (repository: string): string => repository.trim().toLowerCase();

export function isMonitoredRepository(repository: string, repos: readonly string[] = monitoredRepos): boolean {
    const normalizedRepository = normalizeMonitoredRepositoryName(repository);
    return normalizedRepository.length > 0
        && repos.some(configured => normalizeMonitoredRepositoryName(configured) === normalizedRepository);
}

/**
 * The webhook repository filter over the live monitored set. It also lists the
 * names it accepts, normalized exactly as isMonitoredRepository compares them,
 * so the routing relay's delivery-interest declaration cannot drift from it.
 */
export const monitoredRepositoryFilter: RepositoryFilter = Object.assign(
    (repository: string) => isMonitoredRepository(repository),
    { monitoredRepositories: () => monitoredRepos.map(normalizeMonitoredRepositoryName).filter(name => name.length > 0) },
);

/**
 * Returns whether automatic failed-CI follow-up is enabled for a repository.
 * Missing or malformed options are treated as disabled so legacy repository
 * configurations cannot opt into autonomous follow-up work after an upgrade.
 */
export async function isAutoCiFollowupEnabledForRepository(
    owner: string,
    repo: string,
    loadConfiguredRepos: typeof loadMonitoredReposRaw = loadMonitoredReposRaw,
): Promise<boolean> {
    return isRepositoryOptionEnabled({ owner, repo, option: 'autoFollowupOnFailedCi', description: 'automatic CI follow-up' }, loadConfiguredRepos);
}

export async function isAutoUltrafixOnOpenEnabledForRepository(
    owner: string,
    repo: string,
    loadConfiguredRepos: typeof loadMonitoredReposRaw = loadMonitoredReposRaw,
): Promise<boolean> {
    return isRepositoryOptionEnabled({ owner, repo, option: 'autoUltrafixOnOpen', description: 'automatic Ultrafix' }, loadConfiguredRepos);
}

/**
 * Returns whether obsolete pull request validation may be cancelled while a
 * follow-up implementation runs for a repository. Defaults to disabled so CI
 * behaviour never changes for a repository that did not opt in.
 */
export async function isCancelCiDuringFollowupEnabledForRepository(
    owner: string,
    repo: string,
    loadConfiguredRepos: typeof loadMonitoredReposRaw = loadMonitoredReposRaw,
): Promise<boolean> {
    return isRepositoryOptionEnabled({ owner, repo, option: 'cancelCiDuringFollowup', description: 'follow-up CI cancellation' }, loadConfiguredRepos);
}

/**
 * Check runs that never block automation for a repository (see
 * RepoToMonitor.nonBlockingChecks). Branch-specific entries share a repository
 * name, so every entry's list counts. An unreadable configuration yields none:
 * every check keeps blocking until it can be read.
 */
export async function getNonBlockingChecksForRepository(
    owner: string,
    repo: string,
    loadConfiguredRepos: typeof loadMonitoredReposRaw = loadMonitoredReposRaw,
): Promise<string[]> {
    const repository = `${owner.trim()}/${repo.trim()}`.toLowerCase();
    try {
        const patterns: string[] = [];
        for (const candidate of await loadConfiguredRepos()) {
            if (candidate.name.trim().toLowerCase() !== repository) continue;
            for (const entry of candidate.nonBlockingChecks ?? []) {
                const pattern = String(entry ?? '').trim();
                if (pattern && !patterns.some(existing => existing.toLowerCase() === pattern.toLowerCase())) patterns.push(pattern);
            }
        }
        return patterns;
    } catch (error) {
        logger.warn({ repository, error: (error as Error).message }, 'Failed to load non-blocking checks; every check keeps blocking');
        return [];
    }
}

/**
 * The validation workflows an operator selected for a repository, which are the
 * only workflows follow-up CI cancellation may ever cancel. Branch-specific
 * entries share a repository name, so every entry's selection counts.
 *
 * Returns null when the selection could not be read, so the caller skips
 * cancellation until the configuration is readable.
 */
export async function getCancelCiDuringFollowupWorkflowsForRepository(
    owner: string,
    repo: string,
    loadConfiguredRepos: typeof loadMonitoredReposRaw = loadMonitoredReposRaw,
): Promise<string[] | null> {
    const repository = `${owner.trim()}/${repo.trim()}`.toLowerCase();
    if (repository === '/') return null;

    try {
        const configuredRepos = await loadConfiguredRepos();
        const selected: string[] = [];
        for (const candidate of configuredRepos) {
            if (candidate.name.trim().toLowerCase() !== repository) continue;
            for (const workflow of candidate.cancelCiDuringFollowupWorkflows ?? []) {
                const normalized = String(workflow ?? '').trim();
                if (normalized && !selected.some(entry => entry.toLowerCase() === normalized.toLowerCase())) {
                    selected.push(normalized);
                }
            }
        }
        return selected;
    } catch (error) {
        const err = error as Error;
        logger.warn({ repository, error: err.message },
            'Failed to load the follow-up CI cancellation workflow selection; cancelling nothing until it can be read');
        return null;
    }
}

/** The effective automatic pull request assignment settings for a repository. */
export interface RepositoryAutoAssignment {
    enabled: boolean;
    /** GitHub login assigned instead of the issue author; null assigns the issue author. */
    defaultAssignee: string | null;
    requestReview: boolean;
}

const DISABLED_AUTO_ASSIGNMENT: RepositoryAutoAssignment = { enabled: false, defaultAssignee: null, requestReview: false };

/**
 * Automatic pull request assignment for a repository. The options are
 * repository-wide: branch-specific entries share a repository name, a boolean
 * option is on when any entry opts in, and the first valid default assignee
 * wins. Missing or malformed options read as disabled, and an unreadable
 * configuration fails closed so nobody is assigned on a guess.
 */
export async function resolveRepositoryAutoAssignment(
    owner: string,
    repo: string,
    loadConfiguredRepos: typeof loadMonitoredReposRaw = loadMonitoredReposRaw,
): Promise<RepositoryAutoAssignment> {
    const repository = `${owner.trim()}/${repo.trim()}`.toLowerCase();
    if (repository === '/') return { ...DISABLED_AUTO_ASSIGNMENT };

    try {
        const entries = (await loadConfiguredRepos()).filter(candidate => candidate.name.trim().toLowerCase() === repository);
        let defaultAssignee: string | null = null;
        for (const entry of entries) {
            const login = typeof entry.autoAssignDefaultAssignee === 'string' ? entry.autoAssignDefaultAssignee.trim().replace(/^@/, '') : '';
            if (login && isGitHubLogin(login)) {
                defaultAssignee = login;
                break;
            }
        }
        return {
            enabled: entries.some(entry => entry.autoAssignPullRequests === true),
            defaultAssignee,
            requestReview: entries.some(entry => entry.autoAssignRequestReview === true),
        };
    } catch (error) {
        const err = error as Error;
        logger.warn({ repository, error: err.message }, 'Failed to load automatic pull request assignment configuration; treating it as disabled');
        return { ...DISABLED_AUTO_ASSIGNMENT };
    }
}

async function isRepositoryOptionEnabled(
    params: {
        owner: string;
        repo: string;
        option: 'autoUltrafixOnOpen' | 'autoFollowupOnFailedCi' | 'cancelCiDuringFollowup';
        description: string;
    },
    loadConfiguredRepos: typeof loadMonitoredReposRaw,
): Promise<boolean> {
    const { owner, repo, option, description } = params;
    const repository = `${owner.trim()}/${repo.trim()}`.toLowerCase();
    if (repository === '/') return false;

    try {
        const configuredRepos = await loadConfiguredRepos(option === 'autoUltrafixOnOpen' ? { fresh: true } : undefined);
        // Branch-specific entries can share a repository name. Treat the option
        // as enabled when any matching entry explicitly opts in so the result is
        // independent of configuration order while the UI keeps those entries
        // synchronized on subsequent writes.
        return configuredRepos.some(candidate =>
            candidate.name.trim().toLowerCase() === repository
            && (option !== 'autoUltrafixOnOpen' || candidate.enabled === true)
            && candidate[option] === true
        );
    } catch (error) {
        const err = error as Error;
        logger.warn({ repository, error: err.message }, `Failed to load ${description} repository configuration; treating it as disabled`);
        return false;
    }
}

export function getAiPrimaryTag(): string {
    return aiPrimaryTag;
}

export function getPrimaryProcessingLabels(): string[] {
    return primaryProcessingLabels;
}

export function getFollowupKeywords(): string[] {
    return followupKeywords;
}

export function getUserWhitelist(): string[] {
    return userWhitelist;
}

export function getBotUsername(): string | undefined {
    return botUsername;
}

const VIEWER_LOGIN_QUERY = 'query { viewer { login } }';

interface BotIdentityClient {
    request(route: string, parameters?: Record<string, unknown>): Promise<{ data: unknown }>;
}

function extractAppSlug(data: unknown): string | undefined {
    const slug = (data as { slug?: unknown } | null | undefined)?.slug;
    return typeof slug === 'string' && slug.trim() ? slug.trim() : undefined;
}

function extractViewerLogin(data: unknown): string | undefined {
    const login = (data as { data?: { viewer?: { login?: unknown } } } | null | undefined)?.data?.viewer?.login;
    return typeof login === 'string' && login.trim() ? login.trim() : undefined;
}

/**
 * Resolve the authenticated GitHub App's bot login.
 *
 * GitHub's REST API has no `GET /installation` endpoint (it returns 404).
 * - Own-App auth (`@octokit/auth-app`) signs `GET /app` with an App JWT and returns `{ slug }`.
 * - Relay / installation-token auth has no App JWT (`GET /app` returns 403/401), so fall back to
 *   GraphQL `query { viewer { login } }`, which accepts an installation token and returns `<slug>[bot]`.
 */
export async function resolveInstallationBotUsername(octokit: BotIdentityClient): Promise<string> {
    let appError: unknown;
    try {
        const { data } = await octokit.request('GET /app');
        const slug = extractAppSlug(data);
        if (slug) return `${slug}[bot]`;
    } catch (error) {
        appError = error;
    }

    try {
        const { data } = await octokit.request('POST /graphql', { query: VIEWER_LOGIN_QUERY });
        const login = extractViewerLogin(data);
        if (login) return login;
    } catch (graphqlError) {
        if (appError) {
            throw new Error(
                `Failed to detect GitHub App identity via GET /app (${(appError as Error).message}) and GraphQL viewer (${(graphqlError as Error).message})`,
            );
        }
        throw graphqlError;
    }

    throw new Error('GitHub did not report the authenticated App identity');
}

async function detectInstallationBotUsername(): Promise<string> {
    const octokit = await getAuthenticatedOctokit();
    botUsername = await resolveInstallationBotUsername(octokit);
    botUsernameVerified = true;
    logger.info({ botUsername }, 'Auto-detected bot username');
    return botUsername;
}

export async function detectBotUsername(): Promise<string> {
    if (botUsername) return botUsername;

    try {
        return await detectInstallationBotUsername();
    } catch (error) {
        const err = error as Error;
        logger.warn({ error: err.message }, 'Failed to auto-detect bot username, will use default');
        botUsername = 'propr-dev[bot]';
        return botUsername;
    }
}

/**
 * ProPR's bot login as reported by GitHub, with stricter checks than
 * `detectBotUsername` falls back to. Decisions about what ProPR owns need the real
 * identity: when only the fallback is cached, detection is retried, and a failure
 * throws instead of guessing.
 */
export async function detectVerifiedBotUsername(): Promise<string> {
    if (botUsername && botUsernameVerified) return botUsername;
    return detectInstallationBotUsername();
}

export async function loadReposFromConfig(): Promise<void> {
    try {
        monitoredRepos = await loadMonitoredRepos();
    } catch (error) {
        monitoredRepos = [];
        logger.error({ error: (error as Error).message }, 'Failed to load monitored repositories from persisted configuration');
    }
}

async function bootstrapInstanceSettings(): Promise<void> {
    const allowlist = getGithubUserWhitelist();
    const maxReplacements = parseMaxProviderReplacements(process.env.MAX_PROVIDER_REPLACEMENTS);
    if (allowlist.length === 0 && maxReplacements === null) return;

    const key = 'settings';
    const config = () => db('system_configs').where({ key });
    // Compare and swap so simultaneous service startup or a Settings write
    // cannot overwrite a configured allowlist or other settings.
    for (;;) {
        const row = await config().first('value');
        const stored = row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) ?? {} : {};
        const missing = {
            ...(allowlist.length > 0 && !Array.isArray(stored.github_user_whitelist) && { github_user_whitelist: allowlist }),
            ...(maxReplacements !== null && parseMaxProviderReplacements(stored.max_provider_replacements) === null
                && { max_provider_replacements: maxReplacements }),
        };
        if (Object.keys(missing).length === 0) return;
        const value = JSON.stringify({ ...stored, ...missing });
        if (!row) {
            await db('system_configs').insert({ key, value, updated_at: db.fn.now(), created_at: db.fn.now() }).onConflict('key').ignore();
        } else if (await config().where('value', row.value).update({ value, updated_at: db.fn.now() })) {
            return;
        }
    }
}

async function importAgentTankDefaults(trx: Knex.Transaction, env: { mode?: string; url?: string }): Promise<void> {
    const key = 'agent_tank';
    const raw = await getConfigWithClient<unknown>(key, null, trx, true).catch((error: unknown) => {
        // Unparseable JSON previously fell back to the environment too.
        if (error instanceof SyntaxError) return null;
        throw error;
    });
    const defaults = normalizeAgentTankSettings(env);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        await saveConfig(key, defaults, trx);
        return;
    }

    const saved = raw as Record<string, unknown>;
    const missing = {
        ...(env.mode && !('mode' in saved) && !('enabled' in saved) && { mode: defaults.mode, enabled: defaults.enabled }),
        ...(env.url && (typeof saved.url !== 'string' || !saved.url.trim()) && { url: defaults.url }),
    };
    if (Object.keys(missing).length > 0) await saveConfig(key, { ...saved, ...missing }, trx);
}

/** Import legacy environment defaults into the database once per setting. */
export async function bootstrapEnvironmentSettings(): Promise<void> {
    if (!warnedAboutRemovedEnvironmentSettings) {
        warnAboutRemovedEnvironmentSettings();
        warnedAboutRemovedEnvironmentSettings = true;
    }
    await bootstrapInstanceSettings();
    const env = process.env;
    const network = resolveInstanceNetworkPolicyEnvDefault(env);
    const entries: Record<string, unknown> = {
        ...(env.AGENT_NETWORK_MODE !== undefined && { agent_network_mode: network.mode }),
        ...(env.AGENT_NETWORK_MODE_ENFORCED !== undefined && { agent_network_mode_enforced: network.enforced }),
        ...(env.AGENT_NETWORK_ALLOW !== undefined && { agent_network_allow: network.allow }),
        ...(env.AGENT_NETWORK_IGNORE_REPOSITORY_ALLOW !== undefined && { agent_network_ignore_repository_allow: network.ignoreRepositoryAllow }),
    };

    for (const definition of AGENT_WATCHDOG_SETTING_DEFINITIONS) {
        if (env[definition.env]?.trim()) entries[definition.key] = resolveAgentWatchdogEnvDefault(definition, env);
    }
    const ciWait = Number(env.ULTRAFIX_CI_WAIT_TIMEOUT_MS);
    if (Number.isSafeInteger(ciWait) && ciWait > 0) entries.ultrafix_ci_wait_timeout_ms = ciWait;

    const agentTankEnv = { mode: env.AGENT_TANK_MODE?.trim(), url: env.AGENT_TANK_URL?.trim() };
    const keys = Object.keys(entries);
    if (agentTankEnv.mode || agentTankEnv.url) keys.push('agent_tank');
    if (keys.length > 0) {
        await db.transaction(async trx => {
            const now = trx.fn.now();
            const prefix = 'environment_default_imported:';
            const imported = await trx('system_configs')
                .insert(keys.map(key => ({
                    key: prefix + key, value: 'true', updated_at: now, created_at: now,
                }))).onConflict('key').ignore().returning('key');
            // The marker insert acquires SQLite's write lock before reading the
            // Agent Tank record, so settings edits cannot interleave with the merge.
            const importedKeys = imported.map(row => row.key.slice(prefix.length));
            if (importedKeys.includes('agent_tank')) await importAgentTankDefaults(trx, agentTankEnv);

            const otherKeys = importedKeys.filter(key => key !== 'agent_tank');
            if (otherKeys.length === 0) return;
            // A legacy null override meant "use the environment". Import that
            // effective value once, then honor any later reset to the built-in default.
            await trx('system_configs').insert(otherKeys.map(key => ({
                key, value: JSON.stringify(entries[key]), updated_at: now, created_at: now,
            }))).onConflict('key').merge(['value', 'updated_at']).where('system_configs.value', 'null');
        });
    }
}

export async function loadSettingsFromConfig(): Promise<void> {
    invalidateSettingsCache();
    const settings = await getConfigStrict<Record<string, unknown>>('settings', {}) ?? {};
    userWhitelist = configuredGithubUserWhitelist(settings);
    followupKeywords = await loadFollowupKeywords();
}

export async function loadAiPrimaryTagFromConfig(): Promise<void> {
    aiPrimaryTag = await loadAiPrimaryTag();
}

export async function loadPrimaryProcessingLabelsFromConfig(): Promise<void> {
    primaryProcessingLabels = await loadPrimaryProcessingLabels();
}

export async function loadAllConfigs(): Promise<void> {
    await bootstrapEnvironmentSettings();
    await reloadConfigs();
    await detectBotUsername();
}

export async function reloadConfigs(): Promise<void> {
    await Promise.all([
        loadReposFromConfig(),
        loadSettingsFromConfig(),
        loadAiPrimaryTagFromConfig(),
        loadPrimaryProcessingLabelsFromConfig(),
        // Runner definitions live with the instance settings; a failed read keeps the loaded ones.
        loadAgentRunnerDefinitions(),
    ]);
}
