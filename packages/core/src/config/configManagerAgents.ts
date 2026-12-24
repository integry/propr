import {
    agentTankModeFromLegacyEnabled,
    normalizeAgentTankMode,
    type AgentTankMode,
    type AgentType,
    type DotSubagentDefaults,
    type ReasoningLevel
} from '@propr/shared';
import logger from '../utils/logger.js';
import { getConfig, getConfigStrict, saveConfig, type ConfigReadOptions } from './configStore.js';
import { computeContentHash, generateAgentBundleImageTag, getAgentCliVersionMatrix } from '../agents/version/versionService.js';
import { effectiveAgentBaseImage } from '../agents/managedAgentPin.js';
import { projectStockDotAgent, STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY } from './stockDotAgent.js';
import { hasActiveDotOAuthRegistration } from '../agents/dot/dotOAuthRegistration.js';
import { readDotWorkerConfig, type DotWorkerConfig } from '../agents/dot/dotWorkerConfig.js';
import type { RepoToMonitor } from './configManager.js';
import { migrateAgentConfig } from './configManagerAgentMigrations.js';

export { migrateAgentConfig } from './configManagerAgentMigrations.js';
export {
    DEFAULT_CONFIG_PATHS, AgentConfigPathUnavailableError, resolveConfigPath, resolveCodexConfigPath, resolveDefaultConfigPath,
    assertCodexConfigPathAvailable,
} from './agentConfigPaths.js';
import { DEFAULT_CONFIG_PATHS, resolveConfigPath } from './agentConfigPaths.js';

/**
 * CLI version type - how the version is specified.
 */
export type CliVersionType = 'default' | 'tag' | 'specific' | 'custom';

/**
 * Configuration for a specific agent instance.
 * Stored in system_configs table under 'agents' key.
 */
export interface AgentConfig {
    id: string;
    type: AgentType;
    alias: string;
    enabled: boolean;
    dockerImage: string;
    configPath: string;
    supportedModels: string[];
    /** Built-in models already offered to this account, independent of its selections. */
    offeredCatalogModels?: string[];
    defaultModel?: string;
    dotSubagentDefaults?: DotSubagentDefaults;
    envVars?: Record<string, string>;
    modelCustomLabels?: Record<string, string>;
    /** Per-model reasoning levels. Values override the system setting for this agent/model. */
    modelReasoningLevels?: Record<string, ReasoningLevel>;
    cliVersionType?: CliVersionType;
    cliVersion?: string;
    cliVersionResolved?: string;
    /** Runner(s) the runs use (`docker`, `sprites`, or an ordered list of runner ids); unset follows PROPR_AGENT_RUNTIME. */
    runtime?: string | string[];
}

/**
 * Default config paths for different agent types.
 */
/**
 * Gets the default config path for a given agent type.
 */
export function getDefaultConfigPath(agentType: AgentConfig['type']): string {
    return resolveConfigPath(DEFAULT_CONFIG_PATHS[agentType]);
}

/**
 * Loads agent configurations from the database.
 * Returns an empty array if no agents are configured.
 */
export async function loadAgents(options?: ConfigReadOptions & { requireDotRegistrationRead?: boolean }): Promise<AgentConfig[]> {
    const agents = await getConfig<AgentConfig[]>('agents', [], options);
    logger.info({ agentCount: agents.length }, 'Successfully loaded agents configuration');
    if (agents.some(agent => agent.type === 'dot')) return agents;
    const workers = readDotWorkerConfig();
    const oauthRegistered = await hasActiveDotOAuthRegistration(undefined, { strict: options?.requireDotRegistrationRead });
    if (workers.length === 0 && !oauthRegistered) return agents;
    const repos = await getConfig<RepoToMonitor[]>('repos_to_monitor', [], options);
    if (!Array.isArray(repos)) return agents;
    const stockDefaults = await getConfig<unknown>(STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY, null, options);
    return projectStockDotAgent(agents, repos, workers, { storedDefaults: stockDefaults, oauthRegistered });
}

export type DotWorkerSetupStatus = 'configured' | 'worker_not_configured' | 'repository_not_configured' | 'unavailable';

/** Internal registration scope. Consumer-facing status must not serialize worker identities or digests. */
export interface EligibleDotWorker { worker: DotWorkerConfig; repositories: readonly string[] }

export async function getDotWorkerSetupSnapshot(): Promise<{ status: DotWorkerSetupStatus; eligible: EligibleDotWorker[] }> {
    const workers = readDotWorkerConfig();
    if (workers.length === 0) return { status: 'worker_not_configured', eligible: [] };
    try {
        const repos = await getConfigStrict<RepoToMonitor[]>('repos_to_monitor', []);
        if (!Array.isArray(repos)) return { status: 'unavailable', eligible: [] };
        const monitored = new Set(repos.flatMap(repo => repo?.enabled === true && typeof repo.name === 'string' ? [repo.name.toLowerCase()] : []));
        const eligible = workers.map(worker => ({ worker, repositories: worker.repositories.filter(repo => monitored.has(repo)) }))
            .filter(entry => entry.repositories.length > 0);
        return { status: eligible.length > 0 ? 'configured' : 'repository_not_configured', eligible };
    } catch {
        return { status: 'unavailable', eligible: [] };
    }
}

/** Registration and repository setup, never a live connection or a provider check. */
export async function getDotWorkerSetupStatus(): Promise<DotWorkerSetupStatus> {
    return (await getDotWorkerSetupSnapshot()).status;
}

/** Instance readiness needs a worker authorized for at least one monitored repository. */
export async function hasConfiguredDotWorkerRepository(): Promise<boolean> {
    if (await getDotWorkerSetupStatus() === 'configured') return true;
    if (!await hasActiveDotOAuthRegistration()) return false;
    const repos = await getConfigStrict<RepoToMonitor[]>('repos_to_monitor', []).catch(() => []);
    return Array.isArray(repos) && repos.some(repo => repo?.enabled === true && typeof repo.name === 'string');
}

/**
 * Computes the unified agent base image(s) the registry will actually run.
 *
 * Saved agent configs may carry a stale dockerImage (the registry recomputes
 * and rewrites the bundle tag on every refresh), so runtime package
 * validation and builds must target the freshly computed tag rather than the
 * persisted values.
 */
export async function loadEffectiveAgentBaseImages(): Promise<string[]> {
    const agents = await getConfig<AgentConfig[]>('agents', []);
    if (agents.length === 0 && process.env.AGENT_DOCKER_IMAGE) {
        // With no configured agents the registry registers the default agent
        // on AGENT_DOCKER_IMAGE when set.
        return [process.env.AGENT_DOCKER_IMAGE];
    }
    // A published Desktop runtime runs its managed pin for a matching matrix.
    return [effectiveAgentBaseImage(agents)];
}

/**
 * Saves agent configurations to the database.
 */
export async function saveAgents(agents: AgentConfig[]): Promise<boolean> {
    await saveConfig('agents', agents);
    logger.info({ agentCount: agents.length }, 'Successfully saved agents configuration');
    return true;
}

export async function migrateAgentConfigs(): Promise<boolean> {
    try {
        // Keep the catalog store out of callers that only need settings
        // helpers, such as Agent Tank settings migration.
        const { hasInstalledModelCatalog } = await import('./modelCatalogStore.js');
        const preserveUnlisted = await hasInstalledModelCatalog();
        const agents = await getConfigStrict<AgentConfig[]>('agents', []);
        let migrated = false;

        for (const agent of agents) {
            migrated = migrateAgentConfig(agent, preserveUnlisted) || migrated;
        }

        const bundleImage = generateAgentBundleImageTag(getAgentCliVersionMatrix(agents), computeContentHash());
        for (const agent of agents) {
            if (agent.type !== 'dot' && agent.dockerImage !== bundleImage) {
                agent.dockerImage = bundleImage;
                migrated = true;
            }
        }

        if (migrated) {
            await saveAgents(agents);
            logger.info({ agentCount: agents.length }, 'Agent configuration migration completed');
        }

        return migrated;
    } catch (error) {
        const err = error as Error;
        logger.error({ error: err.message }, 'Failed to migrate agent configurations');
        return false;
    }
}

/**
 * Settings for Agent Tank integration (LLM usage monitoring).
 */
export interface AgentTankSettings {
    /** Authoritative integration mode. */
    mode: AgentTankMode;
    /**
     * Derived convenience flag (`mode !== 'disabled'`).
     *
     * Kept so the existing `settings.enabled` call sites keep working without a
     * sweeping refactor. Treat it as read-only: `mode` is the source of truth,
     * and `saveAgentTankSettings` ignores whatever is passed here.
     */
    enabled: boolean;
    /** Only meaningful in `external` mode. */
    url: string;
}

export const DEFAULT_AGENT_TANK_URL = 'http://0.0.0.0:3456';

/**
 * Accepts both the current `{ mode, url }` shape and the legacy
 * `{ enabled, url }` shape written before bundled mode existed.
 */
export function normalizeAgentTankSettings(raw: unknown): AgentTankSettings {
    const record = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
    const mode = 'mode' in record
        ? normalizeAgentTankMode(record.mode)
        // No `mode` key at all means this record predates the feature (or is
        // empty). Derive from the legacy boolean when present.
        : ('enabled' in record
            ? agentTankModeFromLegacyEnabled(record.enabled)
            : 'disabled');
    const url = typeof record.url === 'string' && record.url.trim()
        ? record.url.trim()
        : DEFAULT_AGENT_TANK_URL;
    return { mode, enabled: mode !== 'disabled', url };
}

/**
 * Loads Agent Tank settings from the database.
 */
export async function loadAgentTankSettings(options?: ConfigReadOptions): Promise<AgentTankSettings> {
    // Read as `unknown`: the persisted value may be the legacy shape, and the
    // normalizer is what guarantees callers only ever see the current one.
    const raw = await getConfig<unknown>('agent_tank', {}, options);
    const settings = normalizeAgentTankSettings(raw);
    logger.info({ agentTank: { mode: settings.mode } }, 'Successfully loaded Agent Tank settings');
    return settings;
}

/**
 * Saves Agent Tank settings to the database.
 */
export async function saveAgentTankSettings(
    settings: Pick<AgentTankSettings, 'mode'> & Partial<AgentTankSettings>
): Promise<boolean> {
    // Persist the canonical shape only. `enabled` is intentionally written too,
    // so that a rollback to an older build still reads a sane boolean instead of
    // defaulting Agent Tank on/off arbitrarily.
    const mode = normalizeAgentTankMode(settings.mode);
    const persisted = { mode, enabled: mode !== 'disabled', url: settings.url || DEFAULT_AGENT_TANK_URL };
    await saveConfig('agent_tank', persisted);
    logger.info({ agentTank: { mode } }, 'Successfully saved Agent Tank settings');
    return true;
}
