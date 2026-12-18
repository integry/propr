import { runtimeLabel, agentRuntimeLabel, isBetaAgentRuntime, type AgentExecutionCapabilities, type AgentExecutionRuntimeCapability } from '@propr/shared';
import { RuntimeBetaBadge, RuntimeCapabilityNote } from '../../components/AgentExecutionRuntime';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import React from 'react';
import {
  AGENT_DISPLAY_ORDER,
  type AgentType,
} from '../../config/modelDefinitions';

export function AgentRuntimeSelector({ data, value, onChange }: {
  data?: AgentExecutionCapabilities;
  value?: string;
  onChange: (runtime: string | undefined) => void;
}) {
  if (!data) return null;
  const runtimeName = value || data.defaultRuntime;
  const runtimeOptions = [...new Set([data.defaultRuntime, ...data.activeRuntimes, ...(value ? [value] : [])])];
  if (!runtimeName || (!isBetaAgentRuntime(runtimeName) && runtimeOptions.length < 2)) return null;
  return <div>
    <label htmlFor="agent-execution-runtime" className="mb-1 block text-sm font-medium text-gray-700">Agent runtime <RuntimeBetaBadge runtime={runtimeName} /></label>
    <select id="agent-execution-runtime" value={value || ''} disabled={runtimeOptions.length < 2}
      className="rounded-md border border-gray-300 bg-gray-50 px-2 py-1.5 text-sm"
      onChange={event => onChange(event.target.value || undefined)}>
      <option value="">Instance default ({runtimeLabel(data.defaultRuntime)}{isBetaAgentRuntime(data.defaultRuntime) ? ' · Beta' : ''})</option>
      {runtimeOptions.map(kind => <option key={kind} value={kind}>{runtimeLabel(kind)}{isBetaAgentRuntime(kind) ? ' · Beta' : ''}</option>)}
    </select>
  </div>;
}

interface AgentTypeSelectorProps {
  value: AgentType;
  runtime?: AgentExecutionRuntimeCapability;
  onChange: (type: AgentType) => void;
}

const AgentTypeSelector: React.FC<AgentTypeSelectorProps> = ({ value, onChange, runtime }) => (
  <div>
    <span className="block text-gray-700 mb-1.5 font-medium text-sm">Agent type</span>
    <div role="group" aria-label="Agent type" className="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1 w-fit">
      {AGENT_DISPLAY_ORDER.map(type => (
        <button
          key={type}
          type="button"
          aria-pressed={value === type}
          onClick={() => onChange(type)}
          disabled={runtime && type !== 'dot' && !runtime.agentTypes.includes(type)}
          title={runtime && type !== 'dot' && !runtime.agentTypes.includes(type) ? `${runtimeLabel(runtime.runtime)} cannot run ${agentRuntimeLabel(type)}` : undefined}
          className={`px-3 py-1.5 rounded-md text-sm font-medium capitalize transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
            value === type
              ? 'bg-primary-50 text-primary-700 shadow-sm'
              : 'text-gray-600 hover:text-gray-900'
          }`}
        >
          {type === 'dot' ? <span className="inline-flex items-center gap-1"><ProviderLogo provider="dot" className="size-4" />Dot</span>
            : type === 'opencode' ? 'OpenCode' : type === 'antigravity' ? 'Antigravity' : type}
        </button>
      ))}
    </div>
    {runtime && AGENT_DISPLAY_ORDER.some(type => type !== 'dot' && !runtime.agentTypes.includes(type)) &&
      <RuntimeCapabilityNote>{runtimeLabel(runtime.runtime)} cannot run {AGENT_DISPLAY_ORDER.filter(type => type !== 'dot' && !runtime.agentTypes.includes(type)).map(agentRuntimeLabel).join(', ')}.</RuntimeCapabilityNote>}
  </div>
);

export default AgentTypeSelector;
