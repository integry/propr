import type { ReactNode } from 'react';
import { Check, ChevronDown, CircleHelp, Minus } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import { formatDateTime, formatRelativeTime, parseDate } from '../../utils/dateFormat';
import { DotWorkerEndpointCopy } from './DotWorkerEndpointCopy';
import type { AgentHealthState } from './useAgentHealth';

const DOT_SETUP_DOCS = 'https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once';
type SetupState = 'verified' | 'not_configured' | 'not_verified' | 'unknown';
type DotSetupChecks = NonNullable<AgentHealthResult['dotSetupChecks']>;
type SetupCheck = { label: string; state: SetupState; status?: string; help?: ReactNode; control?: ReactNode };

const appearances = {
  verified: { text: 'Verified', icon: Check, color: 'text-teal-700' },
  not_configured: { text: 'Needs setup', icon: Minus, color: 'text-slate-700' },
  not_verified: { text: 'No recent activity', icon: CircleHelp, color: 'text-slate-600' },
  unknown: { text: 'Unverified', icon: CircleHelp, color: 'text-slate-600' },
} satisfies Record<SetupState, { text: string; icon: typeof Check; color: string }>;

function legacySetupChecks(health?: AgentHealthState): DotSetupChecks {
  if (health && 'dotSetupChecks' in health && health.dotSetupChecks) return health.dotSetupChecks;
  // Older instances report registration and repository coverage, not HTTPS or a client poll.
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

function authorizationCheck(setup: AgentHealthResult['dotWorkerSetup']): SetupCheck {
  const authorization = setup?.oauthAuthorization;
  if (authorization === 'authorized') {
    return { label: 'Worker authorization', state: 'verified', status: 'Authorized' };
  }
  if (authorization === 'unknown' || !authorization) {
    return { label: 'Worker authorization', state: 'unknown', help: 'Refresh to check authorization.' };
  }
  return {
    label: 'Worker authorization', state: 'not_configured',
    status: authorization === 'disabled' ? 'Unavailable' : 'Needs authorization',
    help: authorization === 'disabled'
      ? 'Allow Execute in this instance’s MCP settings.'
      : 'Sign in to ProPR. An instance admin must allow Dot worker access.',
  };
}

function oauthActivity(setup: AgentHealthResult['dotWorkerSetup'], lastCheck: Date | null): SetupCheck {
  // Neither legacy bearer activity nor stale OAuth evidence after revocation counts here.
  const authorization = setup?.oauthAuthorization;
  if (authorization === 'disabled' || authorization === 'not_authorized') {
    return { label: 'Worker activity', state: 'not_configured', status: 'Authorization required' };
  }
  if (authorization !== 'authorized') return { label: 'Worker activity', state: 'unknown' };
  const polling = setup?.oauthPolling;
  if (polling === 'recent') {
    return { label: 'Worker activity', state: 'verified', status: 'Recent activity',
      help: 'Recent activity does not confirm a live connection.' };
  }
  return {
    label: 'Worker activity', state: polling === 'not_seen' ? 'not_verified' : 'unknown',
    help: lastCheck ? undefined : <>To check for work in an open chat, say <code className="[overflow-wrap:anywhere]">start propr loop in foreground</code>.</>,
  };
}

function missingRepository({ legacy, readOnly }: { legacy: boolean; readOnly: boolean }): SetupCheck {
  const scope = legacy ? ' covered by this worker’s registration' : '';
  return {
    label: 'Repository access', state: 'not_configured', status: 'Needs repository',
    help: readOnly ? `Ask an administrator to enable a monitored repository${scope}.`
      : <>Enable a monitored repository{scope} in <Link to="/repositories"
        className="rounded font-medium text-primary-700 underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600">Repositories</Link>.</>,
  };
}

function blockedActivity(label: string): SetupCheck {
  return { label, state: 'not_configured', status: 'Repository required' };
}

function legacyDisplay(health: AgentHealthState | undefined, { repoBlocked, readOnly, usingLegacyRegistration }: {
  repoBlocked: boolean; readOnly: boolean; usingLegacyRegistration: boolean;
}) {
  const { mcpHttps, workerRegistration, workerPolling } = legacySetupChecks(health);
  const steps: SetupCheck[] = [
    { label: 'HTTPS MCP endpoint', state: mcpHttps,
      help: mcpHttps !== 'verified' ? 'Enable this instance’s MCP endpoint over HTTPS.' : undefined },
    // A legacy registration exists even if none of its repositories are enabled.
    { label: 'Worker registration', state: repoBlocked && usingLegacyRegistration ? 'verified' : workerRegistration,
      help: !repoBlocked && workerRegistration === 'not_configured' ? 'Register a worker for an enabled, monitored repository.' : undefined },
  ];
  if (repoBlocked) {
    return { steps: [...steps, missingRepository({ legacy: usingLegacyRegistration, readOnly })],
      activity: blockedActivity('Client polling'), lastCheck: null };
  }
  const activity: SetupCheck = {
    label: 'Client polling', state: workerPolling, status: workerPolling === 'verified' ? 'Recent activity' : undefined,
    help: workerPolling !== 'verified' ? <>Use this instance’s <code>/api/mcp</code> endpoint and start the external worker loop.</> : 'Registration does not confirm a live connection.',
  };
  return { steps, activity, lastCheck: null };
}

function displayChecks(health: AgentHealthState | undefined, readOnly: boolean) {
  const result = health && 'agentId' in health ? health : undefined;
  const setup = result?.dotWorkerSetup;
  const repoBlocked = result?.dotSetupStatus === 'repository_not_configured';
  const endpoint = trustedDotWorkerEndpoint(setup?.endpointUrl);
  const authorized = setup?.oauthAuthorization === 'authorized';
  if (!endpoint) return legacyDisplay(health, { repoBlocked, readOnly, usingLegacyRegistration: !authorized });
  const steps: SetupCheck[] = [
    { label: 'Dot worker endpoint', state: 'verified', status: 'Configured',
      help: 'Add this URL as a separate MCP connection in your client.',
      control: <DotWorkerEndpointCopy endpoint={endpoint} /> },
    authorizationCheck(setup),
  ];
  if (repoBlocked) {
    return { steps: [...steps, missingRepository({ legacy: !authorized, readOnly })],
      activity: blockedActivity('Worker activity'), lastCheck: null };
  }
  const lastCheck = authorized ? parseDate(setup.lastOAuthPollAt) : null;
  // The aggregate may be "configured" solely because a legacy worker is eligible.
  // Only current OAuth evidence or an aggregate without verified legacy registration
  // can confirm coverage for the OAuth connection.
  const legacyRegistration = result?.dotSetupChecks?.workerRegistration;
  const oauthCovered = result?.dotSetupStatus === 'configured'
    && (legacyRegistration === 'not_configured' || legacyRegistration === 'unknown'
      || setup?.oauthPolling === 'recent' || Boolean(lastCheck));
  if (authorized && !oauthCovered) {
    steps.push({ label: 'Repository access', state: 'unknown' });
    return { steps, activity: { label: 'Worker activity', state: 'unknown' } satisfies SetupCheck, lastCheck: null };
  }
  return { steps, activity: oauthActivity(setup, lastCheck), lastCheck };
}

function setupSummary(steps: SetupCheck[], checking: boolean, hasResult: boolean) {
  if (checking) return 'Checking…';
  if (!hasResult) return 'Not checked';
  if (steps.every(step => step.state === 'verified')) return 'Setup complete';
  const missing = steps.find(step => step.state === 'not_configured');
  return missing?.status ?? (missing ? 'Needs setup' : 'Setup unverified');
}

function StepRow({ label, state, status, help, control }: SetupCheck) {
  const { icon: Icon, text, color } = appearances[state] ?? appearances.unknown;
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 px-0 py-2.5">
      <span className="min-w-0 font-medium text-slate-900">{label}</span>
      <span className={`inline-flex max-w-full items-baseline justify-self-end gap-1 text-right ${color}`}>
        <Icon className="size-3.5 shrink-0 self-center" aria-hidden="true" />
        {status ?? text}
      </span>
      {help && <p className="col-span-2 min-w-0 text-slate-600">{help}</p>}
      {control && <div className="col-span-2 min-w-0">{control}</div>}
    </li>
  );
}

function LastWorkCheck({ value }: { value: Date }) {
  const relative = formatRelativeTime(value);
  const exact = `Last checked for work: ${formatDateTime(value)} (local time)`;
  return (
    <span className="whitespace-nowrap text-slate-600">
      <time dateTime={value.toISOString()} title={exact} aria-hidden="true">Last checked {relative}</time>
      <span className="sr-only">{exact}</span>
    </span>
  );
}

export function DotSetupGuide({ health, readOnly = false }: { health?: AgentHealthState; readOnly?: boolean }) {
  const { steps, activity, lastCheck } = displayChecks(health, readOnly);
  const checking = health?.status === 'checking';
  return (
    <details className="group min-w-0 rounded-md border border-slate-200 bg-slate-50/60 px-3 text-xs text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        <span className="inline-flex items-center gap-2 font-medium text-slate-900">
          <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
          Dot worker setup
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-600">
          <span aria-live="polite">{setupSummary(steps, checking, Boolean(health && 'agentId' in health))}</span>
          {lastCheck && <LastWorkCheck value={lastCheck} />}
        </span>
      </summary>
      <div className="border-t border-slate-200">
        {checking ? <p className="py-2.5 text-slate-600">Refreshing worker status…</p> : (
          <>
            <ul aria-label="Setup requirements" className="divide-y divide-slate-200">
              {steps.map(step => <StepRow key={step.label} {...step} />)}
            </ul>
            <ul aria-label="Activity" className="border-t border-slate-200">
              <StepRow {...activity} />
            </ul>
          </>
        )}
        <a href={DOT_SETUP_DOCS} target="_blank" rel="noopener noreferrer"
          className="inline-flex min-h-9 items-center rounded font-medium text-primary-700 underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600">Dot worker setup guide</a>
      </div>
    </details>
  );
}
