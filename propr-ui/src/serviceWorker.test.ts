/* eslint-disable max-lines -- install, offline navigation, and notification cases share the worker VM harness */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, test, vi } from 'vitest';

type WorkerListener = (event: Record<string, unknown>) => void;

interface WorkerHarness {
  listeners: Map<string, WorkerListener>;
  openedUrls: string[];
  shownNotifications: Array<{ title: string; options: Record<string, unknown> }>;
  badgeCounts: number[];
  networkRequests: string[];
  setOffline(offline: boolean): void;
  setHanging(hanging: boolean): void;
  /** Every page load is answered with this (a status and body) instead of the server's own answer. */
  setNavigationAnswer(answer: { status: number; body: string; contentType?: string } | null): void;
  setWindows(windows: Array<Record<string, unknown>>): void;
}

const workerSource = readFileSync(
  resolve(process.cwd(), 'public/service-worker.js'),
  'utf8',
);

function response(body: string, contentType: string): Response {
  const result = new Response(body, {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
  Object.defineProperties(result, {
    type: { value: 'basic' },
    redirected: { value: false },
  });
  return result;
}

function createHarness(): WorkerHarness {
  class MockServiceWorkerGlobalScope {}
  const listeners = new Map<string, WorkerListener>();
  const openedUrls: string[] = [];
  const shownNotifications: WorkerHarness['shownNotifications'] = [];
  const badgeCounts: number[] = [];
  const networkRequests: string[] = [];
  let windows: Array<Record<string, unknown>> = [];
  let offline = false;
  let hanging = false;
  let navigationAnswer: { status: number; body: string; contentType?: string } | null = null;
  const cacheKey = (request: RequestInfo) => typeof request === 'string' ? request : request.url;
  const cacheEntries = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (request: RequestInfo) => cacheEntries.get(cacheKey(request))),
    put: vi.fn(async (request: RequestInfo, value: Response) => {
      cacheEntries.set(cacheKey(request), value);
    }),
  };
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ['unrelated-cache', 'propr-shell-old']),
    delete: vi.fn(async () => true),
    match: vi.fn(async (request: RequestInfo) => cacheEntries.get(cacheKey(request))),
  };
  const scope = Object.assign(new MockServiceWorkerGlobalScope(), {
    location: { origin: 'https://app.example.com' },
    addEventListener: (name: string, listener: WorkerListener) => listeners.set(name, listener),
    skipWaiting: vi.fn(async () => undefined),
    navigator: {
      setAppBadge: vi.fn(async (count: number) => { badgeCounts.push(count); }),
      clearAppBadge: vi.fn(async () => { badgeCounts.push(0); }),
    },
    registration: {
      showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => {
        shownNotifications.push({ title, options });
      }),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => windows),
      openWindow: vi.fn(async (url: string) => {
        openedUrls.push(url);
        return null;
      }),
    },
  });
  const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
    networkRequests.push(request instanceof Request ? request.url : String(request));
    const url = request instanceof Request ? request.url : String(request);
    if (offline) throw new Error('offline');
    if (hanging) return new Promise<Response>(() => undefined);
    if (navigationAnswer && typeof request === 'object' && 'mode' in request && request.mode === 'navigate') {
      return new Response(navigationAnswer.body, {
        status: navigationAnswer.status,
        headers: navigationAnswer.contentType ? { 'Content-Type': navigationAnswer.contentType } : {},
      });
    }
    const pathname = new URL(url, 'https://app.example.com').pathname;
    if (pathname === '/' || pathname === '/index.html') {
      return response(`<!doctype html>
        <script src="/config.js"></script>
        <script type="module" src="/assets/app-abc.js"></script>
        <link rel="modulepreload" href="/assets/vendor-def.js">
        <link rel="stylesheet" href="/assets/app-abc.css">`, 'text/html');
    }
    if (pathname.endsWith('.js')) return response('asset', 'text/javascript');
    if (pathname.endsWith('.css')) return response('asset', 'text/css');
    if (pathname === '/pwa-shell-assets.json') {
      return response(JSON.stringify([
        '/assets/app-abc.js',
        '/assets/vendor-def.js',
        '/assets/app-abc.css',
        '/assets/lazy-route.js',
        'https://attacker.example/external.js',
      ]), 'application/json');
    }
    if (pathname.endsWith('.webmanifest')) return response('{}', 'application/manifest+json');
    return response('image', 'image/png');
  });

  vm.runInNewContext(workerSource, {
    self: scope,
    ServiceWorkerGlobalScope: MockServiceWorkerGlobalScope,
    caches,
    fetch: fetchMock,
    Request,
    Response,
    URL,
    Set,
    // Resolved at call time, so fake timers apply.
    setTimeout: (handler: () => void, ms: number) => setTimeout(handler, ms),
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  });

  return {
    listeners,
    openedUrls,
    shownNotifications,
    badgeCounts,
    networkRequests,
    setOffline(value) { offline = value; },
    setHanging(value) { hanging = value; },
    setNavigationAnswer(value) { navigationAnswer = value; },
    setWindows(nextWindows) { windows = nextWindows; },
  };
}

function dispatchFetch(harness: WorkerHarness, request: Partial<Request> & {
  method: string;
  mode: RequestMode;
  url: string;
}): Promise<unknown> | undefined {
  let responsePromise: Promise<unknown> | undefined;
  harness.listeners.get('fetch')?.({
    request,
    respondWith(value: Promise<unknown>) { responsePromise = value; },
  });
  return responsePromise;
}

function waitableEvent(properties: Record<string, unknown>): {
  event: Record<string, unknown>;
  completion(): Promise<unknown>;
} {
  let promise: Promise<unknown> = Promise.resolve();
  return {
    event: {
      ...properties,
      waitUntil(value: Promise<unknown>) { promise = value; },
    },
    completion: () => promise,
  };
}

describe('PWA service worker', () => {
  test.each([
    ['missing data', undefined],
    ['invalid JSON', { json: () => { throw new SyntaxError('invalid payload'); } }],
    ['a non-object payload', { json: () => ['not', 'an', 'object'] }],
  ])('shows a safe fallback notification for %s', async (_label, data) => {
    const harness = createHarness();
    const push = waitableEvent({ ...(data === undefined ? {} : { data }) });

    harness.listeners.get('push')?.(push.event);
    await push.completion();

    expect(harness.shownNotifications).toEqual([{
      title: 'ProPR notification',
      options: expect.objectContaining({
        body: 'A ProPR update is available.',
        tag: 'propr-notification',
        actions: [{ action: 'propr-dismiss', title: 'Dismiss' }],
        data: {
          deepLink: 'https://app.example.com/',
          actionUrls: [],
          unreadCount: null,
          eventId: '',
        },
      }),
    }]);
    expect(harness.badgeCounts).toEqual([]);
  });

  test('pre-caches the built shell references but never runtime config', async () => {
    const harness = createHarness();
    const install = waitableEvent({});

    harness.listeners.get('install')?.(install.event);
    await install.completion();

    expect(harness.networkRequests).toEqual(expect.arrayContaining([
      'https://app.example.com/',
      'https://app.example.com/assets/app-abc.js',
      'https://app.example.com/assets/vendor-def.js',
      'https://app.example.com/assets/app-abc.css',
      'https://app.example.com/assets/lazy-route.js',
    ]));
    expect(harness.networkRequests).not.toContain('https://app.example.com/index.html');
    expect(new Set(harness.networkRequests).size).toBe(harness.networkRequests.length);
    expect(harness.networkRequests).not.toContain('https://attacker.example/external.js');
    expect(harness.networkRequests).not.toContain('https://app.example.com/config.js');
  });

  test('serves the canonical document offline without fetching the redirected index alias', async () => {
    const harness = createHarness();
    const install = waitableEvent({});
    harness.listeners.get('install')?.(install.event);
    await install.completion();
    harness.setOffline(true);
    const result = await dispatchFetch(harness, {
      method: 'GET', mode: 'navigate', url: 'https://app.example.com/tasks',
    }) as Response;
    expect(result.status).toBe(200);
    expect(await result.text()).toContain('/assets/app-abc.js');
    expect(harness.networkRequests).not.toContain('https://app.example.com/index.html');
  });

  test('falls back to the cached shell when a page load is never answered', async () => {
    const harness = createHarness();
    const install = waitableEvent({});
    harness.listeners.get('install')?.(install.event);
    await install.completion();
    vi.useFakeTimers();
    try {
      harness.setHanging(true);
      const pending = dispatchFetch(harness, {
        method: 'GET', mode: 'navigate', url: 'https://app.example.com/settings',
      }) as Promise<Response>;
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;
      expect(result.status).toBe(200);
      expect(await result.text()).toContain('/assets/app-abc.js');
    } finally {
      vi.useRealTimers();
    }
  });

  test('serves the cached shell for a page load answered with an empty 5xx (G5)', async () => {
    const harness = createHarness();
    const install = waitableEvent({});
    harness.listeners.get('install')?.(install.event);
    await install.completion();
    harness.setNavigationAnswer({ status: 503, body: '' });
    const result = await dispatchFetch(harness, {
      method: 'GET', mode: 'navigate', url: 'https://app.example.com/settings?tab=about',
    }) as Response;
    expect(result.status).toBe(200);
    expect(await result.text()).toContain('/assets/app-abc.js');
  });

  test('passes on a 5xx page that has a body (the rollback guard\'s page)', async () => {
    const harness = createHarness();
    const install = waitableEvent({});
    harness.listeners.get('install')?.(install.event);
    await install.completion();
    harness.setNavigationAnswer({ status: 503, body: '<!doctype html><h1>Roll back now</h1>', contentType: 'text/html' });
    const result = await dispatchFetch(harness, {
      method: 'GET', mode: 'navigate', url: 'https://app.example.com/settings',
    }) as Response;
    expect(result.status).toBe(503);
    expect(await result.text()).toContain('Roll back now');
  });

  test.each([
    ['https://app.example.com/api/tasks', 'GET', 'cors'],
    ['https://app.example.com/socket.io/?transport=polling', 'GET', 'cors'],
    ['https://app.example.com/config.js', 'GET', 'no-cors'],
    ['https://app.example.com/api/auth/github/callback?code=x&state=y', 'GET', 'navigate'],
    ['https://app.example.com/?error=access_denied&state=y', 'GET', 'navigate'],
    ['https://app.example.com/login?oauth_complete=true', 'GET', 'navigate'],
    ['https://app.example.com/assets/app.js', 'POST', 'cors'],
    ['https://third-party.example/app.js', 'GET', 'cors'],
  ])('never intercepts excluded request %s', (url, method, mode) => {
    const harness = createHarness();
    expect(dispatchFetch(harness, {
      url,
      method,
      mode: mode as RequestMode,
    })).toBeUndefined();
    expect(harness.networkRequests).toEqual([]);
  });

  test('intercepts only same-origin navigations and explicit static shell assets', () => {
    const harness = createHarness();
    expect(dispatchFetch(harness, {
      url: 'https://app.example.com/tasks/123', method: 'GET', mode: 'navigate',
    })).toBeDefined();
    expect(dispatchFetch(harness, {
      url: 'https://app.example.com/assets/app-abc.js', method: 'GET', mode: 'cors',
    })).toBeDefined();
    expect(dispatchFetch(harness, {
      url: 'https://app.example.com/user-export.json', method: 'GET', mode: 'cors',
    })).toBeUndefined();
  });

  test('sanitizes push URLs, displays a local dismiss action, and updates the badge', async () => {
    const harness = createHarness();
    const push = waitableEvent({
      data: {
        json: () => ({
          eventId: '../../unsafe-id',
          title: 'Task complete',
          body: 'Open the result.',
          deepLink: 'https://attacker.example/phish',
          unreadCount: 7,
          actions: [{ action: 'stop', title: 'Stop task', url: 'https://attacker.example/stop' }],
        }),
      },
    });

    harness.listeners.get('push')?.(push.event);
    await push.completion();

    expect(harness.shownNotifications).toHaveLength(1);
    const options = harness.shownNotifications[0].options;
    expect(options.data).toEqual({
      deepLink: 'https://app.example.com/',
      actionUrls: [{ action: 'stop', url: 'https://app.example.com/' }],
      unreadCount: 7,
      eventId: '../../unsafe-id',
    });
    expect(options.tag).toBe('propr-unsafe-id');
    expect(options.actions).toEqual([
      { action: 'stop', title: 'Stop task' },
      { action: 'propr-dismiss', title: 'Dismiss' },
    ]);
    expect(harness.badgeCounts).toEqual([7]);
  });

  test.each(['/tasks/task-1', '/goals/goal-1', '/studio/plan-1'])('focuses and navigates an existing PWA window for %s', async path => {
    const harness = createHarness();
    const focus = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => ({ focus }));
    harness.setWindows([{
      url: 'https://app.example.com/',
      navigate,
      focus: vi.fn(async () => undefined),
    }]);
    const notification = { data: { deepLink: path, unreadCount: 2 }, close: vi.fn() };
    const click = waitableEvent({ notification, action: '' });

    harness.listeners.get('notificationclick')?.(click.event);
    await click.completion();

    expect(navigate).toHaveBeenCalledWith(`https://app.example.com${path}`);
    expect(focus).toHaveBeenCalled();
    expect(harness.openedUrls).toEqual([]);
    expect(harness.badgeCounts).toEqual([1]);
  });

  test('allows GitHub PR actions but rejects arbitrary external action URLs', async () => {
    const harness = createHarness();
    const githubClick = waitableEvent({
      notification: {
        data: {
          deepLink: '/repositories',
          actionUrls: [{ action: 'view', url: 'https://github.com/integry/propr/pull/1721' }],
        },
        close: vi.fn(),
      },
      action: 'view',
    });
    harness.listeners.get('notificationclick')?.(githubClick.event);
    await githubClick.completion();
    expect(harness.openedUrls).toEqual(['https://github.com/integry/propr/pull/1721']);

    harness.openedUrls.length = 0;
    const hostileClick = waitableEvent({
      notification: {
        data: {
          deepLink: '/repositories',
          actionUrls: [{ action: 'view', url: 'https://example.net/pull/1721' }],
        },
        close: vi.fn(),
      },
      action: 'view',
    });
    harness.listeners.get('notificationclick')?.(hostileClick.event);
    await hostileClick.completion();
    expect(harness.openedUrls).toEqual(['https://app.example.com/repositories']);
  });

  test('never performs or externally delegates a mutating notification action', async () => {
    const harness = createHarness();
    const click = waitableEvent({
      notification: {
        data: {
          deepLink: '/tasks/task-1',
          actionUrls: [{
            action: 'approve-execute',
            url: 'https://github.com/integry/propr/pull/1721',
          }],
        },
        close: vi.fn(),
      },
      action: 'approve-execute',
    });

    harness.listeners.get('notificationclick')?.(click.event);
    await click.completion();

    expect(harness.openedUrls).toEqual(['https://app.example.com/tasks/task-1']);
    expect(harness.networkRequests).toEqual([]);
  });

  test('shows both plan actions and hands approval to the in-app confirmation intent', async () => {
    const harness = createHarness();
    const push = waitableEvent({
      data: {
        json: () => ({
          deepLink: 'https://app.example.com/studio/draft-1',
          actions: [
            { action: 'refine', title: 'Refine', url: 'https://app.example.com/studio/draft-1?intent=refine' },
            { action: 'approve-execute', title: 'Approve / Execute', url: 'https://app.example.com/studio/draft-1?intent=approve_execute' },
          ],
        }),
      },
    });
    harness.listeners.get('push')?.(push.event);
    await push.completion();

    expect(harness.shownNotifications[0].options.actions).toEqual([
      { action: 'refine', title: 'Refine' },
      { action: 'approve-execute', title: 'Approve / Execute' },
    ]);

    const click = waitableEvent({
      notification: harness.shownNotifications[0].options,
      action: 'approve-execute',
    });
    (click.event.notification as { close?: () => void }).close = vi.fn();
    harness.listeners.get('notificationclick')?.(click.event);
    await click.completion();

    expect(harness.openedUrls).toEqual([
      'https://app.example.com/studio/draft-1?intent=approve_execute',
    ]);
    expect(harness.networkRequests).toEqual([]);
  });

  test('hands dismiss to the authenticated Inbox without making a request', async () => {
    const harness = createHarness();
    const click = waitableEvent({
      notification: {
        data: { deepLink: '/tasks?connect_api_url=flow', unreadCount: 1, eventId: 'event-1' },
        close: vi.fn(),
      },
      action: 'propr-dismiss',
    });

    harness.listeners.get('notificationclick')?.(click.event);
    await click.completion();

    expect(harness.openedUrls).toEqual([
      'https://app.example.com/inbox?connect_api_url=flow&intent=dismiss&notification=event-1',
    ]);
    expect(harness.networkRequests).toEqual([]);
    expect(harness.badgeCounts).toEqual([0]);
  });

  test('preserves the exact bounded event id when handing dismiss to the Inbox', async () => {
    const harness = createHarness();
    const click = waitableEvent({
      notification: {
        data: { deepLink: '/tasks', eventId: 'producer:task/42?attempt=2' },
        close: vi.fn(),
      },
      action: 'propr-dismiss',
    });

    harness.listeners.get('notificationclick')?.(click.event);
    await click.completion();

    expect(harness.openedUrls).toEqual([
      'https://app.example.com/inbox?intent=dismiss&notification=producer%3Atask%2F42%3Fattempt%3D2',
    ]);
    expect(harness.networkRequests).toEqual([]);
  });

  test('does not hand an unbounded event id to the Inbox', async () => {
    const harness = createHarness();
    const click = waitableEvent({
      notification: {
        data: { deepLink: '/tasks', eventId: 'x'.repeat(256) },
        close: vi.fn(),
      },
      action: 'propr-dismiss',
    });

    harness.listeners.get('notificationclick')?.(click.event);
    await click.completion();

    expect(harness.openedUrls).toEqual([]);
    expect(harness.networkRequests).toEqual([]);
  });
});
