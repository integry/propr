import type { Agent, AgentConfig } from './types.js';

/**
 * Update only active, configured direct agents. Keep each already selected
 * instance and its runtime snapshot intact for work using it. A cold registry
 * or an unregistered agent picks up the stored preference at full registration.
 */
export function applyRegisteredAgentRuntimePreferences(
    persisted: AgentConfig[],
    { agents, aliases, configuredDirectAgents }: {
        agents: Map<string, Agent>; aliases: Map<string, Agent>; configuredDirectAgents: WeakSet<Agent>;
    },
    create: (config: AgentConfig) => Agent,
): boolean {
    const replacements: Agent[] = [];
    for (const { id, alias, type, enabled, runtime } of persisted) {
        const live = agents.get(id);
        if (!enabled || !live || !configuredDirectAgents.has(live) || live.config.type !== type || aliases.get(alias) !== live) continue;
        if (JSON.stringify(runtime) === JSON.stringify(live.config.runtime)) continue;
        const updated = { ...live.config };
        if (runtime === undefined) delete updated.runtime;
        else updated.runtime = Array.isArray(runtime) ? [...runtime] : runtime;
        replacements.push(create(updated));
    }
    // Complete construction before swapping either index. No partial application
    // if loading configuration or constructing a direct agent fails.
    for (const replacement of replacements) {
        agents.set(replacement.config.id, replacement);
        aliases.set(replacement.config.alias, replacement);
        configuredDirectAgents.add(replacement);
    }
    return replacements.length > 0;
}
