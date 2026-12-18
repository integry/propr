import { DOT_MODEL_ID, normalizeDotSubagentDefaults, type DotSubagentDefaults } from '@propr/shared';
import { readDotWorkerConfig, type DotWorkerConfig } from '../agents/dot/dotWorkerConfig.js';
import type { AgentConfig } from './configManagerAgents.js';

export const STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY = 'stock_dot_subagent_defaults';
export const STOCK_DOT_AGENT_ID = '5244c1cc-c74c-5f9e-81d0-ad76ba8e2794';

// The registry sees the objects returned by loadAgents directly. Provenance
// is process-local and cannot be supplied by a saved or client-sent config.
const projectedStockAgents = new WeakSet<AgentConfig>();

export function isProjectedStockDotAgent(agent: AgentConfig): boolean {
    return projectedStockAgents.has(agent);
}

export function isStockDotAgent(agent: Pick<AgentConfig, 'id' | 'type'>): boolean {
    return agent.type === 'dot' && agent.id === STOCK_DOT_AGENT_ID;
}

function stockAlias(agents: AgentConfig[]): string {
    const aliases = new Set(agents.map(agent => agent.alias));
    let alias = 'dot';
    for (let suffix = 2; aliases.has(alias); suffix++) alias = `dot-${suffix}`;
    return alias;
}

/** Saving an unchanged Settings page must not turn a generated entry into explicit config. */
export function omitUnmodifiedStockDotAgent(
    agents: AgentConfig[],
    previousAgents: AgentConfig[],
    isReferenced: (alias: string) => boolean = () => false,
): AgentConfig[] {
    // The projected alias can change if this save removes a colliding local
    // alias. Compare with what the operator actually saw, not a new projection.
    const previous = previousAgents.find(isProjectedStockDotAgent);
    if (!previous) return agents;
    const nextAlias = stockAlias(agents.filter(agent => !isStockDotAgent(agent)));
    if (previous.alias !== nextAlias && isReferenced(previous.alias)) return agents;
    return agents.filter(agent => !(isStockDotAgent(agent) && agent.enabled && agent.alias === previous.alias
        && agent.defaultModel === DOT_MODEL_ID && agent.supportedModels.length === 1
        && agent.supportedModels[0] === DOT_MODEL_ID && !Object.keys(agent.modelCustomLabels ?? {}).length
        && !Object.keys(agent.modelReasoningLevels ?? {}).length && !agent.dotSubagentDefaults));
}

/** Save preferences without materializing a generated identity or changing the implicit local default. */
export function planStockDotAgentSave(
    agents: AgentConfig[],
    previousAgents: AgentConfig[],
    isReferenced?: (alias: string) => boolean,
): { agents: AgentConfig[]; stockDefaults?: DotSubagentDefaults | null } {
    if (!previousAgents.some(isProjectedStockDotAgent)) return { agents };
    const stock = agents.find(isStockDotAgent);
    if (stock) {
        const projectedShape = agents.map(agent => agent === stock ? { ...agent, dotSubagentDefaults: undefined } : agent);
        const persisted = omitUnmodifiedStockDotAgent(projectedShape, previousAgents, isReferenced);
        if (!persisted.some(isStockDotAgent)) {
            return { agents: persisted, stockDefaults: normalizeDotSubagentDefaults(stock.dotSubagentDefaults) ?? null };
        }
    }
    // An override creates an explicit row; don't resurrect the old preferences on a later projection.
    return { agents, stockDefaults: null };
}

export function hasDotWorkerRepository(
    repositories: readonly { name: string; enabled: boolean }[],
    workers: readonly DotWorkerConfig[] = readDotWorkerConfig(),
): boolean {
    const permitted = new Set(workers.flatMap(worker => worker.repositories));
    return repositories.some(repo => repo?.enabled === true && typeof repo.name === 'string'
        && permitted.has(repo.name.trim().toLowerCase()));
}

export function projectStockDotAgent(
    agents: AgentConfig[],
    repositories: readonly { name: string; enabled: boolean }[],
    workers: readonly DotWorkerConfig[] = readDotWorkerConfig(),
    { storedDefaults, oauthRegistered = false }: { storedDefaults?: unknown; oauthRegistered?: boolean } = {},
): AgentConfig[] {
    const eligible = hasDotWorkerRepository(repositories, workers)
        || (oauthRegistered && repositories.some(repo => repo?.enabled === true && typeof repo.name === 'string'));
    if (agents.some(agent => agent.type === 'dot' || agent.id === STOCK_DOT_AGENT_ID) || !eligible) return agents;
    const stock: AgentConfig = {
        id: STOCK_DOT_AGENT_ID, type: 'dot', alias: stockAlias(agents), enabled: true, configPath: '', dockerImage: '',
        supportedModels: [DOT_MODEL_ID], defaultModel: DOT_MODEL_ID,
    };
    try {
        const defaults = normalizeDotSubagentDefaults(storedDefaults ?? undefined);
        if (defaults) stock.dotSubagentDefaults = defaults;
    } catch {
        // A malformed preference never confers eligibility or prevents the agent from loading.
    }
    projectedStockAgents.add(stock);
    return [...agents, stock];
}
