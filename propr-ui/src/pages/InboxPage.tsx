import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { InboxClearAllButton } from '../components/Inbox/InboxClearAllButton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import InboxSplitWorkspace from './Inbox/InboxSplitWorkspace';
import TriageVerdictCard from './Inbox/TriageVerdictCard';
import { useInboxTriage } from './Inbox/useInboxTriage';
import { InboxBanners, InboxList, InboxState, InboxSystemSection } from './InboxPageComponents';
import { isSystemNotification } from './inboxUtils';
import { useInboxNotifications, type InboxNotificationsState } from './useInboxNotifications';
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
    <div className="flex flex-none items-center gap-3 px-1 pb-4">
      <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <PageHeading>Inbox</PageHeading>
        {hasItems && inbox.unreadCount !== null && inbox.unreadCount > 0 && (
          <span className="rounded-md bg-teal-50 px-2 py-1 text-xs font-medium tabular-nums text-teal-700">
            {inbox.unreadCount} unread
          </span>
        )}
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
        <InboxClearAllButton
          onConfirm={() => void inbox.clearAll()}
          disabled={inbox.clearing || inbox.refreshing || inbox.loadingMore}
        />
      )}
    </div>
  );
}

const InboxPage: React.FC = () => {
  useDocumentTitle('Inbox');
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

  const [activity, system] = useMemo(() => [
    inbox.notifications.filter(notification => !isSystemNotification(notification)),
    inbox.notifications.filter(isSystemNotification),
  ], [inbox.notifications]);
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

  const showState = inboxState(inbox);

  const queue = showState ? (
    <InboxState kind={showState} message={inbox.error ?? undefined} onRefresh={() => void inbox.refresh()} />
  ) : (
    <>
      <InboxList
        notifications={activity}
        {...listProps}
        {...(isSplitViewport ? { selectedId: selected?.id ?? null, onSelect: openFromQueue, compact: selected !== null } : {})}
      />
      {inbox.hasMore && (
        <button
          type="button"
          onClick={() => void inbox.loadMore()}
          disabled={inbox.loadingMore || inbox.clearing}
          className="flex min-h-11 w-full items-center justify-center gap-2 border-b border-slate-200 bg-white px-4 text-sm font-medium text-teal-700 hover:bg-slate-50 hover:text-teal-800 disabled:cursor-wait disabled:opacity-60"
        >
          {inbox.loadingMore && <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {inbox.loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
      <InboxSystemSection notifications={system} {...listProps} />
    </>
  );

  return (
    <div className={`w-full min-w-0 bg-canvas p-3 sm:p-5 lg:p-6 ${isSplitViewport ? 'flex h-full min-h-0 flex-col' : 'min-h-full'}`}>
      <InboxHeader inbox={inbox} showShortcuts={selected !== null} />

      <div className={`ledger-panel min-w-0 overflow-clip ${isSplitViewport ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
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
