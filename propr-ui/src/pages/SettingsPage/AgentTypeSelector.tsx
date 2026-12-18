import { runtimeLabel, agentRuntimeLabel, type AgentExecutionRuntimeCapability } from '@propr/shared';
import { RuntimeCapabilityNote } from '../../components/AgentExecutionRuntime';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import React from 'react';
import {
  AGENT_DISPLAY_ORDER,
  type AgentType,
} from '../../config/modelDefinitions';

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
