import type { AgentConfig } from '@propr/core';
import { normalizeDotSubagentDefaults } from '@propr/shared';

/** Full agent replacement predates this field. Omission preserves; an explicit {} clears. */
export function preserveOmittedDotSubagentDefaults(
  agents: AgentConfig[],
  requested: AgentConfig[],
  previousAgents: AgentConfig[],
): AgentConfig[] {
  const explicit = new Set(requested.filter(agent => agent.type === 'dot' && Object.hasOwn(agent, 'dotSubagentDefaults')).map(agent => agent.id));
  const previous = new Map(previousAgents.filter(agent => agent.type === 'dot').map(agent => [agent.id, agent.dotSubagentDefaults]));
  return agents.map(agent => {
    if (agent.type !== 'dot' || explicit.has(agent.id) || !previous.has(agent.id)) return agent;
    try {
      const defaults = normalizeDotSubagentDefaults(previous.get(agent.id));
      return defaults ? { ...agent, dotSubagentDefaults: defaults } : agent;
    } catch {
      // A malformed stored preference is ignored rather than propagated to a worker.
      return agent;
    }
  });
}
