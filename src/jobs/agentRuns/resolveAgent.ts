import type { Logger } from 'pino';
import { AgentRegistry, SyntheticAgent, UnsupportedDotInvocationError, type Agent, type AgentRunConfigSelection, type AgentTaskOptions, type StoredAgentDefinition } from '@propr/core';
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
    /**
     * The agent's type and CLI version selection, so its MCP grant is not
     * planned for a listed runner that placement refuses for them (such as a
     * CLI version the runner does not provide).
     */
    agentConfig?: Omit<AgentRunConfigSelection, 'runtime'>;
    /** A synthetic facade can route against a newer registry by the time it launches. */
    recheckAutomationPolicy?: () => Promise<void>;
}

function runtimeOf(agent: Agent): Pick<ResolvedAgentRunAgent, 'runtime' | 'agentConfig'> {
    const { runtime: configured, type, id, alias, cliVersionType, cliVersion, cliVersionResolved } = agent.config;
    const runtime = (Array.isArray(configured) ? configured.join(',') : configured)?.trim();
    const agentConfig = { type, id, alias, cliVersionType, cliVersion, cliVersionResolved };
    return runtime ? { runtime, agentConfig } : { agentConfig };
}

async function automationRoute(agent: Agent, alias: string, model?: string): Promise<ResolvedAgentRunAgent> {
    if (agent.config.type === 'dot') throw new UnsupportedDotInvocationError('automation');
    const recheckAutomationPolicy = agent instanceof SyntheticAgent ? () => agent.assertDotInvocationSupported(model, 'automation') : undefined;
    await recheckAutomationPolicy?.();
    return { agent, alias, model, ...runtimeOf(agent), ...(recheckAutomationPolicy ? { recheckAutomationPolicy } : {}) };
}

export function executeAgentRunTask(agent: ResolvedAgentRunAgent['agent'], options: AgentTaskOptions) {
    return agent instanceof SyntheticAgent ? agent.executeTask(options, 'automation') : agent.executeTask(options);
}

type AutomationAgentPreflight = {
    resolved?: ResolvedAgentRunAgent;
    policyRefusal?: UnsupportedDotInvocationError;
};

/** Only policy refusal is final before the claim; transient resolution failures still retry after claim. */
export async function resolveAgentRunPreflight(
    definition: StoredAgentDefinition,
    log: Logger,
    resolve: typeof defaultResolveAgent,
): Promise<AutomationAgentPreflight> {
    try {
        return { resolved: await resolve(definition, log) };
    } catch (error) {
        return error instanceof UnsupportedDotInvocationError ? { policyRefusal: error } : {};
    }
}

/** Definition validation, then the final policy check that may refuse a queued run before its claim. */
export async function preflightAgentRun(
    definition: StoredAgentDefinition,
    log: Logger,
    validate: (definition: StoredAgentDefinition) => Promise<string | null>,
    resolve: typeof defaultResolveAgent,
): Promise<{ resolved?: ResolvedAgentRunAgent; reason?: string }> {
    const invalid = await validate(definition);
    if (invalid) return { reason: invalid };
    const { resolved, policyRefusal } = await resolveAgentRunPreflight(definition, log, resolve);
    return { resolved, reason: policyRefusal?.message };
}

/** The definition's agent, or the configured default agent when it names none. */
export async function defaultResolveAgent(definition: StoredAgentDefinition, log: Logger): Promise<ResolvedAgentRunAgent> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    if (definition.agentAlias === null) {
        const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, log);
        const agent = registry.getAgentByAlias(resolvedAlias);
        if (!agent) throw new Error(`Configured default agent not found: ${resolvedAlias}`);
        return automationRoute(agent, resolvedAlias, resolvedModel);
    }
    const agent = registry.getAgentByAlias(definition.agentAlias);
    if (!agent) throw new Error(`Agent not found: ${definition.agentAlias}`);
    const model = definition.modelName ?? agent.config.defaultModel ?? undefined;
    return automationRoute(agent, definition.agentAlias, model);
}

