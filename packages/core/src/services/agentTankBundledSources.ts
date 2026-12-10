/**
 * Which enabled agents bundled Agent Tank inspects, where their credentials
 * live, and which image the Docker probe runs in.
 */

import { isManagedAgentConfigPath } from '@propr/shared';
import { readManagedAgentPin } from '../agents/managedAgentPin.js';
import logger from '../utils/logger.js';
import { loadAgents, resolveConfigPath, resolveCodexConfigPath } from '../config/configManager.js';
import { CONTAINER_CONFIG_PATHS } from '../agents/types.js';
import type { AgentConfig } from '../agents/types.js';
import { toAgentTankAgent } from './agentTankTypes.js';
import { credentialSourceIsUsable } from './agentTankBundledMounts.js';
import type { BundledAgentTankEntry } from './agentTankBundledConfig.js';
import type { ConfiguredAccounts } from './agentTankBundledLastKnown.js';

/**
 * Providers supported by the bundled Agent Tank image.
 */
const BUNDLED_SUPPORTED_TANK_AGENTS = new Set(['claude', 'codex', 'agy', 'opencode']);

const OPENCODE_CONTAINER_DATA_PATH = '/home/node/.local/share/opencode';

/** A generated config entry together with the bind source that feeds it. */
export interface BundledCredentialSource {
    /** The configured agent the credentials belong to (decides the runtime a remote probe uses). */
    agent: AgentConfig;
    /**
     * Credential directory as the *Docker daemon* sees it - the deployment's
     * host mapping, which is not necessarily a path in this process's
     * filesystem (see `credentialSourceIsUsable`).
     */
    hostPath: string;
    entry: BundledAgentTankEntry;
}

/**
 * Resolve the host path that holds this agent's credentials.
 *
 * Codex has its own resolver because its portable `~/.codex` default has to be
 * mapped through the launcher's host mapping rather than expanded against the
 * backend container's HOME. Reusing the agent runtime's own resolvers is what
 * guarantees bundled Agent Tank inspects exactly the credentials the agent
 * itself would use - not a lookalike directory.
 */
function inferOpenCodeDataPath(configPath: string): string | null {
    let end = configPath.length;
    while (end > 0 && configPath.charCodeAt(end - 1) === 47) end--;
    const normalized = configPath.slice(0, end);
    if (normalized.endsWith('/.config/opencode')) {
        return `${normalized.slice(0, -'/.config/opencode'.length)}/.local/share/opencode`;
    }
    return null;
}

function hostCredentialPath(agent: AgentConfig): string | undefined {
    try {
        if (agent.type === 'codex') {
            return resolveCodexConfigPath(agent.configPath);
        }
        if (agent.type === 'opencode') {
            const configuredHostDataPath = process.env.HOST_OPENCODE_DATA_DIR?.trim();
            if (configuredHostDataPath && !isManagedAgentConfigPath(agent.configPath)) {
                return configuredHostDataPath;
            }
            const resolvedConfig = resolveConfigPath(agent.configPath);
            return inferOpenCodeDataPath(resolvedConfig) ?? undefined;
        }
        return resolveConfigPath(agent.configPath);
    } catch (error) {
        logger.debug({ agentAlias: agent.alias, error: (error as Error).message },
            'Skipping agent for bundled Agent Tank: credential path is unavailable');
        return undefined;
    }
}

/**
 * Resolve the image to run Agent Tank in: the exact one the agent registry is
 * already using, so bundled Agent Tank always matches the CLI versions the
 * agents actually run with.
 */
export async function resolveAgentImage(): Promise<string> {
    try {
        const { AgentRegistry } = await import('../agents/AgentRegistry.js');
        const registry = AgentRegistry.getInstance();
        // Sidebar polling can run before the API has initialized its registry.
        // Wait for the configured runtime instead of probing an unrelated tag.
        await registry.ensureInitialized();
        const configured = registry.getAllAgents().find(agent => agent.config.dockerImage)?.config.dockerImage;
        if (configured) return configured;
    } catch (error) {
        logger.debug({ error: (error as Error).message },
            'Agent registry unavailable for bundled Agent Tank; using the bundled image name');
    }
    return readManagedAgentPin()?.image ?? 'propr/agent:latest';
}

/** Build the credential sources for every eligible enabled agent (`configured`: the agents to choose from). */
export async function collectBundledAgents(configured?: AgentConfig[]): Promise<BundledCredentialSource[]> {
    const agents = (configured ?? await loadAgents()).filter(agent => agent.enabled);
    const sources: BundledCredentialSource[] = [];
    const seen = new Set<string>();

    for (const agent of agents) {
        const provider = toAgentTankAgent(agent.type);
        if (!BUNDLED_SUPPORTED_TANK_AGENTS.has(provider)) continue;
        // Agent Tank tracks a provider, not a ProPR alias. If two aliases share a
        // provider we can only report one; the first enabled one wins, matching
        // how the sidebar already groups by provider. Which alias won is recorded
        // on the entry so an alias-specific reader cannot mistake this account's
        // usage for another account of the same provider.
        if (seen.has(provider)) continue;
        const hostPath = hostCredentialPath(agent);
        const containerConfigPath = agent.type === 'opencode'
            ? OPENCODE_CONTAINER_DATA_PATH
            : CONTAINER_CONFIG_PATHS[agent.type];
        if (!hostPath || !containerConfigPath) continue;
        if (!credentialSourceIsUsable(agent, hostPath)) continue;
        seen.add(provider);
        sources.push({
            agent,
            hostPath,
            entry: { provider, alias: agent.alias, configPath: containerConfigPath },
        });
    }

    return sources;
}

/**
 * The agent whose account a bundled probe inspects for `provider` (an Agent
 * Tank provider key such as `claude`): the first enabled eligible one, by the
 * same rule the probe uses (see {@link collectBundledAgents}). Undefined when
 * no enabled agent of that provider is eligible.
 */
export async function bundledProbeAgent(provider: string, configured?: AgentConfig[]): Promise<AgentConfig | undefined> {
    return (await collectBundledAgents(configured)).find(source => source.entry.provider === provider)?.agent;
}

/**
 * Which account each provider's usage row describes now: the alias a probe
 * would inspect, and every enabled alias of the provider. An enabled account
 * whose credentials are unreadable at the moment is still configured, so its
 * last measurement is kept; one removed or replaced is not.
 */
export async function configuredBundledAccounts(): Promise<ConfiguredAccounts> {
    const agents = await loadAgents();
    const enabled: Record<string, string[]> = {};
    for (const agent of agents) {
        if (!agent.enabled) continue;
        const provider = toAgentTankAgent(agent.type);
        if (BUNDLED_SUPPORTED_TANK_AGENTS.has(provider)) (enabled[provider] ??= []).push(agent.alias);
    }
    const selected = Object.fromEntries((await collectBundledAgents(agents))
        .map(source => [source.entry.provider, source.entry.alias]));
    return { selected, enabled };
}
