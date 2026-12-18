import type { Logger } from 'pino';
import { AgentRegistry, SyntheticAgent, type Agent, type StoredAgentDefinition } from '@propr/core';
import { DOT_AUTOMATION_REFUSAL, syntheticModelMayRouteToDot } from '@propr/shared';
import { resolveDefaultAgentAndModel } from '../prCommentAgentUtils.js';

export interface ResolvedAgentRunAgent {
    agent: Pick<Agent, 'executeTask'>;
    alias: string;
    model: string | undefined;
    /** The agent's own runtime setting, so its MCP grant is planned for the runtime that will run it. */
    runtime?: string;
}

function runtimeOf(agent: Agent): { runtime?: string } {
    const runtime = agent.config.runtime?.trim();
    return runtime ? { runtime } : {};
}

function requireAutomationAgent(registry: AgentRegistry, agent: Agent, model?: string) {
    // Recheck the live route as it may have changed since validation/admission.
    if (agent.config.type === 'dot' || (agent instanceof SyntheticAgent && syntheticModelMayRouteToDot(
        agent.syntheticConfig, model, alias => registry.getAgentByAlias(alias)?.config,
    ))) throw new Error(DOT_AUTOMATION_REFUSAL);
}

/** The definition's agent, or the configured default agent when it names none. */
export async function defaultResolveAgent(definition: StoredAgentDefinition, log: Logger): Promise<ResolvedAgentRunAgent> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    if (definition.agentAlias === null) {
        const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, log);
        const agent = registry.getAgentByAlias(resolvedAlias);
        if (!agent) throw new Error(`Configured default agent not found: ${resolvedAlias}`);
        requireAutomationAgent(registry, agent, resolvedModel);
        return { agent, alias: resolvedAlias, model: resolvedModel, ...runtimeOf(agent) };
    }
    const agent = registry.getAgentByAlias(definition.agentAlias);
    if (!agent) throw new Error(`Agent not found: ${definition.agentAlias}`);
    const model = definition.modelName ?? agent.config.defaultModel ?? undefined;
    requireAutomationAgent(registry, agent, model);
    return { agent, alias: definition.agentAlias, model, ...runtimeOf(agent) };
}

