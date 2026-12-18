import { instrumentAgentRuntimeEvents } from '../agentRuntimeEvent.js';
import type { Agent, AgentConfig } from '../types.js';

type Factory = (config: AgentConfig) => Agent;

export function createConfiguredAgent(config: AgentConfig, bundleImage: string, factory: Factory): Agent {
    if (config.type === 'dot') return factory(config);
    config.dockerImage = bundleImage;
    return instrumentAgentRuntimeEvents(factory(config));
}

/** The local image being unavailable must not hide an independent Dot account. */
export function refreshDotAgentsAfterImageRefusal(
    configs: AgentConfig[], agents: Map<string, Agent>, agentsByAlias: Map<string, Agent>, factory: Factory,
): void {
    for (const [id, agent] of agents) {
        if (agent.config.type !== 'dot') continue;
        agents.delete(id);
        agentsByAlias.delete(agent.config.alias);
    }
    for (const config of configs) {
        if (config.type !== 'dot' || !config.enabled || agentsByAlias.has(config.alias)) continue;
        const agent = factory(config);
        agents.set(config.id, agent);
        agentsByAlias.set(config.alias, agent);
    }
}
