import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { notificationSchema, type ActivityUpdatePayload } from '@propr/shared';
import { groupFeedEvents } from './feedModel';
import { useFeedAttention } from './useFeedAttention';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), activity: null as null | ((event: ActivityUpdatePayload) => void), scope: 'browser',
}));
vi.mock('../../api/apiClient', () => ({ API_BASE_URL: '', apiFetch: mocks.fetch, handleApiResponse: async () => {},
  getDesktopSocketConfigurationKey: () => mocks.scope, subscribeDesktopConnectionScope: () => () => {} }));
vi.mock('../../api/plannerApi', () => ({ getDraft: vi.fn() }));
const socket = { onActivityUpdate: (callback: (event: ActivityUpdatePayload) => void) => { mocks.activity = callback; return () => { mocks.activity = null; }; } };
vi.mock('../../contexts/useSocket', () => ({ useOptionalSocket: () => socket }));
const stamp = '2026-12-25T10:00:00.000Z';
const groups = (repo: string, id: string) => groupFeedEvents([notificationSchema.parse({
  id, deduplicationKey: id, title: id, body: 'Synthetic fixture', kind: 'task', severity: 'error', target: { type: 'task', repository: repo, taskId: id },
  occurredAt: stamp, createdAt: stamp, readAt: null, dismissedAt: null, actions: ['dismiss'],
})]);
const response = (repo: string, id: string) => ({ json: async () => ({ states: [{ repository: repo, anchorId: id, headId: id, status: 'failed', prNumber: null, issueNumber: null, merged: false, planIssueStatus: null, reviewOutcome: null }] }) });
const deferred = () => { let resolve!: (value: ReturnType<typeof response>) => void; const promise = new Promise<ReturnType<typeof response>>(done => { resolve = done; }); return { promise, resolve }; };
afterEach(() => { vi.useRealTimers(); mocks.fetch.mockReset(); });

it('coalesces socket generations and filter changes behind unresolved requests without publishing stale states', async () => {
  vi.useFakeTimers();
  const old = deferred(), next = deferred();
  mocks.fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  const first = groups('demo/first', 'old');
  const second = groups('demo/second', 'new');
  const { result, rerender } = renderHook(({ rows }) => useFeedAttention(rows, true), { initialProps: { rows: first } });
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(mocks.fetch.mock.calls[0][0]).toContain('/api/tasks/feed-state?repository=demo%2Ffirst&ids=old');
  const update = { eventType: 'activity:update', domain: 'task', change: 'updated', entityId: 'old', repository: 'demo/first', terminal: true, occurredAt: stamp } as ActivityUpdatePayload;
  for (let i = 0; i < 3; i++) {
    await act(async () => { mocks.activity?.(update); await vi.advanceTimersByTimeAsync(1100); });
  }
  rerender({ rows: second });
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(result.current.states.size).toBe(0);
  await act(async () => { old.resolve(response('demo/first', 'old')); await Promise.resolve(); });
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(mocks.fetch.mock.calls[1][0]).toContain('/api/tasks/feed-state?repository=demo%2Fsecond&ids=new');
  expect(result.current.states.size).toBe(0);
  await act(async () => { next.resolve(response('demo/second', 'new')); await Promise.resolve(); });
  expect(result.current.states.get(second[0].key)?.attention).toBe(true);
  expect(result.current.states.has(first[0].key)).toBe(false);
});
