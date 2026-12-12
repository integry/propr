import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { API_BASE_URL, getDesktopConnectionScope, subscribeDesktopConnectionScope } from '../../api/apiClient';
import { getTaskFollowupRuns, type PostFollowupResponse } from '../../api/proprApi';
import type { FollowupRunsResponse } from '../../api/proprTypes';
import { useCurrentUser } from '../../contexts/AuthContext';
import { getRendererProfileStateGeneration, subscribeRendererProfileStateGeneration } from '../../desktop/rendererProfileState';

/** A run the accepted follow-up started, as the page shows it. */
export interface FollowupHandoffRun {
  taskId: string;
  status: string;
}

/**
 * What the page that sent an issue follow-up knows of the run it requested:
 * accepted and waiting for that run to start, or the run(s) it started.
 */
export type FollowupHandoff =
  | { phase: 'starting' | 'not_started'; posted: boolean; issueNumber?: number }
  | { phase: 'started'; runs: FollowupHandoffRun[]; issueNumber?: number };

type Receipt = { commentId: number; dispatchId?: never } | { dispatchId: string; commentId?: never };
type StoredHandoff = Receipt & {
  sourceTaskId: string;
  posted?: boolean;
  settled?: boolean;
  issueNumber?: number;
  acceptedAt: number;
  runs?: FollowupHandoffRun[];
};

const STORAGE_PREFIX = 'propr.followupHandoff.v1';
/** A request older than this is no longer this page's to hand off. */
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
/** How often the run is looked for while it starts and works; slower once it has waited a while. */
export const HANDOFF_POLL_MS = 3_000;
export const HANDOFF_SLOW_POLL_MS = 15_000;
const HANDOFF_SLOW_AFTER_MS = 60_000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export const isTerminalRunStatus = (status: string) => TERMINAL_STATUSES.has(status.toLowerCase());

/**
 * The instance and account a follow-up was sent from: the saved desktop
 * profile (or the browser), the instance URL and the signed-in user. A handoff
 * is remembered under this scope, so reconnecting the same profile as the same
 * user finds it again, while another account, profile or endpoint never sees it.
 * The transport is deliberately not part of it: every activation renews that.
 */
export const followupHandoffScope = (userId: string | null | undefined): string | null => {
  if (!userId) return null;
  const connection = getDesktopConnectionScope();
  return JSON.stringify([connection ? connection.profileId : 'browser', API_BASE_URL || window.location.origin, userId]);
};

/**
 * The live connection a post or lookup was sent over. A response is applied
 * only while that same connection is still current; one that lands after a
 * reconnect, even of the same profile, belongs to a connection that is gone.
 * Nor is one applied once the desktop has cleared this renderer's state for a
 * replaced identity, even before the new connection is published.
 */
interface ConnectionGeneration {
  connection: ReturnType<typeof getDesktopConnectionScope>;
  endpoint: string;
  cleared: number;
}

const currentGeneration = (): ConnectionGeneration => ({
  connection: getDesktopConnectionScope(), endpoint: API_BASE_URL, cleared: getRendererProfileStateGeneration(),
});
const isCurrentGeneration = (generation: ConnectionGeneration) => {
  const current = currentGeneration();
  return current.connection === generation.connection && current.endpoint === generation.endpoint
    && current.cleared === generation.cleared;
};

/** What a submission captures when it starts: where its receipt is remembered, and the connection it must still be on. */
export interface FollowupSendScope {
  scope: string | null;
  generation: ConnectionGeneration;
}

export const followupHandoffKey = (scope: string, sourceTaskId: string) => `${STORAGE_PREFIX}:${JSON.stringify([scope, sourceTaskId])}`;

const CHANGE_EVENT = 'propr:followup-handoff';

const isExpired = (stored: StoredHandoff, now: number) => now - stored.acceptedAt > HANDOFF_TTL_MS;

function readStored(key: string | null, now = Date.now()): StoredHandoff | null {
  if (!key) return null;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const stored = JSON.parse(raw) as StoredHandoff;
    if (!stored || !lookupReceipt(stored) || typeof stored.acceptedAt !== 'number' || isExpired(stored, now)) return null;
    return stored;
  } catch {
    return null;
  }
}

/**
 * Requests storage could not take, held for this page only: they outlive the
 * task view, as through a reconnect that unmounts it, but each is bound to the
 * renderer state it was recorded in. Once storage holds a request, storage alone
 * is authoritative: an entry the desktop cleared on an identity change stays gone.
 */
const pageMemory = new Map<string, { cleared: number; value: StoredHandoff }>();
// The desktop cleared this renderer's state for a replaced identity: nothing held for the old one remains.
subscribeRendererProfileStateGeneration(() => pageMemory.clear());

/** A held request is subject to the same retention as a stored one: once expired, it is forgotten. */
function readHeld(key: string | null, now = Date.now()): StoredHandoff | null {
  const held = key ? pageMemory.get(key) : undefined;
  if (!key || !held || held.cleared !== getRendererProfileStateGeneration()) return null;
  if (isExpired(held.value, now)) {
    pageMemory.delete(key);
    return null;
  }
  return held.value;
}

/** Records the handoff in this tab's storage, or for this page when storage is unavailable and does not take it. */
function writeStored(key: string, value: StoredHandoff | null): void {
  let persisted = false;
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
    persisted = true;
  } catch {
    // Storage may be unavailable; the handoff then lasts as long as the page.
  }
  if (value && !persisted) pageMemory.set(key, { cleared: getRendererProfileStateGeneration(), value });
  else pageMemory.delete(key);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

const subscribeStored = (listener: () => void) => {
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener('storage', listener);
  };
};

const isCommentId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const isDispatchId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

function lookupReceipt(value: Pick<PostFollowupResponse, 'commentId' | 'dispatchId'>): Receipt | null {
  if (value.dispatchId === undefined && isCommentId(value.commentId)) return { commentId: value.commentId };
  if (value.commentId === undefined && isDispatchId(value.dispatchId)) return { dispatchId: value.dispatchId };
  return null;
}

/** Accept only this task's issue receipt, not a refused retry or an unrelated PR comment. */
function acceptedReceipt(receipt: PostFollowupResponse, sourceTaskId: string): Receipt | null {
  if (receipt.success !== true || receipt.state !== 'queued' || receipt.intent !== 'issue') return null;
  const lookup = lookupReceipt(receipt);
  if (!lookup) return null;
  if (lookup.dispatchId) return receipt.posted === false && receipt.sourceTaskId === sourceTaskId ? lookup : null;
  return receipt.posted === true && (receipt.sourceTaskId === undefined || receipt.sourceTaskId === sourceTaskId) ? lookup : null;
}

const sameRuns = (a: FollowupHandoffRun[] | undefined, b: FollowupHandoffRun[]) =>
  a?.length === b.length && a.every((run, index) => run.taskId === b[index].taskId && run.status === b[index].status);

function applyLookup(stored: StoredHandoff, result: FollowupRunsResponse): StoredHandoff | null {
  if (result.sourceTaskId !== stored.sourceTaskId || !Array.isArray(result.runs)) return null;
  if (stored.dispatchId ? result.dispatchId !== stored.dispatchId || result.commentId !== undefined
    : result.commentId !== stored.commentId || result.dispatchId !== undefined) return null;
  const found = result.runs
    .filter(run => typeof run?.taskId === 'string' && run.taskId !== stored.sourceTaskId)
    .map(run => ({ taskId: run.taskId, status: String(run.status ?? 'queued').toLowerCase() }));
  const posted = stored.posted || result.posted === true;
  const settled = stored.settled || (stored.dispatchId ? result.settled === true : undefined);
  const runs = found.length ? found : stored.runs;
  return Boolean(posted) !== Boolean(stored.posted) || Boolean(settled) !== Boolean(stored.settled)
    || (runs && !sameRuns(stored.runs, runs)) ? { ...stored, posted, settled, runs } : null;
}

/**
 * Hands an accepted issue follow-up off to the run it started. The request is
 * remembered for this tab under the instance and account that sent it, so a
 * reload or reconnect keeps waiting for the same run, and only a read-only
 * lookup by the request's own receipt is repeated: nothing is posted again.
 * The run is never guessed from the issue's latest task, and the page never
 * navigates on its own; it offers the run once the lookup names it.
 */
export function useFollowupHandoff(sourceTaskId: string | undefined) {
  const user = useCurrentUser();
  const userId = user?.id ?? null;
  // Republished with the desktop connection: a profile switch moves the scope, and any reconnect restarts the lookup on the new connection.
  const connection = useSyncExternalStore(subscribeDesktopConnectionScope, getDesktopConnectionScope);
  const scope = useMemo(() => followupHandoffScope(userId), [userId, connection]); // eslint-disable-line react-hooks/exhaustive-deps
  const key = scope && sourceTaskId ? followupHandoffKey(scope, sourceTaskId) : null;
  const raw = useSyncExternalStore(subscribeStored, () => {
    try { return key ? sessionStorage.getItem(key) : null; } catch { return null; }
  });
  // The desktop clears renderer state just after announcing it, so the page re-reads both once it has.
  const cleared = useSyncExternalStore(subscribeRendererProfileStateGeneration, getRendererProfileStateGeneration);
  const held = useSyncExternalStore(subscribeStored, () => readHeld(key));
  const stored = useMemo(() => (raw ? readStored(key) : null) ?? readHeld(key), [raw, key, held, cleared]); // eslint-disable-line react-hooks/exhaustive-deps

  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const keyRef = useRef(key);
  keyRef.current = key;

  const save = useCallback((targetKey: string, value: StoredHandoff | null) => writeStored(targetKey, value), []);

  /** The scope and connection a submission starts in; `accept` records its receipt only while both are current. */
  const captureScope = useCallback((): FollowupSendScope => ({ scope: scopeRef.current, generation: currentGeneration() }), []);

  const accept = useCallback((receipt: PostFollowupResponse, sent: FollowupSendScope): boolean => {
    const sentScope = sent.scope;
    if (!sourceTaskId || !sentScope || sentScope !== scopeRef.current || !isCurrentGeneration(sent.generation)) return false;
    const lookup = acceptedReceipt(receipt, sourceTaskId);
    if (!lookup) return false;
    save(followupHandoffKey(sentScope, sourceTaskId), {
      ...lookup, sourceTaskId, posted: receipt.posted, issueNumber: receipt.issueNumber, acceptedAt: Date.now(),
    });
    return true;
  }, [sourceTaskId, save]);

  const dismiss = useCallback(() => {
    if (keyRef.current) save(keyRef.current, null);
  }, [save]);

  const runs = stored?.runs;
  const waiting = stored?.dispatchId ? !stored.settled
    : Boolean(stored) && (!runs || runs.length === 0 || runs.some(run => !isTerminalRunStatus(run.status)));
  const [pollTick, setPollTick] = useState(0);

  useEffect(() => {
    if (!stored || !waiting || !key || !sourceTaskId) return;
    const receipt = stored.dispatchId ?? stored.commentId;
    if (receipt === undefined) return;
    const requestScope = scope;
    const requestKey = key;
    const requestGeneration = currentGeneration();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const delay = Date.now() - stored.acceptedAt > HANDOFF_SLOW_AFTER_MS ? HANDOFF_SLOW_POLL_MS : HANDOFF_POLL_MS;
    const lookup = async () => {
      try {
        const result = await getTaskFollowupRuns(sourceTaskId, receipt, { signal: controller.signal });
        // A response that lands after the account, instance, connection or task changed belongs to none of them.
        if (cancelled || scopeRef.current !== requestScope || keyRef.current !== requestKey || !isCurrentGeneration(requestGeneration)) return;
        const current = readStored(requestKey) ?? readHeld(requestKey);
        if (!current || (current.dispatchId ?? current.commentId) !== receipt || current.acceptedAt !== stored.acceptedAt) return;
        const updated = applyLookup(current, result);
        if (updated) save(requestKey, updated);
      } catch {
        // A failed read is retried; the request itself was accepted and is never sent again.
      } finally {
        if (!cancelled) timer = setTimeout(() => setPollTick(tick => tick + 1), delay);
      }
    };
    void lookup();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [stored, waiting, key, scope, connection, sourceTaskId, save, pollTick]);

  // A reconnect or a return to the tab looks again at once rather than at the next interval.
  useEffect(() => {
    if (!waiting) return;
    const again = () => { if (document.visibilityState !== 'hidden') setPollTick(tick => tick + 1); };
    window.addEventListener('online', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('online', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [waiting]);

  const handoff: FollowupHandoff | null = !stored
    ? null
    : stored.runs && stored.runs.length > 0
      ? { phase: 'started', runs: stored.runs, issueNumber: stored.issueNumber }
      : { phase: stored.settled ? 'not_started' : 'starting', posted: stored.dispatchId ? stored.posted === true : true,
        issueNumber: stored.issueNumber };

  return { handoff, captureScope, accept, dismiss };
}
