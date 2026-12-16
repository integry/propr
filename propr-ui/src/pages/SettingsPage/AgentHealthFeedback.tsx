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

const AGY_ERROR_MARKER = /(?:^|\s)AGY_ERROR(?::\s*|\s+|$)/;
const RATE_LIMIT_PREFIX = /^(?:Analysis failed:\s*)?(?:error:\s*)?/i;
const GENERIC_RATE_LIMIT = /^(?:analysis failed|rate limit exceeded|resource_exhausted(?: \(code 429\))?|http 429)[.!]?$/i;
const RETRY_GUIDANCE = /(?:^|[.!?:;,]\s*|\n[ \t]*)((?:please )?(?:(?:try again|retry) (?:in|after|at)|(?:antigravity quota )?resets (?:in|after|at))\s+(?:[^.!?\n]|\.(?=\d))+[.!?]?)/i;

function safeAntigravityMessage(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1000) return '';
  const message = value.replace(/\r\n/g, '\n');
  // Only surface readable prose, not nested envelopes or operational IDs.
  if (/[{}[\]\u0000-\u0008\u000b-\u001f\u007f]|\bAGY_ERROR\b|\b(?:error|request)[_ -]?id\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(message)) return '';
  return message.trim().replace(RATE_LIMIT_PREFIX, '');
}

function antigravityDiagnosticMessage(payload: string): string {
  const text = payload.trim();
  if (text.length > 8192) return '';
  if (!text.startsWith('{')) return safeAntigravityMessage(text);
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    // Health checks clip errors at 2,000 characters. Only a complete top-level
    // short_error allows the JSON prefix to close with a single brace.
    const fields = /"short_error"\s*:\s*"(?:[^"\\]|\\.)*"\s*(?=,|$)/g;
    for (const field of text.matchAll(fields)) {
      try {
        envelope = JSON.parse(text.slice(0, field.index + field[0].length) + '}');
        break;
      } catch {
        // A nested match may precede the actual top-level field.
      }
    }
  }
  return envelope && typeof envelope === 'object' && 'short_error' in envelope
    ? safeAntigravityMessage(envelope.short_error) : '';
}

function simplifyAntigravityQuota(message: string): string {
  return message.replace(
    /^(?:RESOURCE_EXHAUSTED \(code 429\): )?Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)? Resets in ((?:\d+[dhms]){1,4})\./,
    (_sentence, compact: string) => {
      const units = compact.match(/\d+[dhms]/g) ?? [];
      const duration = units.filter(unit => Number.parseInt(unit, 10) > 0).join(' ') || '0s';
      return `Antigravity quota resets in ${duration}.`;
    },
  );
}

// The CLI can send both a human message and a diagnostic envelope. Keep the
// primary message and any retry guidance it lacks, but never render the envelope.
function antigravityRateLimit(error: string): string {
  const marker = AGY_ERROR_MARKER.exec(error);
  const primary = simplifyAntigravityQuota(safeAntigravityMessage(marker ? error.slice(0, marker.index) : error));
  const diagnostic = marker
    ? simplifyAntigravityQuota(antigravityDiagnosticMessage(error.slice(marker.index + marker[0].length)))
    : '';
  if (!primary || (diagnostic && GENERIC_RATE_LIMIT.test(primary))) {
    return diagnostic || 'Antigravity rate limit reached.';
  }
  const retry = RETRY_GUIDANCE.exec(diagnostic)?.[1];
  return retry && !RETRY_GUIDANCE.test(primary) ? `${primary} ${retry}` : primary;
}

function credentialMessage(health: AgentHealthResult, type: AgentConfig['type']): string {
  const { credentials, model, error } = health;
  if (health.errorCode === 'rate_limit' && error) {
    if (type === 'antigravity') return antigravityRateLimit(error);
    // Claude's health probe embeds Unix seconds rather than a separate field.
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
          <p className="mt-1"><InlineCodeText text={credentialMessage(health, agent.type)} /></p>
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
