import { agentRuntimeLabel, type AgentType } from '@propr/shared';
import { AGENT_DISPLAY_ORDER } from '../../config/modelDefinitions';
import { ProviderLogo } from '../ui/ProviderLogo';
import { ChevronRight } from 'lucide-react';

export function FirstRunProviders({ onChoose, disabled }: { onChoose: (type: AgentType) => void; disabled: boolean }) {
  const featured: AgentType[] = ['claude', 'codex'];
  const label = (type: AgentType) => type === 'claude' ? 'Claude Code' : agentRuntimeLabel(type);
  const option = (type: AgentType, large = false) => <button key={type} type="button" disabled={disabled} onClick={() => onChoose(type)}
    className={`flex min-w-0 items-center gap-3 rounded-md border border-slate-200 bg-white text-left transition hover:border-teal-500 hover:bg-teal-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700 disabled:opacity-50 ${large ? 'p-4' : 'px-3 py-3'}`}>
    <span aria-hidden="true" className="shrink-0"><ProviderLogo provider={type} agentType={type} className={large ? 'size-7 text-slate-800' : 'size-5 text-slate-700'} /></span>
    <span className="min-w-0 flex-1">
      <span className="block font-medium text-slate-900">{label(type)}</span>
      {large && <span className="block text-xs text-slate-500">{type === 'claude' ? 'Anthropic' : 'OpenAI'}</span>}
    </span>
    <ChevronRight className="size-4 shrink-0 text-slate-400" aria-hidden="true" />
  </button>;
  return <div className="space-y-3">
    <p className="font-medium">Start with an account you already use.</p>
    <div className="grid gap-3 sm:grid-cols-2">{featured.map(type => option(type, true))}</div>
    <p className="text-xs font-medium text-slate-600">More coding agents</p>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{AGENT_DISPLAY_ORDER.filter(type => !featured.includes(type)).map(type => option(type))}</div>
  </div>;
}
