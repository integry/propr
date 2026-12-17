import type { AgentConfig } from '@propr/core';
import { getDotSubagentReasoningEfforts, normalizeDotSubagentDefaults, type DotSubagentDefaults } from '@propr/shared';

type DotSubagentUpdate = { agents: AgentConfig[]; error?: never } | { error: string; agents?: never };

function readStoredDefaults(value: unknown): DotSubagentDefaults | undefined {
  try { return normalizeDotSubagentDefaults(value); }
  catch { return undefined; } // A malformed stored preference is ignored rather than propagated to a worker.
}

function changesUnsupportedPair(next: DotSubagentDefaults | undefined, previous: DotSubagentDefaults | undefined): boolean {
  return Boolean(next?.reasoningEffort && !getDotSubagentReasoningEfforts(next.model).includes(next.reasoningEffort)
    && (next.model !== previous?.model || next.reasoningEffort !== previous?.reasoningEffort));
}

/** Full agent replacement predates this field. Omission preserves; an explicit {} clears. */
export function reconcileDotSubagentDefaults(
  agents: AgentConfig[],
  requested: AgentConfig[],
  previousAgents: AgentConfig[],
): DotSubagentUpdate {
  const explicit = new Set(requested.filter(agent => agent.type === 'dot' && Object.hasOwn(agent, 'dotSubagentDefaults')).map(agent => agent.id));
  const previous = new Map(previousAgents.filter(agent => agent.type === 'dot').map(agent => [agent.id, agent.dotSubagentDefaults]));
  const reconciled: AgentConfig[] = [];
  for (const agent of agents) {
    const stored = agent.type === 'dot' ? readStoredDefaults(previous.get(agent.id)) : undefined;
    if (agent.type === 'dot' && explicit.has(agent.id)) {
      // Compare under the Settings lock. A previously saved out-of-catalog pair can still
      // round-trip; reject only a new unsupported combination without changing stored data.
      if (changesUnsupportedPair(agent.dotSubagentDefaults, stored)) {
        return { error: 'This reasoning effort is not supported by the selected Dot subagent model. Choose a supported effort or the worker default.' };
      }
      reconciled.push(agent);
    } else {
      reconciled.push(stored ? { ...agent, dotSubagentDefaults: stored } : agent);
    }
  }
  return { agents: reconciled };
}
