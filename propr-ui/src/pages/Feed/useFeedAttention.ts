import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { API_BASE_URL, apiFetch, handleApiResponse, getDesktopSocketConfigurationKey, subscribeDesktopConnectionScope } from '../../api/apiClient';
import { getDraft } from '../../api/plannerApi';
import type { ProprApi } from '@propr/client';
import { useOptionalSocket } from '../../contexts/useSocket';
import { attentionRequest, currentPlanAttention, currentTaskAttention, UNVERIFIED, type AttentionRequest, type FeedCurrentState } from './feedAttention';
import type { FeedGroup } from './feedModel';

const MAX_VERIFY_GROUPS = 60;
const VERIFY_CONCURRENCY = 4;
const RECONCILE_MS = 60_000;

type VerifyWork = { repository: string; requests: AttentionRequest[]; kind: 'task' | 'plan' };

function buildWork(requests: readonly AttentionRequest[]): VerifyWork[] {
  const work: VerifyWork[] = [], repositories = new Map<string, AttentionRequest[]>();
  for (const request of requests) {
    if (request.draftId) { work.push({ repository: request.repository, requests: [request], kind: 'plan' }); continue; }
    if (!request.taskId || request.taskId.includes(',')) continue;
    const group = repositories.get(request.repository) ?? [];
    group.push(request);
    repositories.set(request.repository, group);
  }
  for (const [repository, group] of repositories) {
    for (let offset = 0; offset < group.length; offset += 20) work.push({ repository, requests: group.slice(offset, offset + 20), kind: 'task' });
  }
  return work;
}

async function verify(work: VerifyWork): Promise<Array<[string, FeedCurrentState]>> {
  const fallback = () => work.requests.map(request => [request.key, UNVERIFIED] as [string, FeedCurrentState]);
  try {
    if (work.kind === 'plan') {
      const request = work.requests[0];
      if (!request.draftId || !/^[A-Za-z0-9_-]+$/.test(request.draftId)) return fallback();
      return [[request.key, currentPlanAttention(request, await getDraft(encodeURIComponent(request.draftId)))]];
    }
    const params = new URLSearchParams({ repository: work.repository, ids: [...new Set(work.requests.map(request => request.taskId!))].join(',') });
    const response = await apiFetch(`${API_BASE_URL}/api/tasks/feed-state?${params}`, { credentials: 'include' });
    await handleApiResponse(response);
    const data = await response.json() as ProprApi.FeedTaskStates;
    return work.requests.map(request => [request.key, currentTaskAttention(request, data.states.find(state => state.anchorId === request.taskId) ?? null)]);
  } catch { return fallback(); }
}

async function verifyRequests(requests: readonly AttentionRequest[], isCurrent: () => boolean): Promise<Map<string, FeedCurrentState>> {
  const work = buildWork(requests);
  let index = 0;
  const result = new Map<string, FeedCurrentState>();
  await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, work.length) }, async () => {
    while (isCurrent() && index < work.length) {
      const results = await verify(work[index++]);
      if (isCurrent()) for (const [key, state] of results) result.set(key, state);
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
  const queue = useRef<{ running: boolean; latest: (() => Promise<void>) | null }>({ running: false, latest: null });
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
      timer = setTimeout(() => setRevision(value => value + 1), 1000);
    };
    const stop = onActivityUpdate?.(event => {
      if (event.change === 'progress' || (event.domain !== 'task' && event.domain !== 'plan')) return;
      if (event.repository && !requests.some(request => request.repository.trim().toLowerCase() === event.repository?.trim().toLowerCase())) return;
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
    // One running generation, one overwriteable pending generation. Await
    // real HTTP settlement before launching another, even after invalidation.
    const scheduler = queue.current;
    scheduler.latest = async () => {
      if (!isCurrent()) return;
      const states = await verifyRequests(requests.slice(0, MAX_VERIFY_GROUPS), isCurrent);
      if (isCurrent()) setResult({ token, states });
    };
    if (!scheduler.running) {
      scheduler.running = true;
      void (async () => {
        try {
          while (scheduler.latest) {
            const job = scheduler.latest;
            scheduler.latest = null;
            await job();
          }
        } finally { scheduler.running = false; }
      })();
    }
    return () => { current = false; };
  }, [requests, online, token, scope]);

  const states = result?.token === token && online ? result.states : new Map<string, FeedCurrentState>();
  const checking = online && requests.length > 0 && result?.token !== token;
  const unavailable = checking ? 0 : requests.length - [...states.values()].filter(state => state !== UNVERIFIED).length;
  return { states, checking, unavailable };
}
