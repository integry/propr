/**
 * Device sign-in (#3867): when a device session is cleared for a new sign-in,
 * every later request from that browser (other tabs, the socket, the next page
 * load) must still explain why, not only the one request that found the
 * expiry. Run with:
 * `NODE_ENV=test npx tsx --test packages/api/test/deviceAuthReauthReason.test.ts`
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { Request, Response } from 'express';
import { Server as SocketIOServer, type Socket as ServerSocket } from 'socket.io';
import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';
import { closeConnection } from '@propr/core';
import { authenticateSocketRequest, SocketAuthenticationError, type SocketAuthenticationDependencies, type SocketPrincipal } from '../auth.js';
import { configureSocketAuthentication, revalidateSocketAuthentication } from '../services/socketAuthentication.js';
import type { GitHubUser } from '../authTypes.js';
import { configureDemoMode, resetConfiguredDemoMode } from '../demoMode.js';
import { DEVICE_SIGN_IN_EXPIRED, DEVICE_SIGN_IN_EXPIRED_MESSAGE } from '../deviceGrantRenewal.js';
import {
  REAUTH_REASON_COOKIE,
  reauthReasonFromCookieHeader,
  rememberReauthReason,
  unauthenticatedResponseBody,
} from '../reauthReasonCookie.js';
import { ACCESS_TOKEN, Browser, REFRESH_TOKEN, startHarness } from './deviceAuthHarness.js';

const RELAY = 'https://relay.example.test/v1';
const EIGHT_HOURS_S = 28_800;
const originalFetch = globalThis.fetch;
const previousEnv = {
  url: process.env.PROPR_GH_RELAY_URL,
  token: process.env.PROPR_GH_RELAY_TOKEN,
  apiPublicUrl: process.env.API_PUBLIC_URL,
};
const REAUTH_BODY = {
  error: 'GitHub authentication expired',
  code: 'GITHUB_REAUTH_REQUIRED',
  reason: DEVICE_SIGN_IN_EXPIRED,
  message: DEVICE_SIGN_IN_EXPIRED_MESSAGE,
};

const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(() => {
  configureDemoMode(false);
  process.env.PROPR_GH_RELAY_URL = RELAY;
  process.env.PROPR_GH_RELAY_TOKEN = 'prt_relay';
  // The relay has no refresh route for device grants yet.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith(RELAY) ? new Response('Not Found', { status: 404 }) : originalFetch(input, init);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetConfiguredDemoMode();
  restore('PROPR_GH_RELAY_URL', previousEnv.url);
  restore('PROPR_GH_RELAY_TOKEN', previousEnv.token);
  restore('API_PUBLIC_URL', previousEnv.apiPublicUrl);
});

after(async () => {
  await closeConnection();
});

async function signIn(harness: Awaited<ReturnType<typeof startHarness>>, browser: Browser) {
  const start = await browser.post('/api/auth/device/start');
  harness.clock.now += 5_000;
  harness.github.tokenAnswers.push({
    access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: EIGHT_HOURS_S, refresh_token_expires_in: 15_897_600,
  });
  const done = await browser.post('/api/auth/device/poll', { attempt: start.body.attempt });
  assert.deepEqual(done.body, { status: 'complete' }, done.text);
}

/** A browser whose device session has just been cleared because its grant cannot be renewed. */
async function clearedDeviceSession() {
  const harness = await startHarness();
  harness.clock.now = Date.now() - 9 * 60 * 60 * 1000;
  const browser = new Browser(harness.origin);
  await signIn(harness, browser);
  const tab = browser.tab();
  const first = await browser.getWithStatus('/api/auth/user');
  assert.equal(first.status, 401);
  assert.deepEqual(first.body, REAUTH_BODY);
  return { harness, browser, tab };
}

test('after the session is cleared, a following request without a session still gets the reason', async () => {
  const { harness, browser, tab } = await clearedDeviceSession();
  try {
    assert.equal(browser.jar.get(REAUTH_REASON_COOKIE), DEVICE_SIGN_IN_EXPIRED);
    assert.equal((await browser.get('/me')).authenticated, false, 'the session is gone');

    // The next page load in the same browser.
    const next = await browser.getWithStatus('/api/auth/user');
    assert.equal(next.status, 401);
    assert.deepEqual(next.body, REAUTH_BODY);

    // A brand-new request with no session cookie at all, only the reason.
    const fresh = new Browser(harness.origin);
    fresh.jar.set(REAUTH_REASON_COOKIE, DEVICE_SIGN_IN_EXPIRED);
    assert.deepEqual((await fresh.getWithStatus('/api/auth/user')).body, REAUTH_BODY);

    // Another request still carries the destroyed session ID and no reason cookie.
    assert.equal(tab.jar.has(REAUTH_REASON_COOKIE), false);
    const tampered = tab.tab();
    tampered.jar.set('connect.sid', `${tampered.jar.get('connect.sid')}invalid-signature`);
    assert.deepEqual(await tampered.getWithStatus('/api/auth/user'), { status: 401, body: { error: 'Unauthorized' } });
    assert.deepEqual(await tab.getWithStatus('/api/auth/user'), { status: 401, body: REAUTH_BODY });
    assert.equal(tab.jar.get(REAUTH_REASON_COOKIE), DEVICE_SIGN_IN_EXPIRED);
  } finally {
    await harness.close();
  }
});

test('all five concurrent requests with a rejected device renewal return the reason', async () => {
  const harness = await startHarness();
  try {
    harness.clock.now = Date.now() - 9 * 60 * 60 * 1000;
    const browser = new Browser(harness.origin);
    await signIn(harness, browser);
    let renewalAttempts = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(RELAY)) return originalFetch(input, init);
      renewalAttempts++;
      return Response.json({ error: 'bad_refresh_token' }, { status: 400 });
    }) as typeof fetch;
    const tabs = Array.from({ length: 5 }, () => browser.tab());
    const results = await Promise.all(tabs.map(tab => tab.getWithStatus('/api/auth/user')));
    for (const [index, result] of results.entries()) {
      assert.deepEqual(result, { status: 401, body: REAUTH_BODY });
      assert.equal(tabs[index].jar.get(REAUTH_REASON_COOKIE), DEVICE_SIGN_IN_EXPIRED);
    }
    assert.equal(renewalAttempts, 1);
  } finally {
    await harness.close();
  }
});

test('a successful sign-in clears the remembered reason', async () => {
  const { harness, browser } = await clearedDeviceSession();
  try {
    harness.clock.now = Date.now();
    await signIn(harness, browser);
    assert.equal(browser.jar.has(REAUTH_REASON_COOKIE), false);
    assert.equal((await browser.getWithStatus('/api/auth/user')).status, 200);
  } finally {
    await harness.close();
  }
});

test('once the login page has shown it, the reason is forgotten', async () => {
  const { harness, browser } = await clearedDeviceSession();
  try {
    assert.deepEqual(await browser.get('/api/auth/reauth-reason'), { reason: DEVICE_SIGN_IN_EXPIRED });
    assert.equal(browser.jar.get(REAUTH_REASON_COOKIE), DEVICE_SIGN_IN_EXPIRED);
    const cleared = await browser.post('/api/auth/reauth-reason/clear');
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.body, { reason: DEVICE_SIGN_IN_EXPIRED });
    assert.equal(browser.jar.has(REAUTH_REASON_COOKIE), false);
    assert.deepEqual(await browser.get('/api/auth/reauth-reason'), { reason: null });
    assert.deepEqual((await browser.post('/api/auth/reauth-reason/clear')).body, { reason: null });
    assert.deepEqual((await browser.getWithStatus('/api/auth/user')).body, { error: 'Unauthorized' });
  } finally {
    await harness.close();
  }
});

test('the reason cookie is short-lived, HttpOnly, SameSite=Lax, Secure on HTTPS, and holds no user data', () => {
  const capture = () => {
    const cookies: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
    const res = { cookie: (name: string, value: string, options: Record<string, unknown>) => { cookies.push({ name, value, options }); } };
    return { res: res as unknown as Response, cookies };
  };

  process.env.API_PUBLIC_URL = 'https://propr.example.test';
  const https = capture();
  rememberReauthReason(https.res, DEVICE_SIGN_IN_EXPIRED);
  assert.deepEqual(https.cookies, [{
    name: REAUTH_REASON_COOKIE,
    value: DEVICE_SIGN_IN_EXPIRED,
    options: { path: '/', secure: true, httpOnly: true, sameSite: 'lax', maxAge: 10 * 60 * 1000 },
  }]);

  process.env.API_PUBLIC_URL = 'http://127.0.0.1:4000';
  const http = capture();
  rememberReauthReason(http.res, DEVICE_SIGN_IN_EXPIRED);
  assert.equal(http.cookies[0]?.options.secure, false);

  // Only allowlisted values are ever written or read back.
  const other = capture();
  rememberReauthReason(other.res, 'renewal_revoked');
  rememberReauthReason(other.res, 'octocat');
  rememberReauthReason(other.res, undefined);
  assert.deepEqual(other.cookies, []);
  assert.equal(reauthReasonFromCookieHeader(`${REAUTH_REASON_COOKIE}=octocat`), undefined);
  assert.equal(reauthReasonFromCookieHeader(`a=b; ${REAUTH_REASON_COOKIE}=${DEVICE_SIGN_IN_EXPIRED}`), DEVICE_SIGN_IN_EXPIRED);
  assert.deepEqual(unauthenticatedResponseBody({ headers: { cookie: `${REAUTH_REASON_COOKIE}=<script>` } } as Request), { error: 'Unauthorized' });
});

function deviceUser(overrides: Partial<GitHubUser> = {}): GitHubUser {
  return {
    id: '583231', login: 'octocat', username: 'octocat', displayName: 'octocat', email: null, avatarUrl: null,
    accessToken: '', oauthSource: 'connect', signInMethod: 'device', ...overrides,
  };
}

function socketRequest(user: GitHubUser | undefined, cookie?: string): Request {
  return {
    user,
    headers: cookie ? { cookie } : {},
    isAuthenticated: () => Boolean(user),
  } as unknown as Request;
}

const socketDependencies = (refreshStatus: 'reauth-required' | 'refreshed' = 'refreshed'): SocketAuthenticationDependencies => ({
  validateToken: async () => null,
  validateInstanceToken: async () => null,
  isWhitelisted: () => true,
  resolveInstanceAuthorization: async () => { throw new Error('not reached'); },
  refreshToken: async () => ({ status: refreshStatus }),
} as unknown as SocketAuthenticationDependencies);

async function socketError(request: Request, dependencies = socketDependencies()): Promise<SocketAuthenticationError> {
  try {
    await authenticateSocketRequest(request, dependencies);
  } catch (error) {
    assert.ok(error instanceof SocketAuthenticationError);
    return error;
  }
  assert.fail('the socket was accepted');
}

test('socket: a device session needing a new sign-in reports device_sign_in_expired', async () => {
  const invalid = await socketError(socketRequest(deviceUser({ githubAuthInvalid: true })));
  assert.equal(invalid.code, 'GITHUB_REAUTH_REQUIRED');
  assert.equal(invalid.reason, DEVICE_SIGN_IN_EXPIRED);

  const expired = await socketError(
    socketRequest(deviceUser({ accessToken: 'ghu_old', tokenExpiresAt: Date.now() - 1_000 })),
    socketDependencies('reauth-required'),
  );
  assert.equal(expired.code, 'GITHUB_REAUTH_REQUIRED');
  assert.equal(expired.reason, DEVICE_SIGN_IN_EXPIRED);

  // Connect and GitHub OAuth sessions keep the plain code.
  const connect = await socketError(socketRequest(deviceUser({ signInMethod: undefined, githubAuthInvalid: true })));
  assert.equal(connect.code, 'GITHUB_REAUTH_REQUIRED');
  assert.equal(connect.reason, undefined);
});

test('socket: a handshake without a session reports the remembered reason', async () => {
  const remembered = await socketError(socketRequest(undefined, `${REAUTH_REASON_COOKIE}=${DEVICE_SIGN_IN_EXPIRED}`));
  assert.equal(remembered.code, 'GITHUB_REAUTH_REQUIRED');
  assert.equal(remembered.reason, DEVICE_SIGN_IN_EXPIRED);

  const anonymous = await socketError(socketRequest(undefined));
  assert.equal(anonymous.code, 'AUTHENTICATION_REQUIRED');
  assert.equal(anonymous.reason, undefined);
});

const socketPrincipal: SocketPrincipal = {
  user: deviceUser(),
  authorization: { role: 'member', permissions: [], source: 'implicit' },
};

const onceSocket = (socket: ClientSocket, event: 'connect' | 'connect_error') => new Promise<unknown>((resolve, reject) => {
  socket.once(event, resolve);
  socket.once(event === 'connect' ? 'connect_error' : 'connect', () => reject(new Error(`expected ${event}`)));
});

test('carries the device sign-in reason on handshake and revalidation errors', async () => {
  const httpServer = createServer();
  const io = new SocketIOServer(httpServer, { transports: ['websocket'] });
  let expired = false;
  let handshakeRefused = true;
  configureSocketAuthentication(io, {
    engineMiddleware: [],
    authenticate: async () => {
      if (handshakeRefused || expired) {
        throw new SocketAuthenticationError('GITHUB_REAUTH_REQUIRED', 'GitHub authentication expired', 'device_sign_in_expired');
      }
      return socketPrincipal;
    },
  });
  let serverSocket: ServerSocket | undefined;
  io.on('connection', socket => { serverSocket = socket; });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const refused = createSocketClient(url, { transports: ['websocket'], reconnection: false });
  const client = createSocketClient(url, { transports: ['websocket'], reconnection: false, autoConnect: false });

  try {
    const error = await onceSocket(refused, 'connect_error');
    assert.deepEqual((error as Error & { data?: unknown }).data, { code: 'GITHUB_REAUTH_REQUIRED', reason: 'device_sign_in_expired' });

    handshakeRefused = false;
    const authenticationError = new Promise<unknown>(resolve => client.once('authentication:error', resolve));
    client.connect();
    await onceSocket(client, 'connect');
    expired = true;
    assert(serverSocket);
    assert.equal(await revalidateSocketAuthentication(serverSocket), false);
    assert.deepEqual(await authenticationError, { code: 'GITHUB_REAUTH_REQUIRED', reason: 'device_sign_in_expired' });
  } finally {
    refused.disconnect();
    client.disconnect();
    await io.close();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  }
});
