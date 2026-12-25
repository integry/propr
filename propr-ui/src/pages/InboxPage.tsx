import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Notification } from '@propr/shared';
import { RefreshCw, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { InboxClearAllButton } from '../components/Inbox/InboxClearAllButton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import InboxSplitWorkspace from './Inbox/InboxSplitWorkspace';
import TriageVerdictCard from './Inbox/TriageVerdictCard';
import { useInboxTriage } from './Inbox/useInboxTriage';
import { InboxBanners, InboxList, InboxState, InboxSystemSection } from './InboxPageComponents';
import { compareNewestFirst, isSystemNotification } from './inboxUtils';
import { useInboxNotifications, type InboxNotificationsState } from './useInboxNotifications';
import { FeedEmpty, FeedFilters, FeedList } from './Feed/FeedView';
import { groupFeedEvents, matchesFeedGroup, type FeedKindFilter, type FeedView } from './Feed/feedModel';
import { attentionKeys } from './Feed/feedAttention';
import { useFeedAttention } from './Feed/useFeedAttention';
import { PageHeading } from '../components/ui/PageHeading';

/** The whole-page state that replaces the list, or null to show the list. */
function inboxState(inbox: InboxNotificationsState): 'loading' | 'empty' | 'error' | 'offline' | null {
  if (inbox.notifications.length > 0) return null;
  // Reads are skipped while offline, so a first page that has not settled
  // (never started, or still pending when the connection dropped) is offline,
  // not loading; reconnecting loads it.
  if (!inbox.isOnline && (inbox.initialLoading || inbox.error)) return 'offline';
  if (inbox.initialLoading) return 'loading';
  if (inbox.error) return 'error';
  return inbox.hasMore ? null : 'empty';
}

/** Whether a read of the list is in flight, so another page must wait for it. */
const readingPage = (inbox: InboxNotificationsState): boolean =>
  inbox.initialLoading || inbox.refreshing || inbox.loadingMore || inbox.clearing;

function InboxHeader({ inbox, showShortcuts }: { inbox: InboxNotificationsState; showShortcuts: boolean }) {
  const hasItems = inbox.notifications.length > 0;
  return (
    <div className={`mx-auto flex w-full flex-none items-center gap-3 px-1 pb-4 ${showShortcuts ? '' : 'max-w-[46rem]'}`}>
      <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <PageHeading>Feed</PageHeading>

      </div>
      {showShortcuts && (
        <span className="flex items-center gap-1 text-xs text-muted">
          <kbd className="rounded border border-hairline bg-white px-1.5">j</kbd>
          <kbd className="mr-1 rounded border border-hairline bg-white px-1.5">k</kbd>
          Navigate
          <kbd className="ml-2 mr-1 rounded border border-hairline bg-white px-1.5">Esc</kbd>
          Close
        </span>
      )}
      {hasItems && inbox.mutationsEnabled && (
        <details className="relative text-sm">
          <summary className="cursor-pointer rounded-md border border-hairline bg-white px-3 py-2 font-medium text-slate-600">Manage feed</summary>
          <div className="absolute right-0 z-30 mt-1 min-w-max rounded-md border border-hairline bg-white p-2 shadow-lg">
            <InboxClearAllButton onConfirm={() => void inbox.clearAll()} disabled={inbox.clearing || inbox.refreshing || inbox.loadingMore} />
          </div>
        </details>
      )}
    </div>
  );
}

function useFeed(inbox: InboxNotificationsState) {
  const [view, setView] = useState<FeedView>('all');
  const [kind, setKind] = useState<FeedKindFilter>('all');
  const [repository, setRepository] = useState('all');
  const groups = useMemo(() => groupFeedEvents(inbox.notifications), [inbox.notifications]);
  const repositories = useMemo(() => [...new Set(groups.filter(group => group.entity !== 'system').map(group => group.repository))].sort(), [groups]);
  const scoped = useMemo(() => groups.filter(group => matchesFeedGroup(group, repository, kind, 'all', new Set())), [groups, repository, kind]);
  const { states, checking, unavailable } = useFeedAttention(scoped, inbox.isOnline);
  const attention = useMemo(() => attentionKeys(scoped, states), [scoped, states]);
  const separateSystem = view === 'all' && kind === 'all' && repository === 'all';
  const visible = useMemo(() => scoped.filter(group => matchesFeedGroup(group, repository, kind, view, attention)
    && (!separateSystem || group.entity !== 'system' && group.entity !== 'indexing')), [scoped, repository, kind, view, attention, separateSystem]);
  return { view, setView, kind, setKind, repository, setRepository, repositories, checking, unavailable, states, attention, separateSystem, visible };
}

interface FeedQueueProps {
  inbox: InboxNotificationsState;
  feed: ReturnType<typeof useFeed>;
  selected: Notification | null;
  isSplitViewport: boolean;
  activity: Notification[];
  system: Notification[];
  listProps: { onDismiss: InboxNotificationsState['dismiss']; onOpen: InboxNotificationsState['open']; mutationsEnabled: boolean };
  openFromQueue: (id: string) => void;
}

function FeedQueue({ inbox, feed, selected, isSplitViewport, activity, system, listProps, openFromQueue }: FeedQueueProps) {
  const { view, separateSystem, visible, checking, states, attention } = feed;
  const showState = inboxState(inbox);

  return showState ? (
    <InboxState kind={showState} message={inbox.error ?? undefined} onRefresh={() => void inbox.refresh()} />
  ) : (
    <div className={`mx-auto w-full min-w-0 ${selected ? 'px-2 pt-2' : 'max-w-[46rem] pb-5'}`}>
      {selected ? <p className="px-2 pb-3 text-xs font-medium text-muted">Triage · All loaded activity</p> : <FeedFilters {...feed} count={attention.size} />}
      {selected ? <InboxList notifications={activity} {...listProps} selectedId={selected.id} onSelect={openFromQueue} compact /> :
        <FeedList groups={visible} actions={{ ...listProps, ...(isSplitViewport ? { onSelect: openFromQueue } : {}) }} states={states} attention={attention} />}
      {!selected && visible.length === 0 && !(separateSystem && system.length > 0) && <FeedEmpty view={view} checking={checking} hasMore={inbox.hasMore} />}
      {inbox.hasMore && (
        <button type="button" onClick={() => void inbox.loadMore()} disabled={inbox.loadingMore || inbox.clearing}
          className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-hairline bg-white px-4 text-sm font-medium text-teal-700 hover:bg-slate-50 hover:text-teal-800 disabled:cursor-wait disabled:opacity-60">
          {inbox.loadingMore && <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {inbox.loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
      {(separateSystem || selected) && system.length > 0 && <div className="mt-4 overflow-hidden rounded-lg border border-hairline bg-white"><InboxSystemSection notifications={system} {...listProps} /></div>}
    </div>
  );

}

const InboxPage: React.FC = () => {
  useDocumentTitle('Feed');
  const location = useLocation();
  const navigate = useNavigate();
  const processedIntentsRef = useRef(new Set<string>());
  const inbox = useInboxNotifications();
  const dismiss = inbox.dismiss;

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('intent') !== 'dismiss') return;
    const notificationId = params.get('notification');
    params.delete('intent');
    params.delete('notification');
    const nextSearch = params.toString();
    navigate(`${location.pathname}${nextSearch ? `?${nextSearch}` : ''}${location.hash}`, { replace: true });
    if (!notificationId || processedIntentsRef.current.has(notificationId)) return;
    processedIntentsRef.current.add(notificationId);
    void dismiss(notificationId);
  }, [dismiss, location.hash, location.pathname, location.search, navigate]);

  const feed = useFeed(inbox);
  // A read or temporary current-state refresh must not close a selected verdict.
  const activity = useMemo(() => inbox.notifications.filter(event => !isSystemNotification(event)).sort(compareNewestFirst), [inbox.notifications]);
  const system = useMemo(() => inbox.notifications.filter(isSystemNotification), [inbox.notifications]);
  const listProps = {
    onDismiss: inbox.dismiss,
    onOpen: inbox.open,
    mutationsEnabled: inbox.mutationsEnabled && !inbox.clearing,
  };

  const { selected, select, closePane, isSplitViewport } = useInboxTriage({
    queue: activity,
    notifications: inbox.notifications,
    dismiss,
    open: inbox.open,
    mutationsEnabled: listProps.mutationsEnabled,
    loaded: !inbox.initialLoading && inbox.error === null,
    hasMore: inbox.hasMore,
    loadMore: readingPage(inbox) ? null : inbox.loadMore,
  });

  // Opening an item from the queue adds a history entry, so Back returns to the
  // queue; moving on to another item while one is open replaces it.
  const selectedRef = useRef(selected);
  useEffect(() => { selectedRef.current = selected; }, [selected]);
  const openFromQueue = useCallback((id: string) => {
    select(id, { push: selectedRef.current === null });
  }, [select]);

  const queue = <FeedQueue {...{ inbox, feed, selected, isSplitViewport, activity, system, listProps, openFromQueue }} />;

  return (
    <div className={`w-full min-w-0 bg-canvas p-3 sm:p-5 lg:p-6 ${isSplitViewport ? 'flex h-full min-h-0 flex-col' : 'min-h-full'}`}>
      <InboxHeader inbox={inbox} showShortcuts={selected !== null} />

      <div className={`${selected ? 'ledger-panel' : ''} min-w-0 overflow-clip ${isSplitViewport ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
        <InboxBanners hasNotifications={inbox.notifications.length > 0} isOnline={inbox.isOnline} error={inbox.error} />

        {isSplitViewport ? (
          <InboxSplitWorkspace
            list={queue}
            onClose={closePane}
            verdict={selected && (
              <TriageVerdictCard
                key={selected.id}
                notification={selected}
                mutationsEnabled={listProps.mutationsEnabled}
                onDismiss={id => void inbox.dismiss(id)}
                onCommandSent={inbox.dismiss}
                paneControls={(
                  <button
                    type="button"
                    onClick={closePane}
                    aria-label="Close triage verdict"
                    title="Close (Esc)"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              />
            )}
          />
        ) : queue}
      </div>
    </div>
  );
};

export default InboxPage;
