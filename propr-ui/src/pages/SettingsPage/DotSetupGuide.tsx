import type { ReactNode } from 'react';
import { Check, ChevronDown, CircleHelp, Minus } from 'lucide-react';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import type { AgentHealthState } from './useAgentHealth';
import { RelativeTime } from '../../components/ui/RelativeTime';
import { formatDateTime, parseDate } from '../../utils/dateFormat';
import { DotWorkerEndpointCopy } from './DotWorkerEndpointCopy';

const DOT_SETUP_DOCS = 'https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once';

type SetupState = 'verified' | 'not_configured' | 'not_verified' | 'unknown';
type DotSetupChecks = NonNullable<AgentHealthResult['dotSetupChecks']>;
type CheckCopy = { label: string; next?: string; description: ReactNode; verifiedText?: string; setupText?: string; notSeenText?: string; extra?: ReactNode };
type DisplayCheck = CheckCopy & { state: SetupState };
const LEGACY_CHECKS: Array<CheckCopy & { key: keyof DotSetupChecks }> = [
  { key: 'mcpHttps', label: 'HTTPS MCP endpoint', next: 'enable HTTPS MCP',
    description: 'Enable this instance’s MCP endpoint over HTTPS.' },
  { key: 'workerRegistration', label: 'Worker registration', next: 'register a worker for an enabled repository',
    description: 'Register a trusted Dot worker for at least one enabled, monitored repository.' },
  { key: 'workerPolling', label: 'Client polling', next: 'start the external worker loop',
    description: <>Connect your external MCP client to this instance’s <code>/api/mcp</code> endpoint and start its worker loop. A recent worker poll verifies this step.</> },
];

const appearances = {
  verified: { text: 'Verified', icon: Check, color: 'text-teal-700' },
  not_configured: { text: 'Needs setup', icon: Minus, color: 'text-slate-700' },
  not_verified: { text: 'Not seen yet', icon: CircleHelp, color: 'text-slate-600' },
  unknown: { text: 'Could not verify', icon: CircleHelp, color: 'text-slate-600' },
} satisfies Record<SetupState, { text: string; icon: typeof Check; color: string }>;

function legacySetupChecks(health?: AgentHealthState): DotSetupChecks {
  if (health && 'dotSetupChecks' in health && health.dotSetupChecks) return health.dotSetupChecks;
  // Older instances can report registration and repository coverage, but not HTTPS or a client poll.
  const legacy = health && 'dotSetupStatus' in health ? health.dotSetupStatus : undefined;
  const workerRegistration = legacy === 'configured' ? 'verified'
    : legacy === 'worker_not_configured' || legacy === 'repository_not_configured' ? 'not_configured' : 'unknown';
  return { mcpHttps: 'unknown', workerRegistration, workerPolling: 'unknown' };
}

/** Only offer the advertised HTTPS worker resource, never an auth URL or a value carrying credentials. */
function trustedDotWorkerEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.pathname === '/api/mcp/dot'
      && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {
    // Older servers omit this field; malformed metadata won't turn into an action.
  }
  return undefined;
}

function authorizationCheck(setup: AgentHealthResult['dotWorkerSetup']): DisplayCheck {
  const authorization = setup?.oauthAuthorization;
  const disabled = authorization === 'disabled';
  return {
    label: 'Worker authorization',
    next: disabled ? 'check MCP Execute access' : 'authorize worker access',
    state: authorization === 'authorized' ? 'verified' : authorization === 'unknown' || !authorization ? 'unknown' : 'not_configured',
    verifiedText: 'Authorized', setupText: disabled ? 'Unavailable' : 'Needs authorization',
    description: disabled
      ? 'Worker OAuth is unavailable under the instance MCP settings. Check that the instance allows Execute.'
      : 'Use your existing ProPR sign-in. An instance administrator assigned in Settings → Access must explicitly allow Dot worker access. By default Dot is eligible for all enabled repositories and supported workflow steps. ProPR still decides what work to assign.',
  };
}

function oauthPollingCheck(setup: AgentHealthResult['dotWorkerSetup'], lastCheck: Date | null): DisplayCheck {
  // A generic worker check can belong to a legacy bearer, not this OAuth flow.
  // A stale sample also stops counting when authorization is no longer valid.
  let state: SetupState = 'unknown';
  if (setup?.oauthAuthorization === 'authorized') {
    if (setup.oauthPolling === 'recent') state = 'verified';
    if (setup.oauthPolling === 'not_seen') state = 'not_verified';
  } else if (setup?.oauthAuthorization === 'disabled' || setup?.oauthAuthorization === 'not_authorized') {
    state = 'not_configured';
  }
  return {
    label: 'Worker polling',
    next: lastCheck ? undefined : 'check for work in an open chat',
    state, verifiedText: 'OAuth worker seen recently', setupText: 'Requires authorization',
    notSeenText: lastCheck ? 'No recent worker activity' : undefined,
    description: <>For a work check in this chat, say <code>start propr loop in foreground</code>. A scheduled watch without verified review-only support checks connectivity only. Recent OAuth activity does not prove this chat is still connected.</>,
    extra: lastCheck ? <p className="mt-0.5 text-slate-700">Last checked for work: <time dateTime={lastCheck.toISOString()}>{formatDateTime(lastCheck)}</time> (local time)</p>
      : setup?.oauthAuthorization === 'authorized' && setup.lastOAuthPollAt === null
        ? <p className="mt-0.5 text-slate-600">No check for new work recorded in the last 7 days.</p> : undefined,
  };
}

function displayChecks(health?: AgentHealthState): { checks: DisplayCheck[]; usingOAuth: boolean; lastCheck?: Date | null } {
  const result = health && 'agentId' in health ? health : undefined;
  const endpoint = trustedDotWorkerEndpoint(result?.dotWorkerSetup?.endpointUrl);
  if (!endpoint) {
    const legacy = legacySetupChecks(health);
    return { checks: LEGACY_CHECKS.map(check => ({ ...check, state: legacy[check.key] })), usingOAuth: false };
  }
  const setup = result?.dotWorkerSetup;
  const lastCheck = setup?.oauthAuthorization === 'authorized' ? parseDate(setup.lastOAuthPollAt) : null;
  return { usingOAuth: true, lastCheck, checks: [
    { label: 'Dot worker endpoint', next: 'enable HTTPS MCP', state: 'verified', verifiedText: 'Configured',
      description: 'Add this HTTPS URL as a separate MCP connection in ChatGPT or another compatible client.',
      extra: <DotWorkerEndpointCopy endpoint={endpoint} /> },
    authorizationCheck(setup),
    oauthPollingCheck(setup, lastCheck),
  ] };
}

function setupSummary(checks: DisplayCheck[], checking: boolean, hasResult: boolean, canRecheck: boolean) {
  if (checking) return 'Checking setup…';
  const verified = checks.filter(check => check.state === 'verified').length;
  const count = `${verified} of ${checks.length} verified`;
  const unfinished = checks.find(check => check.state === 'not_configured' || check.state === 'not_verified');
  if (unfinished) return unfinished.next ? `${count}. Next: ${unfinished.next}.` : count;
  if (verified === checks.length) return count;
  if (!hasResult && canRecheck) return count + '. Run a setup check.';
  return hasResult ? `${count}. Some steps could not be verified.` : `${count}. Checks are not available yet.`;
}

export function DotSetupGuide({ health, onRecheck, readOnly }: {
  health?: AgentHealthState;
  onRecheck?: () => void;
  readOnly?: boolean;
}) {
  const { checks, usingOAuth, lastCheck } = displayChecks(health);
  const checking = health?.status === 'checking';
  return (
    <details className="group min-w-0 rounded-md border border-slate-200 bg-slate-50/60 px-3 text-xs text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        <ChevronDown className="size-3.5 shrink-0 self-center transition-transform group-open:rotate-180" aria-hidden="true" />
        <span className="font-medium text-slate-900">Dot worker setup</span>
        <span className="min-w-0 text-slate-600" aria-live="polite">{setupSummary(checks, checking, Boolean(health), Boolean(onRecheck && !readOnly))}</span>
        {lastCheck && <RelativeTime value={lastCheck} prefix="Last checked for work:" className="min-w-0 text-slate-700" />}
      </summary>
      <div className="space-y-2 border-t border-slate-200 py-3">
        <ol className="space-y-2.5">
          {checks.map(({ label, description, state, verifiedText, setupText, notSeenText, extra }) => {
            const { icon: Icon, text, color } = appearances[state] ?? appearances.unknown;
            const status = (state === 'verified' ? verifiedText : state === 'not_configured' ? setupText : notSeenText && state === 'not_verified' ? notSeenText : undefined) ?? text;
            return (
              <li key={label} className="flex min-w-0 gap-2">
                <Icon className={`mt-px size-3.5 shrink-0 ${color}`} aria-hidden="true" />
                <div className="min-w-0">
                  <p className="flex flex-wrap gap-x-2"><span className="font-medium text-slate-900">{label}</span><span className={color}>{status}</span></p>
                  <p className="mt-0.5 text-slate-600">{description}</p>
                  {extra}
                </div>
              </li>
            );
          })}
        </ol>
        {!usingOAuth && <p>Registration alone does not confirm that the client is polling.</p>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <a href={DOT_SETUP_DOCS} target="_blank" rel="noopener noreferrer"
            className="inline-flex min-h-9 items-center rounded font-medium text-primary-700 underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600">Dot worker setup guide</a>
          {onRecheck && <button type="button" disabled={readOnly} aria-disabled={checking || undefined}
            onClick={() => { if (!checking && !readOnly) onRecheck(); }}
            className="min-h-9 rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 aria-disabled:cursor-wait aria-disabled:bg-slate-50 aria-disabled:text-slate-500 disabled:cursor-not-allowed">Check again</button>}
        </div>
      </div>
    </details>
  );
}

// Compatibility for the card while its health feedback is being moved inline.
export function DotSetupNotice({ status, onRecheck, readOnly }: {
  status?: AgentHealthResult['dotSetupStatus'];
  onRecheck?: () => void;
  readOnly: boolean;
}) {
  const title = status === 'worker_not_configured' ? 'Dot worker setup required'
    : status === 'repository_not_configured' ? 'No enabled repository for this Dot worker' : 'Could not verify Dot worker setup';
  return (
    <div className="mt-2 min-w-0 space-y-2">
      <p role="status" className="text-xs font-medium text-slate-700">{title}</p>
      <DotSetupGuide health={{ status: 'error', agentId: '', dotSetupStatus: status }} onRecheck={onRecheck} readOnly={readOnly} />
    </div>
  );
}
