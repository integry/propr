import { ChevronDown } from 'lucide-react';
import type { AgentHealthResult } from '../../api/agentHealthApi';
import { RelativeTime } from '../../components/ui/RelativeTime';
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

export function DotPendingWork({ health }: { health?: AgentHealthState }) {
  const snapshot = health && 'agentId' in health ? health.dotPendingWork : undefined;
  const checking = health?.status === 'checking';
  const noHealth = health?.status === 'error' && !health.dotSetupChecks;
  return (
    <details className="group min-w-0 rounded-md border border-slate-200 bg-slate-50/60 px-3 text-xs text-slate-700">
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        <span className="inline-flex items-center gap-2 font-medium text-slate-900">
          <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
          Pending work
        </span>
        <span aria-live="polite" className="text-slate-600">{queueSummary(snapshot, checking, noHealth)}</span>
      </summary>
      <div className="space-y-2 border-t border-slate-200 py-3">
        {snapshot?.status === 'checked' ? <>
          {snapshot.entries.length > 0 && <ul className="divide-y divide-slate-200">
            {snapshot.entries.map(({ kind, enqueuedAt, eligibility }, index) =>
              <li key={`${enqueuedAt}:${index}`} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-0.5 py-1.5">
                <span className="font-medium text-slate-900">{workLabels[kind]}</span>
                <span className="min-w-0 text-right text-slate-600">{eligibilityLabels[eligibility]}</span>
                <RelativeTime value={enqueuedAt} prefix="Queued" titlePrefix="Queued" className="col-span-2 text-slate-600" />
              </li>)}
          </ul>}
          {snapshot.hasMore && <p>Showing the oldest {snapshot.entries.length} entries.</p>}
          <p>New assignments only. Eligibility does not confirm a live worker.</p>
        </> : !checking && <p>{snapshot?.status === 'unavailable' || noHealth
          ? 'Could not read the queue. Try refreshing status.'
          : 'Refresh status to check the queue.'}</p>}
      </div>
    </details>
  );
}
