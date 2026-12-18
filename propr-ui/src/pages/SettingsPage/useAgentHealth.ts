import { useEffect, useRef, useState } from 'react';
import type { AgentConfig } from '../../api/proprApi';
import { checkAgentHealth, type AgentHealthResult } from '../../api/agentHealthApi';

export type AgentHealthState = AgentHealthResult | { status: 'checking' };

const isDisabledDot = (agent: AgentConfig) => agent.type === 'dot' && !agent.enabled;

export function useAgentHealth(agents: AgentConfig[], paused: boolean) {
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [results, setResults] = useState<Record<string, AgentHealthState>>({});
  const requests = useRef(new Map<string, Promise<AgentHealthResult>>());
  const freshChecks = useRef(new Set<string>());
  const [requestedDotSetupChecks, setRequestedDotSetupChecks] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const disabledDotIds = new Set(agents.filter(isDisabledDot).map(agent => agent.id));
    setRequestedDotSetupChecks(current => {
      const remaining = [...current].filter(id => disabledDotIds.has(id));
      return remaining.length === current.size ? current : new Set(remaining);
    });
  }, [agents]);

  // Saved disabled Dot agents have no live run health, but an explicit setup
  // check may still return instance/repository evidence without enabling them.
  const canCheck = (agent: AgentConfig) => agent.enabled || (
    isDisabledDot(agent) && requestedDotSetupChecks.has(agent.id)
  );
  const configs = JSON.stringify(paused ? [] : agents.filter(canCheck));
  const revisionKey = JSON.stringify(revisions);

  useEffect(() => {
    let disposed = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const enabledAgents: AgentConfig[] = JSON.parse(configs);
    const currentRevisions: Record<string, number> = JSON.parse(revisionKey);
    const activeKeys = new Set<string>();
    for (const agent of enabledAgents) {
      const key = JSON.stringify([agent, currentRevisions[agent.id] ?? 0]);
      activeKeys.add(key);
      let request = requests.current.get(key);
      if (!request) {
        request = checkAgentHealth(agent.id, key, freshChecks.current.delete(agent.id)).catch((error: unknown): AgentHealthResult => ({
          agentId: agent.id,
          status: 'error',
          error: error instanceof Error ? error.message : 'Could not check agent health.',
        }));
        requests.current.set(key, request);
      }
      const receive = (result: AgentHealthResult) => {
        if (disposed) return;
        setResults(current => ({ ...current, [key]: result }));
        if (result.status === 'preparing') {
          timers.push(setTimeout(() => {
            if (disposed) return;
            const next = checkAgentHealth(agent.id, key, false).catch((): AgentHealthResult => ({
              agentId: agent.id, status: 'error', error: 'Could not refresh agent preparation. Check again.',
            }));
            requests.current.set(key, next);
            void next.then(receive);
          }, 2000));
        }
      };
      void request.then(receive);
    }
    setResults(current => Object.fromEntries(Object.entries(current).filter(([key]) => activeKeys.has(key))));
    // Do not reuse checks after disabling, deleting, or editing an agent.
    for (const key of requests.current.keys()) {
      if (!activeKeys.has(key)) requests.current.delete(key);
    }
    return () => { disposed = true; timers.forEach(clearTimeout); };
  }, [configs, revisionKey]);

  return {
    health: (agent: AgentConfig): AgentHealthState | undefined => {
      if (paused || !canCheck(agent)) return undefined;
      return results[JSON.stringify([agent, revisions[agent.id] ?? 0])] ?? { status: 'checking' };
    },
    recheck: (agentId: string, fresh = true, checkDisabledDot = false) => {
      if (checkDisabledDot && agents.some(agent => agent.id === agentId && isDisabledDot(agent))) {
        setRequestedDotSetupChecks(current => new Set([...current, agentId]));
      }
      if (fresh) freshChecks.current.add(agentId);
      else freshChecks.current.delete(agentId);
      setRevisions(current => ({ ...current, [agentId]: (current[agentId] ?? 0) + 1 }));
    },
  };
}
