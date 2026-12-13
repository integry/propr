/**
 * Which agents depend on which runner: the aliases of the enabled agents
 * whose runner list (`runtime`, else `PROPR_AGENT_RUNTIME`, else `docker`)
 * names it. The health watcher alerts only on runners with dependents, and
 * the runner events carry them so a notification can say who is affected.
 */
import type { AgentConfig } from '../agents/types.js';
import { selectedAgentRuntimeNames } from '../agents/runtime/runtimeSelection.js';

/** Runner id → aliases of the enabled agents listing it, in agent order. */
export function runnerDependentsOf(agents: ReadonlyArray<Pick<AgentConfig, 'alias' | 'enabled' | 'runtime'>>, environment: NodeJS.ProcessEnv = process.env): Map<string, string[]> {
    const dependents = new Map<string, string[]>();
    for (const agent of agents) {
        if (agent.enabled === false) continue;
        for (const runner of selectedAgentRuntimeNames(agent, environment)) {
            const list = dependents.get(runner) ?? [];
            if (!list.includes(agent.alias)) list.push(agent.alias);
            dependents.set(runner, list);
        }
    }
    return dependents;
}

/** Runner dependents of the stored agent configuration. */
export async function runnerDependents(environment: NodeJS.ProcessEnv = process.env): Promise<Map<string, string[]>> {
    const { loadAgents } = await import('../config/configManagerAgents.js');
    return runnerDependentsOf(await loadAgents(), environment);
}
