import { Bell, CheckCircle2 } from 'lucide-react';
import { FeedEntry, type FeedActions } from './FeedEntry';
import { feedDays, type FeedGroup, type FeedKindFilter, type FeedView as FeedMode } from './feedModel';
import type { FeedCurrentState } from './feedAttention';

const KINDS: ReadonlyArray<{ value: FeedKindFilter; label: string }> = [
  { value: 'all', label: 'All types' }, { value: 'task', label: 'Tasks' }, { value: 'review', label: 'Reviews' },
  { value: 'pull_request', label: 'Pull requests' }, { value: 'plan', label: 'Plans' }, { value: 'indexing', label: 'Indexing' }, { value: 'system_failure', label: 'System' },
];

const chip = (selected: boolean) => `inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs sm:px-3 sm:text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 ${selected
  ? 'border-teal-200 bg-teal-50 text-teal-800'
  : 'border-hairline bg-white text-slate-600 hover:bg-slate-50 hover:text-ink'}`;

interface FilterProps {
  view: FeedMode;
  setView: (mode: FeedMode) => void;
  kind: FeedKindFilter;
  setKind: (kind: FeedKindFilter) => void;
  repository: string;
  setRepository: (repo: string) => void;
  repositories: readonly { value: string; label: string }[];
  count: number;
  checking: boolean;
  unavailable: number;
}

export function FeedFilters({ view, setView, kind, setKind, repository, setRepository, repositories, count, checking, unavailable }: FilterProps) {
  return <section aria-label="Feed filters" className="space-y-2 pb-4">
    <div role="group" aria-label="Activity view" className="flex flex-wrap gap-1.5 sm:gap-2">
      <button type="button" aria-pressed={view === 'all'} onClick={() => setView('all')} className={chip(view === 'all')}>All activity</button>
      <button type="button" aria-pressed={view === 'unread'} onClick={() => setView('unread')} className={chip(view === 'unread')}><Bell className="h-3.5 w-3.5 sm:h-4 sm:w-4" aria-hidden="true" /> Unread</button>
      <button type="button" aria-pressed={view === 'attention'} onClick={() => setView('attention')} className={chip(view === 'attention')} title="Current state verified for loaded groups only" aria-label={`Needs attention, ${checking ? 'checking' : count + ' verified loaded groups'}`}>
        Needs attention <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold tabular-nums text-amber-900">{checking ? '…' : count}</span>
      </button>
    </div>
    <div className="grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap">
      <label className="flex min-w-0 max-w-full items-center gap-2 text-xs font-medium text-muted">
        <span className="sr-only sm:not-sr-only">Repository</span>
        <select aria-label="Repository" value={repository} onChange={event => setRepository(event.target.value)} className="min-h-9 w-full min-w-0 max-w-full rounded-lg sm:w-auto border border-hairline bg-white px-2 text-sm text-slate-700 focus-visible:outline-teal-600">
          <option value="all">All repositories</option>
          {repositories.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 max-w-full items-center gap-2 text-xs font-medium text-muted">
        <span className="sr-only sm:not-sr-only">Type</span>
        <select aria-label="Activity type" value={kind} onChange={event => setKind(event.target.value as FeedKindFilter)} className="min-h-9 w-full min-w-0 max-w-full rounded-lg sm:w-auto border border-hairline bg-white px-2 text-sm text-slate-700 focus-visible:outline-teal-600">
          {KINDS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>

    </div>
    {view === 'attention' && <p className="text-xs text-muted" role="status">{checking ? 'Checking current states…' : `${count} verified among loaded groups${unavailable ? ` · ${unavailable} not verified` : ''}`}</p>}
  </section>;
}

export function FeedList({ groups, actions, states, attention }: {
  groups: readonly FeedGroup[];
  actions: FeedActions;
  states: ReadonlyMap<string, FeedCurrentState>;
  attention: ReadonlySet<string>;
}) {
  const days = feedDays(groups);
  const loadedUnread = groups.reduce((sum, group) => sum + group.unread, 0);
  return (
    <div className="space-y-5">
      {loadedUnread > 0 && <div className="flex items-center gap-3 rounded-lg border border-teal-100 bg-teal-50/60 px-3 py-2.5 text-sm text-teal-900">
        <Bell className="h-4 w-4 flex-none" aria-hidden="true" />
        <span className="font-medium">Unread updates</span>
        <span className="font-normal text-teal-700">{loadedUnread} in this view</span>
      </div>}
      {days.map(day => <section key={day.key} aria-label={day.label} className="space-y-3">
        <h2 className="flex items-center gap-3 px-1 text-xs font-semibold text-slate-600">
          {day.label}<span className="h-px flex-1 bg-hairline" aria-hidden="true" />
        </h2>
        {day.groups.map(group => <FeedEntry key={group.key} group={group} actions={actions} current={states.get(group.key)} attention={attention.has(group.key)} />)}
      </section>)}
    </div>
  );
}

export function FeedEmpty({ view, checking, hasMore }: { view: FeedMode; checking: boolean; hasMore: boolean }) {
  return <div className="rounded-xl border border-hairline bg-white px-4 py-10 text-center">
    <CheckCircle2 className="mx-auto h-7 w-7 text-slate-400" aria-hidden="true" />
    <h2 className="mt-3 text-sm font-semibold text-ink">{checking && view === 'attention' ? 'Checking current activity' : view === 'attention' ? 'No verified attention needed' : 'No matching updates'}</h2>
    <p className="mt-1 text-sm text-muted">{hasMore ? 'Load more to check older updates.' : 'Try a different filter to see other activity.'}</p>
  </div>;
}
