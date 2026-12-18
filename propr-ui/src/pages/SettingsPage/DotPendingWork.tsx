import { ChevronDown } from 'lucide-react';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import { RelativeTime } from '../../components/ui/RelativeTime';
import { AgentHealthAction } from './AgentHealthNotice';
import type { AgentHealthState } from './useAgentHealth';

type Snapshot = AgentHealthResult['dotPendingWork'];

const workLabels = { execute: 'Implementation', analyze: 'Analysis', plan: 'Plan', merge: 'Conflict resolution', review: 'PR review' };
const eligibilityLabels = { eligible: 'Awaiting pickup', not_claimable: 'No eligible worker', unknown: 'Worker eligibility unverified' };

function queueSummary(snapshot: Snapshot, checking: boolean, noHealth: boolean) {
  if (checking) return 'Checking…';
  if (!snapshot) return noHealth ? 'Unavailable' : 'Not checked';
  if (snapshot.status === 'unavailable') return 'Unavailable';
  if (!snapshot.entries.length) return 'No pending work';
  return `${snapshot.entries.length}${snapshot.hasMore ? '+' : ''} pending`;
}

export function DotPendingWork({ health, onRecheck }: { health?: AgentHealthState; onRecheck?: () => void }) {
  const snapshot = health && 'agentId' in health ? health.dotPendingWork : undefined;
  const checking = health?.status === 'checking';
  const noHealth = health?.status === 'error' && !health.dotSetupChecks;
  return (
    <details className="group min-w-0 rounded-md border border-slate-200 bg-slate-50/60 px-3 text-xs text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        <ChevronDown className="size-3.5 shrink-0 self-center transition-transform group-open:rotate-180" aria-hidden="true" />
        <span className="font-medium text-slate-900">Pending work</span>
        <span aria-live="polite" className="text-slate-600">{queueSummary(snapshot, checking, noHealth)}</span>
      </summary>
      <div className="space-y-2 border-t border-slate-200 py-3">
        {snapshot?.status === 'checked' ? <>
          {snapshot.entries.length > 0 && <ul className="divide-y divide-slate-200">
            {snapshot.entries.map(({ kind, enqueuedAt, eligibility }, index) =>
              <li key={`${enqueuedAt}:${index}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5">
                <span className="font-medium text-slate-900">{workLabels[kind]}</span>
                <RelativeTime value={enqueuedAt} prefix="Queued" titlePrefix="Queued" className="text-slate-600" />
                <span className="text-slate-600">{eligibilityLabels[eligibility]}</span>
              </li>)}
          </ul>}
          {snapshot.hasMore && <p>Showing the oldest {snapshot.entries.length} entries.</p>}
          <p>New assignments only. Worker eligibility does not mean a client is connected or checking this type of work.</p>
        </> : !checking && <p>{snapshot?.status === 'unavailable' || noHealth
          ? 'Could not read the pending queue. Check again in a moment.'
          : 'Check for new assignments waiting to be picked up.'}</p>}
        {onRecheck && <AgentHealthAction onClick={onRecheck} disabled={checking}>Check pending work</AgentHealthAction>}
      </div>
    </details>
  );
}
