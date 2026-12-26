import { useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { Notification } from '@propr/shared';
import { RepositoryIcon } from '../../components/RepositoryIcon';
import { ReferenceChip } from '../../components/TaskList/ReferenceChips';
import { taskPath } from '../../components/TaskList/rowModel';
import { useSwipeToDismiss } from '../../hooks/useSwipeToDismiss';
import { formatDateTime } from '../../utils/dateFormat';
import { DetailLink } from '../InboxPageComponents';
import { triageTaskId } from '../Inbox/triageVerdict';
import { formatRelativeTime, notificationDisplayTitle, notificationKindLabel, notificationPullRequestUrl, notificationReference, notificationStatus } from '../inboxUtils';
import { FeedPreview } from './FeedPreview';
import type { FeedCurrentState } from './feedAttention';
import type { FeedGroup } from './feedModel';

export interface FeedActions {
  onDismiss: (id: string) => Promise<void>;
  onOpen: (id: string) => void;
  mutationsEnabled: boolean;
  onSelect?: (id: string) => void;
  selectedId?: string | null;
}

function FeedReference({ event, onOpen }: { event: Notification; onOpen: (id: string) => void }) {
  const reference = notificationReference(event);
  const prUrl = notificationPullRequestUrl(event);
  if (!reference) return null;
  return prUrl
    ? <a href={prUrl} target="_blank" rel="noopener noreferrer" onClick={() => onOpen(event.id)} aria-label={`${reference.label} on GitHub`} className="inline-flex flex-none items-center justify-center rounded-sm hover:underline focus-visible:outline-teal-500 touch:min-h-8 touch:min-w-8"><ReferenceChip title={reference.title}>{reference.label}</ReferenceChip></a>
    : <ReferenceChip title={reference.title}>{reference.label}</ReferenceChip>;
}

function EventControls({ event, actions }: { event: Notification; actions: FeedActions }) {
  if (!actions.mutationsEnabled) return null;
  return (
    <div className="flex flex-none items-center gap-1">
      {event.readAt === null && <button type="button" aria-label={`Mark read: ${event.title}`} title="Mark read" onClick={() => actions.onOpen(event.id)} className="flex h-9 w-9 items-center justify-center rounded-md text-muted hover:bg-slate-100 hover:text-teal-700 focus-visible:outline-teal-500">
        <Check className="h-4 w-4" aria-hidden="true" />
      </button>}
      {event.actions.includes('dismiss') && <button type="button" aria-label={`Dismiss ${event.title}`} title="Dismiss" onClick={() => void actions.onDismiss(event.id)} className="flex h-9 w-9 items-center justify-center rounded-md text-muted hover:bg-slate-100 hover:text-ink focus-visible:outline-teal-500">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>}
    </div>
  );
}

function EventTitle({ event, actions, compact }: { event: Notification; actions: FeedActions; compact?: boolean }) {
  const title = notificationDisplayTitle(event);
  const className = compact ? 'font-medium text-ink' : 'font-semibold text-ink';
  if (event.target.type === 'system_failure') return <span className={className}>{title}</span>;
  return <DetailLink notification={event} onOpen={actions.onOpen}
    onSelect={triageTaskId(event) !== null ? actions.onSelect : undefined} current={actions.selectedId === event.id}
    label={event.title} className={`${className} [overflow-wrap:anywhere] hover:text-teal-700 focus-visible:outline-teal-500`}>{title}</DetailLink>;
}

function EventTime({ event }: { event: Notification }) {
  return <time dateTime={event.occurredAt} title={formatDateTime(event.occurredAt)} className="whitespace-nowrap text-xs tabular-nums text-muted">{formatRelativeTime(event.occurredAt)}</time>;
}

function EventOutcome({ event }: { event: Notification }) {
  const status = notificationStatus(event);
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${status.textClassName}`} title={status.label}>
      <span className={`h-1.5 w-1.5 flex-none rounded-full ${status.className}`} aria-hidden="true" />
      {notificationKindLabel(event)}{event.kind === 'review' && status.label !== 'Review' ? ` · ${status.label}` : ''}
    </span>
  );
}

function PastEvent({ event, actions }: { event: Notification; actions: FeedActions }) {
  return (
    <article aria-label={event.title} className="flex min-w-0 gap-2 border-t border-hairline px-3 py-3 sm:px-5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <EventOutcome event={event} />
          <EventTime event={event} />
        </div>
        <h4 className="mt-1 text-sm"><EventTitle event={event} actions={actions} compact /></h4>
        <p className="mt-1 whitespace-pre-line text-xs leading-5 text-muted [overflow-wrap:anywhere]">{event.body}</p>
      </div>
      <EventControls event={event} actions={actions} />
    </article>
  );
}

function EventBody({ body }: { body: string }) {
  const [fullBody, setFullBody] = useState(false);
  if (!body) return null;
  const canExpand = body.length > 200 || body.split('\n').length > 3;
  return <><p className={`mt-1 whitespace-pre-line text-sm leading-6 text-slate-600 [overflow-wrap:anywhere] ${fullBody || !canExpand ? '' : 'line-clamp-3'}`}>{body}</p>
    {canExpand && <button type="button" onClick={() => setFullBody(value => !value)} aria-expanded={fullBody} className="mt-1 text-xs font-medium text-teal-700 hover:underline focus-visible:outline-teal-500">{fullBody ? 'Show less' : 'Read more'}</button>}</>;
}

function CurrentState({ current, attention }: { current?: FeedCurrentState; attention: boolean }) {
  if (!current?.identity) return null;
  return <div className={`mt-3 flex flex-wrap items-center gap-2 rounded-md px-2.5 py-2 text-xs ${attention ? 'bg-amber-50 text-amber-900' : 'bg-slate-50 text-slate-600'}`}>
    <span className="font-medium">{attention ? 'Needs attention · ' : 'Current · '}{current.label}</span>
    {current.taskId && <Link to={taskPath(current.taskId)} className="font-medium underline underline-offset-2 focus-visible:outline-teal-500">View current run</Link>}
  </div>;
}

interface FeedEntryProps { group: FeedGroup; actions: FeedActions; current?: FeedCurrentState; attention: boolean }

function LatestEvent({ group, actions, current, attention }: FeedEntryProps) {
  const event = group.latest;
  const swipe = useSwipeToDismiss(actions.mutationsEnabled && event.actions.includes('dismiss'), () => void actions.onDismiss(event.id));
  const isSystem = event.target.type === 'system_failure';
  const unread = event.readAt === null;
  return (
      <div className="relative overflow-hidden" style={{ touchAction: actions.mutationsEnabled ? 'pan-y' : undefined }} {...swipe.handlers}>
        <article aria-label={event.title} style={{ transform: `translate3d(${swipe.offset}px,0,0)` }}
          className={`bg-white p-3 sm:p-5 transition-transform motion-reduce:transition-none ${swipe.dragging ? 'duration-0' : 'duration-200 ease-out'}`}>
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 flex-none items-center justify-center rounded-lg border border-hairline bg-slate-50" aria-hidden="true">
              {isSystem ? <span className="text-sm font-bold text-slate-600">!</span> : <RepositoryIcon repository={group.repository} className="h-5 w-5" />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span title={group.repository} className="min-w-0 text-sm font-medium text-slate-700 [overflow-wrap:anywhere]">{group.repository}</span>
                <FeedReference event={event} onOpen={actions.onOpen} />
                {group.unread > 0 && <span className="inline-flex items-center gap-1 rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-800" title={`${group.unread} unread updates in this group`}>
                  <span className="h-1.5 w-1.5 rounded-full bg-teal-600" aria-hidden="true" />{group.unread === 1 && unread ? 'New' : `${group.unread} unread`}
                </span>}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1"><EventOutcome event={event} /><EventTime event={event} /></div>
            </div>
            <EventControls event={event} actions={actions} />
          </div>
          <div className="mt-3 min-w-0 sm:pl-12">
            <h3 className={`text-[15px] leading-6 ${unread ? 'font-semibold' : 'font-medium'}`}>
              <EventTitle event={event} actions={actions} />
            </h3>
            <EventBody body={event.body} />
            <CurrentState current={current} attention={attention} />
            <FeedPreview events={group.events} />
          </div>
        </article>
      </div>
  );
}

export function FeedEntry(props: FeedEntryProps) {
  const { group, actions } = props;
  const [expanded, setExpanded] = useState(false);
  const selectedHistory = group.events.slice(1).some(item => item.id === actions.selectedId);
  const showHistory = expanded || selectedHistory;
  const selected = actions.selectedId === group.latest.id;
  return (
    <section className={`min-w-0 overflow-hidden rounded-xl border bg-white shadow-sm ${selected ? 'border-teal-500' : 'border-hairline'}`}>
      <LatestEvent key={group.latest.id} {...props} />
      {group.events.length > 1 && <>
        <button type="button" aria-expanded={showHistory} onClick={() => setExpanded(value => !value)} className="flex min-h-11 w-full items-center gap-2 border-t border-hairline px-3 py-2 text-left text-xs font-medium text-slate-600 hover:bg-slate-50 focus-visible:outline-teal-500 sm:px-5">
          <ChevronDown className={`h-4 w-4 transition-transform ${showHistory ? 'rotate-180' : ''}`} aria-hidden="true" />
          {showHistory ? 'Hide earlier activity' : `Show ${group.events.length - 1} earlier ${group.events.length === 2 ? 'update' : 'updates'}`}
          <span className="ml-auto tabular-nums text-muted">{group.events.length} updates</span>
        </button>
        {showHistory && <div className="bg-slate-50/60">{group.events.slice(1).map(item => <PastEvent key={item.id} event={item} actions={actions} />)}</div>}
      </>}
    </section>
  );
}
