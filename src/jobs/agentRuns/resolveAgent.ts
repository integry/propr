import type { Logger } from 'pino';
import { AgentRegistry, type Agent, type StoredAgentDefinition } from '@propr/core';
import { resolveDefaultAgentAndModel } from '../prCommentAgentUtils.js';

export interface ResolvedAgentRunAgent {
    agent: Pick<Agent, 'executeTask'>;
    alias: string;
    model: string | undefined;
    /**
     * The agent's own runtime setting (runner ids in order of preference,
     * comma-separated), so its MCP grant is planned for the first listed runner
     * that can reach ProPR MCP; placement refuses any listed runner that cannot
     * carry that grant.
     */
    runtime?: string;
}

function runtimeOf(agent: Agent): { runtime?: string } {
    const configured = agent.config.runtime;
    const runtime = (Array.isArray(configured) ? configured.join(',') : configured)?.trim();
    return runtime ? { runtime } : {};
}

/** The definition's agent, or the configured default agent when it names none. */
export async function defaultResolveAgent(definition: StoredAgentDefinition, log: Logger): Promise<ResolvedAgentRunAgent> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    if (definition.agentAlias === null) {
        const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, log);
        const agent = registry.getAgentByAlias(resolvedAlias);
        if (!agent) throw new Error(`Configured default agent not found: ${resolvedAlias}`);
        return { agent, alias: resolvedAlias, model: resolvedModel, ...runtimeOf(agent) };
    }
    const agent = registry.getAgentByAlias(definition.agentAlias);
    if (!agent) throw new Error(`Agent not found: ${definition.agentAlias}`);
    return { agent, alias: definition.agentAlias, model: definition.modelName ?? agent.config.defaultModel ?? undefined, ...runtimeOf(agent) };
}

