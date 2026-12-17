import type { ReactNode } from 'react';
import { Check, ChevronDown, CircleHelp, Minus } from 'lucide-react';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import type { AgentHealthState } from './useAgentHealth';

const DOT_SETUP_DOCS = 'https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once';

type SetupState = 'verified' | 'not_configured' | 'not_verified' | 'unknown';
type DotSetupChecks = NonNullable<AgentHealthResult['dotSetupChecks']>;
type SetupCheck = { key: keyof DotSetupChecks; label: string; next: string; description: ReactNode };
const SETUP_CHECKS: SetupCheck[] = [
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

function setupChecks(health?: AgentHealthState): DotSetupChecks {
  if (health && 'dotSetupChecks' in health && health.dotSetupChecks) return health.dotSetupChecks;
  // Older instances can report registration and repository coverage, but not HTTPS or a client poll.
  const legacy = health && 'dotSetupStatus' in health ? health.dotSetupStatus : undefined;
  const workerRegistration = legacy === 'configured' ? 'verified'
    : legacy === 'worker_not_configured' || legacy === 'repository_not_configured' ? 'not_configured' : 'unknown';
  return { mcpHttps: 'unknown', workerRegistration, workerPolling: 'unknown' };
}

function setupSummary(checks: DotSetupChecks, checking: boolean, hasResult: boolean, canRecheck: boolean) {
  if (checking) return 'Checking setup…';
  const verified = SETUP_CHECKS.filter(({ key }) => checks[key] === 'verified').length;
  const count = `${verified} of ${SETUP_CHECKS.length} verified`;
  const unfinished = SETUP_CHECKS.find(({ key }) => checks[key] === 'not_configured' || checks[key] === 'not_verified');
  if (unfinished) return `${count}. Next: ${unfinished.next}.`;
  if (verified === SETUP_CHECKS.length) return count;
  if (!hasResult && canRecheck) return count + '. Run a setup check.';
  return hasResult ? `${count}. Some steps could not be verified.` : `${count}. Checks are not available yet.`;
}

export function DotSetupGuide({ health, onRecheck, readOnly }: {
  health?: AgentHealthState;
  onRecheck?: () => void;
  readOnly?: boolean;
}) {
  const checks = setupChecks(health);
  const checking = health?.status === 'checking';
  return (
    <details className="group min-w-0 rounded-md border border-slate-200 bg-slate-50/60 px-3 text-xs text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        <ChevronDown className="size-3.5 shrink-0 self-center transition-transform group-open:rotate-180" aria-hidden="true" />
        <span className="font-medium text-slate-900">Dot worker setup</span>
        <span className="min-w-0 text-slate-600" aria-live="polite">{setupSummary(checks, checking, Boolean(health), Boolean(onRecheck && !readOnly))}</span>
      </summary>
      <div className="space-y-2 border-t border-slate-200 py-3">
        <ol className="space-y-2.5">
          {SETUP_CHECKS.map(({ key, label, description }) => {
            const { icon: Icon, text, color } = appearances[checks[key]] ?? appearances.unknown;
            return (
              <li key={key} className="flex min-w-0 gap-2">
                <Icon className={`mt-px size-3.5 shrink-0 ${color}`} aria-hidden="true" />
                <div className="min-w-0">
                  <p className="flex flex-wrap gap-x-2"><span className="font-medium text-slate-900">{label}</span><span className={color}>{text}</span></p>
                  <p className="mt-0.5 text-slate-600">{description}</p>
                </div>
              </li>
            );
          })}
        </ol>
        <p>Registration alone does not confirm that the client is polling.</p>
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
