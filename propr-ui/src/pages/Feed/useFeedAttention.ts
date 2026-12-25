import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { getDesktopSocketConfigurationKey, subscribeDesktopConnectionScope } from '../../api/apiClient';
import { getDraft } from '../../api/plannerApi';
import { readTaskGroup } from '../../components/TaskDetails/readTaskRuns';
import { useOptionalSocket } from '../../contexts/useSocket';
import { attentionRequest, currentPlanAttention, currentTaskAttention, UNVERIFIED, type AttentionRequest, type FeedCurrentState } from './feedAttention';
import type { FeedGroup } from './feedModel';

const MAX_VERIFY_GROUPS = 60;
const VERIFY_CONCURRENCY = 4;
const RECONCILE_MS = 60_000;

async function verify(request: AttentionRequest): Promise<FeedCurrentState> {
  try {
    if (request.draftId && /^[A-Za-z0-9_-]+$/.test(request.draftId)) return currentPlanAttention(request, await getDraft(encodeURIComponent(request.draftId)));
    if (request.taskId) return currentTaskAttention(request, await readTaskGroup(request.taskId));
  } catch { /* Missing/unavailable/unauthorized current state is not attention. */ }
  return UNVERIFIED;
}

async function verifyRequests(requests: readonly AttentionRequest[], isCurrent: () => boolean): Promise<Map<string, FeedCurrentState>> {
  let index = 0;
  const result = new Map<string, FeedCurrentState>();
  await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, requests.length) }, async () => {
    while (isCurrent() && index < requests.length) {
      const request = requests[index++];
      const state = await verify(request);
      if (isCurrent()) result.set(request.key, state);
    }
  }));
  return result;
}

export function useFeedAttention(groups: readonly FeedGroup[], online: boolean): {
  states: ReadonlyMap<string, FeedCurrentState>;
  checking: boolean;
  unavailable: number;
} {
  const serialized = JSON.stringify(groups.flatMap(group => {
    const request = attentionRequest(group);
    return request ? [request] : [];
  }));
  const requests = useMemo(() => JSON.parse(serialized) as AttentionRequest[], [serialized]);
  const [revision, setRevision] = useState(0);
  const scope = useSyncExternalStore(subscribeDesktopConnectionScope, getDesktopSocketConfigurationKey, getDesktopSocketConfigurationKey);
  const token = `${scope}\0${serialized}\0${revision}\0${online}`;
  const [result, setResult] = useState<{ token: string; states: ReadonlyMap<string, FeedCurrentState> } | null>(null);
  const socket = useOptionalSocket();
  const { onActivityUpdate, onActivityReady, subscribeToActivity, unsubscribeFromActivity } = socket ?? {};
  useEffect(() => {
    if (requests.length === 0 || !online) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (document.visibilityState === 'hidden') return;
      clearTimeout(timer);
      timer = setTimeout(() => setRevision(value => value + 1), 300);
    };
    const stop = onActivityUpdate?.(event => {
      if (event.change === 'progress') return;
      if (event.repository && !requests.some(request => request.repository === event.repository)) return;
      schedule();
    });
    const ready = onActivityReady?.(schedule);
    if (stop || ready) subscribeToActivity?.();
    const interval = setInterval(schedule, RECONCILE_MS);
    window.addEventListener('focus', schedule);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener('focus', schedule);
      stop?.();
      ready?.();
      if (stop || ready) unsubscribeFromActivity?.();
    };
  }, [requests, online, onActivityUpdate, onActivityReady, subscribeToActivity, unsubscribeFromActivity]);

  useEffect(() => {
    if (!online || !requests.length) return;
    let current = true;
    const isCurrent = () => current && getDesktopSocketConfigurationKey() === scope;
    void verifyRequests(requests.slice(0, MAX_VERIFY_GROUPS), isCurrent).then(states => {
      if (isCurrent()) setResult({ token, states });
    });
    return () => { current = false; };
  }, [requests, online, token, scope]);

  const states = result?.token === token && online ? result.states : new Map<string, FeedCurrentState>();
  const checking = online && requests.length > 0 && result?.token !== token;
  const unavailable = checking ? 0 : requests.length - [...states.values()].filter(state => state !== UNVERIFIED).length;
  return { states, checking, unavailable };
}
