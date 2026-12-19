import { useId } from 'react';
import { RefreshCw } from 'lucide-react';

export function DotStatusRefresh({ checking, onRefresh, readOnly, includesPendingWork }: {
  checking: boolean;
  onRefresh?: () => void;
  readOnly?: boolean;
  includesPendingWork?: boolean;
}) {
  const detail = useId();
  if (!onRefresh) return null;
  return (
    <div className="flex min-w-0 justify-end pt-1 text-xs">
      <span className="sr-only" id={detail}>
        {includesPendingWork ? 'Updates setup, activity, and pending work.' : 'Updates setup and activity.'}
        {' This does not start a worker or claim work.'}
      </span>
      <button type="button" aria-describedby={detail} disabled={readOnly} aria-disabled={checking || undefined}
        title="Refresh display only. Does not start the worker or claim work."
        onClick={() => { if (!checking && !readOnly) onRefresh(); }}
        className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 aria-disabled:cursor-wait aria-disabled:bg-slate-50 aria-disabled:text-slate-500 disabled:cursor-not-allowed">
        <RefreshCw className="size-3.5" aria-hidden="true" />
        Refresh status
      </button>
    </div>
  );
}
