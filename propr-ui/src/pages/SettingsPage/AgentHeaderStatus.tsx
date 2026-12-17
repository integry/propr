import type React from 'react';
import type { AgentConfig } from '../../api/proprApi';
import { formatModelName } from '../../utils/modelDisplay';
import type { AgentHealthState } from './useAgentHealth';

function readyAgentStatus(health: Exclude<AgentHealthState, { status: 'checking' }>, type: AgentConfig['type']) {
  if (type === 'dot') return {
    label: 'Configured',
    title: health.detail || 'Dot worker configured. ProPR checks the connection when a task is claimed.',
  };
  return { label: 'Ready', title: health.detail ? `Ready on ${health.detail}` : `Checked with ${formatModelName(health.model || '')}` };
}

export const AgentHeaderStatus: React.FC<{ enabled: boolean; type: AgentConfig['type']; health?: AgentHealthState }> = ({ enabled, type, health }) => {
  if (!enabled || health?.status === 'disabled') return (
    <span role="status" className="inline-flex items-center gap-1 text-[11px] text-slate-400">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full border border-slate-400" />
      Inactive
    </span>
  );
  if (health?.status !== 'ready' && health?.status !== 'checking') return null;
  const ready = health.status === 'ready' ? readyAgentStatus(health, type) : undefined;
  return (
    <span role="status" title={ready?.title ?? 'Checking agent…'} className="inline-flex shrink-0 items-center gap-1 text-[11px] text-slate-500">
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${ready ? 'bg-emerald-500' : 'animate-pulse bg-slate-400'}`} />
      {ready ? ready.label : <><span aria-hidden="true">Checking…</span><span className="sr-only">Checking agent…</span></>}
    </span>
  );
};
