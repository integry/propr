import { formatDateTime } from '../../utils/dateFormat';
import { taskLabelMode } from './taskKind';
import type { HistoryItem, TaskInfo } from './types';

export function diagnosticEvents(history: HistoryItem[], hasGrants: boolean) {
  return history.filter(item => item.metadata?.event === 'github.token_scope'
    ? !hasGrants
    : item.state?.toUpperCase() === 'PROCESSING');
}

/** The original events remain inspectable even when the timeline combines the phase. */
export function RunProgressDiagnostics({ events, taskInfo }: { events: HistoryItem[]; taskInfo?: TaskInfo | null }) {
  if (!events.length) return null;
  const phase = taskLabelMode(taskInfo) === 'review' ? 'Preparing Review' : 'Analyzing Request';
  return (
    <details className="rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-700">
      <summary className="cursor-pointer font-medium">Progress events <span className="text-xs font-normal text-slate-500">({events.length})</span></summary>
      <ol className="mt-2 divide-y divide-slate-100">
        {events.map((event, index) => (
          <li key={`${event.timestamp}:${index}`} className="flex flex-wrap gap-x-3 gap-y-0.5 py-1.5 text-xs">
            <time dateTime={event.timestamp} className="text-slate-500">{formatDateTime(event.timestamp) || 'Time unavailable'}</time>
            <span className="min-w-0 break-words">{event.reason || event.metadata?.description || phase}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}
