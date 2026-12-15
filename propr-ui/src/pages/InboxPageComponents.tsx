import { formatDateTime } from '../utils/dateFormat';
import { PreviewThumbnails } from '../components/PreviewMedia';
import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { isNotificationPreviewEligible, type Notification } from '@propr/shared';
import {
  ChevronDown,
  Inbox,
  RefreshCw,
  WifiOff,
  X,
} from 'lucide-react';
import { ListRepository } from '../components/ui/RepositoryChip';
import { ReferenceChip } from '../components/TaskList/ReferenceChips';
import { ListSkeleton } from '../components/ui/Skeleton';
import { triageTaskId } from './Inbox/triageVerdict';
import {
  formatRelativeTime,
  notificationDisplayTitle,
  notificationHref,
  notificationKindLabel,
  notificationReference,
  notificationPullRequestUrl,
  notificationRepository,
  notificationStatus,
  repositoryParts,
  type NotificationStatus,
  type NotificationStatusShape,
} from './inboxUtils';

// Separator dot between metadata items, as in the task context strip.
const Dot: React.FC = () => (
  <span className="flex-none text-slate-300" aria-hidden="true">·</span>
);

function DetailLink({
  notification,
  label,
  className,
  children,
  onOpen,
  onSelect,
  current,
}: {
  notification: Notification;
  label: string;
  className: string;
  children: React.ReactNode;
  onOpen: (id: string) => void;
  /** Takes a plain click instead of navigating; modified and middle clicks still open the destination. */
  onSelect?: (id: string) => void;
  current?: boolean;
}) {
  const href = notificationHref(notification);
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (onSelect && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      onSelect(notification.id);
      return;
    }
    onOpen(notification.id);
  };
  if (/^https?:\/\//i.test(href)) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" onClick={handleClick} aria-label={label} aria-current={current ? 'true' : undefined} className={className}>
        {children}
      </a>
    );
  }
  return (
    <Link to={href} onClick={handleClick} aria-label={label} aria-current={current ? 'true' : undefined} className={className}>
      {children}
    </Link>
  );
}

/** System rows have no better destination, so clicking expands the full message. */
function expandsInPlace(notification: Notification): boolean {
  return notification.target.type === 'system_failure';
}

const SWIPE_DISMISS_THRESHOLD = 96;

function useSwipeToDismiss(enabled: boolean, onDismiss: () => void) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    horizontal: boolean | null;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const finish = (commit: boolean, deltaX = 0) => {
    const wasHorizontal = gestureRef.current?.horizontal === true;
    gestureRef.current = null;
    setDragging(false);
    if (wasHorizontal) {
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 250);
    }
    if (commit) {
      setOffset(Math.sign(deltaX) * Math.max(window.innerWidth, 480));
      onDismiss();
    } else {
      setOffset(0);
    }
  };

  const handlers = {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!enabled || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return;
      gestureRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        horizontal: null,
      };
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const deltaX = event.clientX - gesture.startX;
      const deltaY = event.clientY - gesture.startY;
      if (gesture.horizontal === null && Math.max(Math.abs(deltaX), Math.abs(deltaY)) >= 8) {
        gesture.horizontal = Math.abs(deltaX) > Math.abs(deltaY) * 1.15;
        if (!gesture.horizontal) {
          finish(false);
          return;
        }
        // Capture only once the gesture is a swipe so taps still reach links and buttons.
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setDragging(true);
      }
      if (gesture.horizontal) {
        event.preventDefault();
        setOffset(deltaX);
      }
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (gesture?.pointerId !== event.pointerId) return;
      const deltaX = event.clientX - gesture.startX;
      finish(gesture.horizontal === true && Math.abs(deltaX) >= SWIPE_DISMISS_THRESHOLD, deltaX);
    },
    onPointerCancel: () => finish(false),
    onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
      if (!suppressClickRef.current) return;
      suppressClickRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  return { offset, dragging, handlers };
}

const STATUS_SHAPE_CLASS: Record<NotificationStatusShape, string> = {
  circle: 'h-2 w-2 rounded-full',
  diamond: 'h-[7px] w-[7px] rotate-45 rounded-[1px]',
  square: 'h-2 w-2 rounded-[1px]',
  triangle: 'h-2.5 w-2.5 [clip-path:polygon(50%_0,100%_100%,0_100%)]',
};

/** Status mark whose colour and shape carry the notification's state. */
const StatusMark: React.FC<{ status: NotificationStatus; unread: boolean }> = ({ status, unread }) => {
  const label = unread ? `Unread · ${status.label}` : status.label;
  return (
    <span className="inline-flex h-4 w-3 flex-none items-center justify-center" role="img" aria-label={label} title={status.label}>
      <span className={`${STATUS_SHAPE_CLASS[status.shape]} ${status.className}`} />
    </span>
  );
};

/** "integry/propr" in full on desktop; phones drop the owner rather than truncate the name. */
const RepositoryName: React.FC<{ repository: string; compact: boolean }> = ({ repository, compact }) => {
  const { owner, name } = repositoryParts(repository);
  return <ListRepository repository={repository} label={<>
    {!compact && owner && <span className="hidden sm:inline">{owner}</span>}
    {name}
  </>} />;
};

/*
 * Each row is one grid, so every element renders once and only moves between
 * layouts. Phones stack status, time and dismiss, the title and summary (two
 * lines each), then the PR chip and repository beside the preview. Desktop
 * clusters status · chip · repository · time on the left above the title and
 * summary; the fixed-width right rail holds only the preview and dismiss, so
 * every row's text ends on the same edge. Rows carry no commands: those live
 * in the triage verdict and on the run in Tasks. The time column only needs
 * its min-content width: max-content also measures the spanning recap and can
 * squeeze the status and repository to zero on tablets.
 */
const ROW_GRID = 'grid grid-cols-[minmax(0,1fr)_auto_auto] sm:grid-cols-[auto_minmax(0,max-content)_minmax(min-content,1fr)_4rem_2rem]';
const TEXT_SPAN = 'col-start-1 col-span-3 min-w-0 pl-[18px]';

/** The row open in the verdict: a teal rule and a teal tint, so it reads at a glance beside the pane. */
const SELECTED_ROW = 'bg-teal-50 shadow-[inset_4px_0_0_0_#0d9488]';

/** The phone layout: every `sm:` class dropped, for rows in the narrow queue beside the triage verdict. */
const phoneLayout = (classes: string): string => classes.split(/\s+/).filter(name => !name.startsWith('sm:')).join(' ');

interface InboxCardProps {
  notification: Notification;
  onDismiss: (id: string) => Promise<void>;
  onOpen: (id: string) => void;
  mutationsEnabled: boolean;
  /** The notification open in the triage pane beside the queue. */
  selectedId?: string | null;
  /**
   * On wide screens a row backed by a task opens its verdict beside the queue
   * on a plain click; rows without a task (plans, goals' GitHub links) still
   * open their destination directly.
   */
  onSelect?: (id: string) => void;
  /** Lays the row out as on phones, for the narrow queue beside an open verdict. */
  compact?: boolean;
}

export const InboxCard: React.FC<InboxCardProps> = ({ notification, onDismiss, onOpen, mutationsEnabled, selectedId, onSelect, compact = false }) => {
  const rowLayout = compact ? phoneLayout : (classes: string) => classes;
  const unread = notification.readAt === null;
  const status = notificationStatus(notification);
  const canDismiss = mutationsEnabled && notification.actions.includes('dismiss');
  const [expanded, setExpanded] = useState(false);
  const dismiss = () => { void onDismiss(notification.id); };
  const swipe = useSwipeToDismiss(canDismiss, dismiss);
  const inPlace = expandsInPlace(notification);
  const reference = notificationReference(notification);
  const pullRequestUrl = notificationPullRequestUrl(notification);
  // The title link stretches over the whole row; the chip and dismiss sit above it.
  const targetClass = 'text-left after:absolute after:inset-0 after:content-[""] focus:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-teal-500';
  const title = notificationDisplayTitle(notification);
  // System rows are grouped under the System heading, so their titles are not headings.
  const Title = inPlace ? 'div' : 'h3';
  const selected = selectedId === notification.id;
  const selectsVerdict = onSelect && triageTaskId(notification) !== null ? onSelect : undefined;
  // Keyboard steps through the queue can land below the fold of its own scroll pane.
  const articleRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selected) articleRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  return (
    <div
      className="relative overflow-hidden border-b border-slate-200"
      style={{ touchAction: canDismiss ? 'pan-y' : undefined }}
      {...swipe.handlers}
    >
      <article
        ref={articleRef}
        aria-label={notification.title}
        style={{ transform: `translate3d(${swipe.offset}px, 0, 0)` }}
        className={rowLayout(`relative ${ROW_GRID} min-w-0 items-center px-3 py-3 transition-transform motion-reduce:transition-none sm:px-4 sm:py-2 ${
          selected ? SELECTED_ROW : 'bg-white hover:bg-slate-50 focus-within:bg-slate-50'
        } ${
          swipe.dragging ? 'duration-0' : 'duration-200 ease-out'
        }`)}
      >
        <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-x-1.5 text-xs leading-5 text-slate-500">
          <StatusMark status={status} unread={unread} />
          <span className={`min-w-0 truncate font-medium ${status.textClassName}`}>{notificationKindLabel(notification)}</span>
        </span>
        <span className={rowLayout(`col-start-2 row-start-1 flex items-center gap-x-1.5 justify-self-end whitespace-nowrap pl-2 text-xs leading-5 tabular-nums text-muted sm:col-start-3 sm:mr-0 sm:justify-self-start sm:pl-1.5 ${canDismiss ? 'mr-3' : ''}`)}>
          <span className={rowLayout('hidden sm:inline')}><Dot /></span>
          <time dateTime={notification.occurredAt} title={formatDateTime(notification.occurredAt)}>
            {formatRelativeTime(notification.occurredAt)}
          </time>
        </span>
        <Title className={rowLayout(`${TEXT_SPAN} row-start-2 mt-1 text-sm leading-5 [overflow-wrap:anywhere] sm:mt-0.5 ${
          expanded ? '' : 'line-clamp-2 sm:line-clamp-1'
        } ${unread ? 'font-semibold text-ink' : 'font-medium text-slate-700'}`)}>
          {inPlace ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => { setExpanded(value => !value); onOpen(notification.id); }}
              className={targetClass}
            >
              {title}
            </button>
          ) : (
            <DetailLink
              notification={notification}
              onOpen={onOpen}
              onSelect={selectsVerdict}
              current={selected}
              label={notification.title}
              className={targetClass}
            >
              {title}
            </DetailLink>
          )}
        </Title>
        <p className={rowLayout(`${TEXT_SPAN} row-start-3 mt-0.5 text-[13px] leading-5 text-muted [overflow-wrap:anywhere] sm:leading-4 ${
          expanded ? 'whitespace-pre-line' : 'line-clamp-2 sm:line-clamp-1'
        }`)}>
          {notification.body}
        </p>
        {/* Phones keep the chip and preview on one line, truncating the repository if they must; desktop grids both cells. */}
        <div className={rowLayout('col-start-1 col-span-3 row-start-4 mt-2 flex min-w-0 items-center gap-x-3 sm:contents')}>
          <span className={rowLayout('flex min-w-0 items-center gap-x-1.5 pl-[18px] text-xs leading-5 text-slate-500 sm:col-start-2 sm:row-start-1 sm:pl-1.5')}>
            {reference && (
              <>
                <span className={rowLayout('hidden sm:inline')}><Dot /></span>
                {pullRequestUrl ? (
                  <a href={pullRequestUrl} target="_blank" rel="noopener noreferrer"
                    onClick={() => onOpen(notification.id)}
                    className="touch-hit relative z-10 flex-none rounded-sm hover:underline focus-visible:outline-teal-500"
                    aria-label={`${reference.label} on GitHub`}>
                    <ReferenceChip title={reference.title}>{reference.label}</ReferenceChip>
                  </a>
                ) : <span className="flex-none"><ReferenceChip title={reference.title}>{reference.label}</ReferenceChip></span>}
              </>
            )}
            <span className={rowLayout('hidden sm:inline')}><Dot /></span>
            <RepositoryName repository={notificationRepository(notification)} compact={compact} />
          </span>
          <div className={rowLayout('relative z-10 ml-auto flex flex-none items-center justify-end gap-2 empty:hidden sm:col-start-4 sm:row-span-3 sm:row-start-1 sm:ml-0')}>
            {isNotificationPreviewEligible(notification) && (
              <PreviewThumbnails media={notification.previewMedia} limit={1} size="rail" />
            )}
          </div>
        </div>
        {canDismiss && (
          <button
            type="button"
            onClick={dismiss}
            className={rowLayout('touch-hit relative z-10 col-start-3 row-start-1 -my-1.5 -mr-2 flex h-8 w-8 items-center justify-center rounded-md text-muted hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 active:bg-slate-100 sm:col-start-5 sm:row-span-3 sm:row-start-1 sm:my-0 sm:mr-0 sm:h-6 sm:w-6 sm:justify-self-end sm:rounded sm:hover:bg-slate-100')}
            aria-label={`Dismiss ${notification.title}`}
            title="Dismiss"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </article>
    </div>
  );
};

interface InboxListProps extends Omit<InboxCardProps, 'notification'> {
  notifications: Notification[];
}

export const InboxList: React.FC<InboxListProps> = ({ notifications, ...cardProps }) => (
  <div>
    {notifications.map(notification => (
      <InboxCard key={notification.id} notification={notification} {...cardProps} />
    ))}
  </div>
);

/** System updates sit below the activity feed, collapsed until the operator expands them. */
export const InboxSystemSection: React.FC<InboxListProps> = ({ notifications, ...listProps }) => {
  const [expanded, setExpanded] = useState(false);
  if (notifications.length === 0) return null;
  return (
    <section aria-labelledby="inbox-system" className="border-b border-slate-200 bg-slate-50">
      <h2>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="inbox-system-list"
          onClick={() => setExpanded(value => !value)}
          className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-slate-700 hover:text-teal-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 sm:px-4"
        >
          <span id="inbox-system" className="text-sm font-semibold">System</span>
          <span className="text-xs font-medium tabular-nums text-muted">{notifications.length}</span>
          <ChevronDown className={`ml-auto h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      </h2>
      <div id="inbox-system-list" hidden={!expanded} className="border-t border-slate-200 [&>div>div:last-child]:border-b-0">
        {expanded && <InboxList notifications={notifications} {...listProps} />}
      </div>
    </section>
  );
};

/** Offline and error notices shown above an already loaded list. */
export const InboxBanners: React.FC<{
  hasNotifications: boolean;
  isOnline: boolean;
  error: string | null;
}> = ({ hasNotifications, isOnline, error }) => {
  if (!hasNotifications) return null;
  return (
    <>
      {!isOnline && (
        <div role="status" className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800 sm:px-6">
          <WifiOff className="h-4 w-4 flex-none" aria-hidden="true" />
          You’re offline. Showing the notifications already loaded.
        </div>
      )}
      {error && (
        <div role="alert" className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 [overflow-wrap:anywhere] sm:px-6">
          {error} Retrying automatically.
        </div>
      )}
    </>
  );
};

/** What a state says when the read gave no message of its own. Loading is a skeleton and says nothing here. */
const INBOX_STATE_FALLBACK: Record<'empty' | 'error' | 'offline', string> = {
  empty: 'New operational updates will appear here.',
  error: 'Your notifications could not be read. Try again in a moment.',
  offline: 'Reconnect to see your latest notifications.',
};

export const InboxState: React.FC<{
  kind: 'loading' | 'empty' | 'error' | 'offline';
  message?: string;
  onRefresh: () => void;
}> = ({ kind, message, onRefresh }) => {
  if (kind === 'loading') {
    return <ListSkeleton rows={6} layout="row" label="Loading Inbox…" className="px-4 py-3 sm:px-6" data-testid="inbox-skeleton" />;
  }
  return (
    <div className="flex min-h-[55vh] flex-col items-center justify-center bg-white px-5 py-10 text-center">
      <Inbox aria-hidden="true" className="h-8 w-8 text-slate-400" />
      <h2 className="mt-4 text-base font-semibold text-slate-800">
        {kind === 'empty' ? 'You’re all caught up' : kind === 'offline' ? 'Inbox unavailable offline' : 'Couldn’t load your Inbox'}
      </h2>
      <p className="mt-1 max-w-sm text-sm leading-5 text-muted [overflow-wrap:anywhere]">
        {message || INBOX_STATE_FALLBACK[kind]}
      </p>
      {kind !== 'empty' && (
        <button type="button" onClick={onRefresh} className="mt-5 inline-flex min-h-10 items-center gap-2 rounded-lg bg-teal-600 px-4 text-sm font-semibold text-white hover:bg-teal-700">
          <RefreshCw className="h-4 w-4" /> Try again
        </button>
      )}
    </div>
  );
};
