/**
 * #4118 G5: reloading a page while the instance is down, in a tab the
 * dashboard's service worker controls, must show the rollback guard's page,
 * not Chrome's own error page. The worker passes a page load on with
 * `fetch(request)`, which Chrome sends with `Sec-Fetch-Dest: empty`: the
 * guard used to answer that with an empty 503.
 *
 * Runs the real propr-ui/public/service-worker.js in Playwright Chromium,
 * first against a stand-in for the instance (so the worker installs and
 * controls the tab), then against the guard on the same port, with the
 * instance unreachable. Skipped when Chromium cannot be launched.
 *
 * Run with: NODE_ENV=test npx tsx --test packages/api/test/proprUpdateGuardServiceWorker.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createRollbackGuard, hashRollbackKey } from '../services/proprUpdate/rollbackGuard.js';
import { serveRollbackGuard } from '../services/proprUpdate/rollbackGuardServer.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../propr-ui/public');
const OLD = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
const NEW = 'docker.io/propr/app:0.9.93@sha256:' + '2b'.repeat(32);

const INSTANCE_PAGE = '<!doctype html><html><head><title>Instance</title></head><body><h1>Instance</h1>'
  + '<script>navigator.serviceWorker.register("/service-worker.js")</script></body></html>';

/**
 * The only files the stand-in serves from propr-ui/public, read once here: a
 * request only looks its path up in this map, so nothing from it reaches the
 * file system.
 */
const STATIC_FILES: ReadonlyMap<string, { body: Buffer; type: string }> = new Map(
  ([
    ['service-worker.js', 'text/javascript'],
    ['manifest.webmanifest', 'application/manifest+json'],
    ...['icons/pwa-192x192.png', 'icons/pwa-512x512.png', 'icons/pwa-maskable-512x512.png', 'apple-touch-icon.png',
      'logo.png', 'logo-loading.png', 'media/logo-and-name.png'].map(file => [file, 'image/png'] as const),
  ] as const).map(([file, type]) => [`/${file}`, { body: readFileSync(join(PUBLIC_DIR, file)), type }]),
);

/** A stand-in for the running instance: pages, the worker and the shell files it precaches. */
function serveInstance(port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/pwa-shell-assets.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
      return;
    }
    const asset = STATIC_FILES.get(path);
    if (asset) {
      res.writeHead(200, { 'Content-Type': asset.type });
      res.end(asset.body);
      return;
    }
    if (path.endsWith('.png')) {
      res.writeHead(404).end();
      return;
    }
    // A fixed page: the request path is never echoed into the HTML.
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INSTANCE_PAGE);
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function launchChromium() {
  try {
    const { chromium } = await import('playwright');
    return await chromium.launch();
  } catch {
    return null;
  }
}

test('a reload while the instance is down shows the guard page through the service worker (G5)', async t => {
  const browser = await launchChromium();
  if (!browser) {
    t.skip('Playwright Chromium is not available');
    return;
  }
  const instance = await serveInstance(0);
  const { port } = instance.address() as AddressInfo;
  let guardServer: Server | null = null;
  try {
    const context = await browser.newContext({ serviceWorkers: 'allow' });
    const tab = await context.newPage();
    await tab.goto(`http://localhost:${port}/settings?tab=about`);
    await tab.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await tab.reload();
    assert.equal(await tab.evaluate(() => navigator.serviceWorker.controller !== null), true, 'the worker controls the tab');

    // The instance goes down; the guard takes its port and cannot reach it.
    await new Promise<void>(resolve => { instance.close(() => resolve()); instance.closeAllConnections(); });
    const guard = createRollbackGuard({
      config: {
        app: 'my-propr', machineId: 'm-1', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.93',
        keyHash: hashRollbackKey('one-time-key'), port, deadlineAt: Date.now() + 60 * 60_000,
      },
      client: {
        getMachine: async () => ({ id: 'm-1', state: 'started', config: { image: NEW, metadata: {} } }),
        updateMachine: async () => { throw new Error('not in this test'); },
      },
      token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
      instanceVersion: async () => null,
      instanceHealthy: async () => false,
      instanceReachable: async () => false,
      log: () => undefined,
    });
    const seen: IncomingHttpHeaders[] = [];
    guardServer = serveRollbackGuard(guard, { port, host: '127.0.0.1', watchIntervalMs: 60_000, sampleIntervalMs: 60_000, exit: () => undefined });
    guardServer.prependListener('request', req => { if (!(req.url ?? '').startsWith('/service-worker.js')) seen.push(req.headers); });
    await new Promise(resolve => guardServer!.once('listening', resolve));

    for (const path of ['/settings?tab=about', '/health']) {
      const answer = await tab.goto(`http://localhost:${port}${path}`);
      assert.equal(answer?.status(), 503, path);
      assert.match(await tab.title(), /ProPR update: 0\.9\.93/, `${path} shows the guard page`);
    }
    await tab.reload();
    assert.match(await tab.title(), /ProPR update: 0\.9\.93/, 'a reload shows the guard page');
    // The page loads reached the guard through the worker, not past it.
    assert.ok(seen.some(headers => headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'empty'));
    await context.close();
  } finally {
    await browser.close();
    guardServer?.close();
    instance.close();
  }
});
