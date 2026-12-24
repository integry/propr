import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test, type TestContext } from 'node:test';
import express from 'express';
import knex from 'knex';
import { chromium, type Browser, type Page } from 'playwright';
import { closeConnection } from '@propr/core';
import { up as createMcpTables } from '../../core/src/db/migrations/20260910220000_add_mcp.js';
import { up as createMcpAdmin } from '../../core/src/db/migrations/20260911000000_add_mcp_admin_settings.js';
import type { GitHubUser } from '../authTypes.js';
import { configureDemoMode } from '../demoMode.js';
import { mountMcpBrowser } from '../mcp/browser.js';
import { DOT_WORKER_SCOPE } from '../mcp/config.js';
import { createDotWorkerOAuth } from '../mcp/dotOAuth.js';
import { McpOAuthProvider } from '../mcp/oauth.js';
import { digest, McpStore } from '../mcp/store.js';

after(closeConnection);

const admin: GitHubUser = {
  id: '12345', login: 'fixture-admin', username: 'fixture-admin', displayName: 'Fixture',
  email: null, avatarUrl: null, accessToken: 'synthetic-browser-fixture',
};
const csrf = 'fixture-csrf';
const FIXTURE_TIMEOUT_MS = 5_000;
const LAUNCH_TIMEOUT_MS = 25_000;
const CONTEXT_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 10_000;
const INTERACTION_TIMEOUT_MS = 5_000;
const PENDING_TIMEOUT_MS = 5_000;
const CALLBACK_TIMEOUT_MS = 10_000;
// Allow the bounded setup, browser launch, navigation and protocol checks to
// finish, with cleanup headroom. The old 25s test timer could cancel before
// Playwright's own default 30s launch/navigation deadline, with no phase error.
// The no-script case includes three navigations and outcomes. Budget each
// case separately so the later no-script phases can report their own timeout.
// 70s + 98s + four 1s synthetic checks remains below the unchanged 180s
// suite-runner file deadline, with 8s for module startup/cleanup.
const KEYBOARD_CASE_TIMEOUT_MS = 70_000;
const NO_SCRIPT_CASE_TIMEOUT_MS = 98_000;

async function phase<T>(t: TestContext, name: string, timeout: number, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const deadline = new AbortController();
  t.diagnostic(`Dot consent: ${name} (budget ${timeout}ms)`);
  try {
    return await Promise.race([
      run(),
      delay(timeout, undefined, { signal: deadline.signal }).then(() => assert.fail(`Dot consent phase "${name}" timed out after ${timeout}ms`)),
    ]);
  } finally {
    deadline.abort();
    t.diagnostic(`Dot consent: ${name} finished after ${Date.now() - started}ms`);
  }
}

/** A real keyboard command can finish only after the resulting navigation has
 * progressed. Observe the submit handler and held POST before releasing it;
 * only then require the keyboard command's completion. Never suppress a
 * keyboard error or let a failed observation leave the fixture server waiting.
 */
interface HeldSubmission<T> {
  observation: Promise<T>;
  received: Promise<void>;
  submitted: Promise<void>;
  release: () => void;
}

async function observeHeldSubmission<T>({ observation, received, submitted, release }: HeldSubmission<T>, check: (message: T) => void): Promise<void> {
  const deadline = new AbortController();
  // A successful keyboard return is not a prerequisite for observing the held
  // request, but its rejection should still fail immediately.
  const inputFailure = submitted.then(() => new Promise<never>(() => undefined));
  try {
    const [message] = await Promise.race([
      Promise.all([observation, received]),
      inputFailure,
      delay(PENDING_TIMEOUT_MS, undefined, { signal: deadline.signal }).then(() => assert.fail('Expected one held consent POST')),
    ]);
    check(message);
  } finally {
    deadline.abort();
    release();
  }
}

async function listen(t: TestContext, app: ReturnType<typeof express>, tls: { key: Buffer; cert: Buffer }) {
  const server = createServer(tls, app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function openFixturePage(browser: Browser, origins: string[], options?: { javaScriptEnabled?: boolean; width?: number }) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, javaScriptEnabled: options?.javaScriptEnabled,
    viewport: { width: options?.width ?? 1100, height: 800 },
    reducedMotion: options?.width === 320 ? 'reduce' : 'no-preference',
  });
  context.setDefaultTimeout(INTERACTION_TIMEOUT_MS);
  context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
  await context.route('**/*', route => {
    if (origins.includes(new URL(route.request().url()).origin)) return route.continue();
    return route.abort('blockedbyclient');
  });
  return await context.newPage();
}

async function fixture(t: TestContext, beforePost?: () => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'propr-dot-consent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore', timeout: FIXTURE_TIMEOUT_MS });
  const tls = { key: await readFile(join(directory, 'key.pem')), cert: await readFile(join(directory, 'cert.pem')) };
  const app = express();
  app.use((req, _res, next) => {
    req.user = admin;
    Object.assign(req, { isAuthenticated: () => true, session: { mcpCsrf: csrf } });
    next();
  });
  app.post('/mcp/consent', async (_req, _res, next) => { await beforePost?.(); next(); });
  const origin = await listen(t, app, tls);
  const clientApp = express();
  clientApp.get('/callback', (_req, res) => res.type('html').send('<h1>Returned to the fixture app</h1>'));
  const clientOrigin = await listen(t, clientApp, tls);
  const callback = clientOrigin + '/callback';

  configureDemoMode(false);
  const key = randomBytes(32);
  const config = { origin, resource: origin + '/api/mcp', instanceId: 'fixture-consent', encryptionKey: key };
  const environment = { MCP_ENABLED: 'true', MCP_PUBLIC_ORIGIN: origin, MCP_INSTANCE_ID: config.instanceId,
    MCP_ENCRYPTION_KEY: key.toString('base64'), MCP_CONNECT_TRUST: 'false' };
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
  Object.assign(process.env, environment);
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await db.destroy();
  });
  await db.schema.createTable('task_drafts', table => table.string('draft_id').primary());
  await db.schema.createTable('system_configs', table => { table.string('key').primary(); table.text('value'); });
  await db.schema.createTable('instance_members', table => {
    table.string('github_user_id').primary(); table.string('role'); table.string('source'); table.string('github_username');
  });
  await createMcpTables(db); await createMcpAdmin(db);
  await db('instance_members').insert({ github_user_id: admin.id, github_username: admin.username, role: 'admin', source: 'local' });
  const store = new McpStore(db, key);
  const oauth = new McpOAuthProvider(store, config);
  const worker = createDotWorkerOAuth(store, config);
  let repositoryLookups = 0;
  mountMcpBrowser(app, oauth, {
    dotWorker: worker,
    accessibleRepositories: async () => { repositoryLookups++; return []; },
  });
  const client = await worker.clientsStore.registerClient!({
    client_name: 'Fixture Dot worker', token_endpoint_auth_method: 'none', redirect_uris: [callback],
    grant_types: ['authorization_code'], response_types: ['code'],
  });
  const consent = async () => {
    let url = '';
    await worker.authorize(client, {
      redirectUri: callback, resource: new URL(worker.config.resource),
      codeChallenge: createHash('sha256').update(randomBytes(32)).digest('base64url'),
      scopes: [DOT_WORKER_SCOPE], state: 'fixture-state',
    }, { redirect: (value: string) => { url = value; } } as never);
    return url;
  };
  return { origins: [origin, clientOrigin], clientOrigin, callback, consent, repositoryLookups: () => repositoryLookups,
    expire: async (url: string) => db('mcp_records').where({ kind: 'pending', id: digest(new URL(url).searchParams.get('request')!) }).delete() };
}

function consentBrowserExecutable(environment: NodeJS.ProcessEnv, systemChromiumExists: () => boolean): string | undefined {
  // The CI install/preflight prepares the exact Playwright browser revision.
  // Leave executablePath unset so Playwright launches its managed headless
  // shell, and fails clearly if that installation is missing. Do not silently
  // substitute an unrelated system or host-configured Chromium on CI.
  if (environment.CI === 'true' || environment.GITHUB_ACTIONS === 'true') return undefined;
  return environment.CHROMIUM_PATH || (systemChromiumExists() ? '/usr/bin/chromium' : undefined);
}

async function launch(t: TestContext) {
  const executablePath = consentBrowserExecutable(process.env, () => existsSync('/usr/bin/chromium'));
  if (executablePath) assert.ok(existsSync(executablePath), 'Chromium executable not found: check CHROMIUM_PATH');
  t.diagnostic(`Dot consent: ${executablePath ? 'local Chromium executable' : 'managed Playwright Chromium'}`);
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'], timeout: LAUNCH_TIMEOUT_MS });
  t.after(() => browser.close());
  return browser;
}

async function openConsent(page: Page, url: string) {
  // The only relevant resources are the consent document and its inline
  // nonce-protected script; do not wait for unrelated load/idle events.
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
  await page.getByRole('heading', { name: 'Authorize a Dot worker' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Allow Dot worker access' }).waitFor({ state: 'visible' });
  return response;
}

async function assertCallback(page: Page, clientOrigin: string, outcome: 'code' | 'error') {
  await page.waitForURL(url => url.origin === clientOrigin && url.pathname === '/callback', { waitUntil: 'domcontentloaded', timeout: CALLBACK_TIMEOUT_MS });
  const heading = page.getByRole('heading', { name: 'Returned to the fixture app' });
  await heading.waitFor({ state: 'visible' });
  assert.equal(await heading.count(), 1);
  const params = new URL(page.url()).searchParams;
  assert.equal(params.get('state'), 'fixture-state');
  assert.equal(params.has('code'), outcome === 'code');
  assert.equal(params.get('error'), outcome === 'error' ? 'access_denied' : null);
}

test('Dot consent shows pending with keyboard approval and follows only the registered callback', { timeout: KEYBOARD_CASE_TIMEOUT_MS }, async t => {
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const f = await phase(t, 'fixture setup', FIXTURE_TIMEOUT_MS, () => fixture(t, () => { received.resolve(); return release.promise; }));
  const browser = await phase(t, 'browser launch', LAUNCH_TIMEOUT_MS + 1_000, () => launch(t));
  const page = await phase(t, 'mobile browser context', CONTEXT_TIMEOUT_MS, () => openFixturePage(browser, f.origins, { width: 320 }));
  const posts: Array<string | null> = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/mcp/consent') {
      posts.push(new URLSearchParams(request.postData() ?? '').get('decision'));
    }
  });
  const consent = await phase(t, 'initial consent navigation', NAVIGATION_TIMEOUT_MS, async () => openConsent(page, await f.consent()));
  const marker = 'fixture-consent-submit:';
  await phase(t, 'consent checks and submit observer readiness', INTERACTION_TIMEOUT_MS, async () => {
    assert.equal(consent?.headers()['cache-control'], 'no-store');
    assert.equal(consent?.headers()['x-frame-options'], 'DENY');
    const policy = consent?.headers()['content-security-policy'] ?? '';
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    assert.ok(nonce);
    assert.ok(policy.includes(`form-action 'self' ${f.clientOrigin}`));
    assert.ok(policy.includes(`style-src 'nonce-${nonce}'`));
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|\*/);
    assert.equal(await page.locator('script').evaluate(element => (element as HTMLScriptElement).nonce), nonce);
    assert.equal(await page.getByRole('heading', { name: 'Authorize a Dot worker' }).count(), 1);
    await page.getByRole('button', { name: 'Allow Dot worker access' }).focus();
    // Observe after the production submit handler but before Chromium starts
    // navigation. Renderer commands can stall once that navigation is pending.
    await page.evaluate(prefix => {
      document.addEventListener('submit', event => {
        const form = event.target as HTMLFormElement;
        const status = form.querySelector<HTMLElement>('[data-consent-status]')!;
        const allow = form.querySelector('button[value="approve"]');
        const deny = form.querySelector<HTMLButtonElement>('button[value="deny"]');
        // Dispatch a cancellable second intent directly so Chromium's own
        // native in-progress form guard cannot mask a broken app handler.
        const duplicateCancelled = !form.dispatchEvent(new SubmitEvent('submit', {
          bubbles: true, cancelable: true, submitter: deny,
        }));
        console.info(prefix + JSON.stringify({
          status: !status.hidden && status.getClientRects().length ? status.textContent : null,
          busy: form.getAttribute('aria-busy'), button: allow?.textContent,
          disabled: allow?.getAttribute('aria-disabled'), focused: allow === document.activeElement,
          animation: getComputedStyle(status, '::before').animationName, duplicateCancelled,
        }));
      }, { once: true });
    }, marker);
  });
  const observation = page.waitForEvent('console', { predicate: event => event.text().startsWith(marker), timeout: PENDING_TIMEOUT_MS });
  const submitted = page.keyboard.press('Enter');
  await phase(t, 'observe pending consent before releasing POST', PENDING_TIMEOUT_MS + 250, () =>
    observeHeldSubmission({ observation, received: received.promise, submitted, release: release.resolve }, message => {
      const { status, ...pending } = JSON.parse(message.text().slice(marker.length));
      assert.match(status ?? '', /Connecting/);
      assert.deepEqual(pending, {
        busy: 'true', button: 'Allowing…', disabled: 'true', focused: true, animation: 'none', duplicateCancelled: true,
      });
      assert.deepEqual(posts, ['approve'], 'the request is held before the callback response is released');
    }));
  await phase(t, 'approved callback and keyboard completion', CALLBACK_TIMEOUT_MS, async () => {
    await Promise.all([submitted, assertCallback(page, f.clientOrigin, 'code')]);
  });
  assert.deepEqual(posts, ['approve'], 'double submission must not replace approval with denial');
  assert.equal(f.repositoryLookups(), 0);
});

test('Dot consent works without script and explains a consumed authorization without listing repositories', { timeout: NO_SCRIPT_CASE_TIMEOUT_MS }, async t => {
  const f = await phase(t, 'fixture setup', FIXTURE_TIMEOUT_MS, () => fixture(t));
  const browser = await phase(t, 'browser launch', LAUNCH_TIMEOUT_MS + 1_000, () => launch(t));
  const page = await phase(t, 'no-script browser context', CONTEXT_TIMEOUT_MS, () => openFixturePage(browser, f.origins, { javaScriptEnabled: false }));
  for (const decision of ['approve', 'deny'] as const) {
    await phase(t, `${decision} consent navigation`, NAVIGATION_TIMEOUT_MS, async () => openConsent(page, await f.consent()));
    await phase(t, `${decision} callback`, CALLBACK_TIMEOUT_MS, async () => {
      // Start the exact URL wait before clicking. Do not wait for a later load
      // milestone as the response can already have visibly rendered the callback.
      await Promise.all([
        assertCallback(page, f.clientOrigin, decision === 'approve' ? 'code' : 'error'),
        page.getByRole('button', { name: decision === 'approve' ? 'Allow Dot worker access' : 'Deny' }).click({ noWaitAfter: true }),
      ]);
    });
  }

  await phase(t, 'consumed consent navigation and expiry', NAVIGATION_TIMEOUT_MS, async () => {
    const expired = await f.consent();
    await openConsent(page, expired);
    assert.equal(await f.expire(expired), 1);
  });
  await phase(t, 'consumed consent refusal', CALLBACK_TIMEOUT_MS, async () => {
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/mcp/consent'));
    await page.getByRole('button', { name: 'Allow Dot worker access' }).click({ noWaitAfter: true });
    assert.equal((await response).status(), 400);
    const heading = page.getByRole('heading', { name: 'Request expired' });
    await heading.waitFor({ state: 'visible' });
    assert.equal(await heading.count(), 1);
    assert.match(await page.locator('main').innerText(), /return to your (chat )?client.*connect again/is);
    assert.doesNotMatch(await page.locator('main').innerText(), /select.*repositories?/i);
  });
  assert.equal(f.repositoryLookups(), 0);
});

test('Dot consent uses the pinned managed browser in CI and preserves explicit local overrides', { timeout: 1_000 }, () => {
  const noSystemProbe = () => assert.fail('CI and explicit overrides must not probe the system Chromium');
  assert.equal(consentBrowserExecutable({ CI: 'true' }, noSystemProbe), undefined);
  assert.equal(consentBrowserExecutable({ GITHUB_ACTIONS: 'true', CHROMIUM_PATH: '/wrong/host/chromium' }, noSystemProbe), undefined);
  assert.equal(consentBrowserExecutable({ CI: 'false', CHROMIUM_PATH: '/local/chromium' }, noSystemProbe), '/local/chromium');
  assert.equal(consentBrowserExecutable({}, () => true), '/usr/bin/chromium');
  assert.equal(consentBrowserExecutable({}, () => false), undefined);
});

test('held consent observations release the POST even when keyboard completion waits for navigation', { timeout: 1_000 }, async () => {
  const released = Promise.withResolvers<void>();
  let completed = false;
  const submitted = released.promise.then(() => { completed = true; });
  // This models the real browser's pending navigation without a timing sleep.
  await observeHeldSubmission({ observation: Promise.resolve('pending'), received: Promise.resolve(), submitted, release: released.resolve }, message => {
    assert.equal(message, 'pending');
    assert.equal(completed, false);
  });
  await submitted;
  assert.equal(completed, true);
});

test('held consent observations release the POST and propagate a keyboard failure', { timeout: 1_000 }, async () => {
  let released = false;
  await assert.rejects(observeHeldSubmission({
    observation: new Promise<never>(() => undefined),
    received: Promise.resolve(),
    submitted: Promise.reject(new Error('fixture keyboard failure')),
    release: () => { released = true; },
  }, () => assert.fail('Unexpected observation')), /fixture keyboard failure/);
  assert.equal(released, true);
});

test('held consent observations release the POST even when a pending-state assertion fails', { timeout: 1_000 }, async () => {
  const released = Promise.withResolvers<void>();
  await assert.rejects(observeHeldSubmission({
    observation: Promise.resolve('incorrect pending state'),
    received: Promise.resolve(),
    submitted: released.promise,
    release: released.resolve,
  }, () => assert.fail('fixture pending assertion')), /fixture pending assertion/);
  await released.promise;
});
