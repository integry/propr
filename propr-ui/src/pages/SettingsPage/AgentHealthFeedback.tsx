import { useId, useState } from 'react';
import { ChartNoAxesColumn, LogIn } from 'lucide-react';
import { isAgentLoginSupported } from '@propr/shared';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import type { AgentConfig } from '../../api/proprApi';
import { formatResetDeadline } from '../../utils/dateFormat';
import { getModelDisplayName } from '../../utils/modelDisplay';
import type { AgentHealthState } from './useAgentHealth';
import AgentQuotaUsage from './AgentQuotaUsage';
import InlineCodeText from './InlineCodeText';
import { DotSetupNotice } from './DotSetupGuide';
import { piProviderLabel } from './piAgentFieldsUtils';

const NOT_SIGNED_IN = /No (?:credentials are|login is) stored|\bnot (?:logged|signed) in\b/i;

function authRequiredTitle({ credentials, error }: AgentHealthResult): string {
  if (credentials?.status === 'not_ready') {
    return credentials.reason === 'different_provider_configured' ? 'Default model needs login' : 'Not signed in';
  }
  if (credentials?.status === 'invalid' && !/expired/i.test(credentials.reason ?? '')) return 'Invalid credentials';
  if (/OS keyring/.test(error ?? '')) return 'Login not readable by agent containers';
  return NOT_SIGNED_IN.test(error ?? '') ? 'Not signed in' : 'Authentication expired';
}

function credentialMessage(health: AgentHealthResult): string {
  const { credentials, model, error } = health;
  // Claude's health probe embeds Unix seconds in its error rather than a separate field.
  if (health.errorCode === 'rate_limit' && error) {
    const reset = /^Claude usage limit reached\. Limit resets at timestamp ([1-9]\d{9})\.$/.exec(error);
    if (reset) return `Claude usage limit reached. Resets ${formatResetDeadline(Number(reset[1]) * 1000)}.`;
  }
  if (credentials?.reason === 'different_provider_configured' && credentials.provider && model) {
    const available = Object.entries(credentials.providerStatuses ?? {})
      .filter(([, status]) => status === 'ready')
      .map(([provider]) => piProviderLabel(provider));
    if (available.length) {
      const provider = piProviderLabel(credentials.provider);
      return `Credentials are available for ${available.join(', ')}. To use the default model, ${getModelDisplayName(model)}, log in to ${provider}. You can also choose a model from a provider you’ve already set up.`;
    }
  }
  return error || 'Agent check failed.';
}

export default function AgentHealthFeedback({ agent, health, onLogin, onRecheck, readOnly }: {
  agent: AgentConfig;
  health: AgentHealthState;
  onLogin: () => void;
  onRecheck?: () => void;
  readOnly: boolean;
}) {
  const [showUsage, setShowUsage] = useState(false);
  const usageId = useId();
  if (health.status === 'preparing') return (
    <div role="status" className="mt-2 min-w-0 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      <p className="font-medium">Preparing agent image…</p>
      <p className="mt-1">The worker is preparing this agent. This can take several minutes. Keep the worker running; availability will be checked automatically when preparation finishes.</p>
    </div>
  );
  if (health.status !== 'error') return null;
  if (agent.type === 'dot' && health.errorCode === 'runtime_unavailable') {
    return <DotSetupNotice status={health.dotSetupStatus} onRecheck={onRecheck} readOnly={readOnly} />;
  }
  const rateLimited = health.errorCode === 'rate_limit';
  const title = health.errorCode === 'preparation_failed' ? 'Agent image preparation failed'
    : health.errorCode === 'runtime_unavailable' ? 'Agent runtime unavailable' : rateLimited ? 'Rate limit exceeded'
    : health.errorCode === 'auth_required' ? authRequiredTitle(health) : 'Agent unavailable';
  return (
    <>
      <div className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
        <div role="alert" className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
          <p className="font-medium">{title}</p>
          <p className="mt-1"><InlineCodeText text={credentialMessage(health)} /></p>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {rateLimited && (
            <button type="button" onClick={() => setShowUsage(current => !current)} aria-expanded={showUsage} aria-controls={usageId} className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary-600 px-3 py-1.5 font-medium text-white hover:bg-primary-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2">
              <ChartNoAxesColumn className="h-3.5 w-3.5" aria-hidden="true" />View Quota / Usage
            </button>
          )}
          {health.errorCode === 'auth_required' && isAgentLoginSupported(agent.type) && (
            <button type="button" onClick={onLogin} disabled={readOnly} className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary-600 px-3 py-1.5 font-medium text-white hover:bg-primary-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-gray-300">
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" />Log in
            </button>
          )}
          {onRecheck && <button type="button" onClick={onRecheck} disabled={readOnly} className="min-h-9 rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:cursor-not-allowed">Check again</button>}
        </div>
      </div>
      {rateLimited && showUsage && <AgentQuotaUsage agent={agent} id={usageId} />}
    </>
  );
}
