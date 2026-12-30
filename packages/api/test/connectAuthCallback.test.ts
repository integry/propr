import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import express from 'express';
import session from 'express-session';
import passport from 'passport';
import { createConnectCallbackHandler, createOAuthStartHandler } from '../auth.js';
import { getValidatedRedirectTo } from '../authRedirect.js';
import type { AuthSession } from '../authSession.js';

const originalFrontendUrl = process.env.FRONTEND_URL;

after(async () => {
  if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = originalFrontendUrl;
  await closeConnection();
});

test('Connect login preserves a validated redirect_to across Passport session regeneration', async () => {
  process.env.FRONTEND_URL = 'https://app.example.com';
  const app = express();
  const testPassport = new passport.Passport();
  testPassport.serializeUser((user, done) => done(null, user));
  app.use(session({
    secret: 'connect-callback-test-secret-with-sufficient-length',
    resave: false,
    saveUninitialized: false,
  }));
  app.use(testPassport.initialize());

  const redirectTo = 'https://app.example.com/plans';
  app.get('/start', (req, res) => {
    const validatedRedirect = getValidatedRedirectTo(req.query.redirect_to as string | undefined);
    assert.equal(validatedRedirect, redirectTo);
    const authSession = req.session as AuthSession;
    authSession.redirectTo = validatedRedirect;
    authSession.connectOAuthState = 'validated-state';
    req.session.save(error => {
      if (error) throw error;
      res.sendStatus(204);
    });
  });
  app.get('/callback', createConnectCallbackHandler(async () => ({
    id: '123',
    login: 'octocat',
    username: 'octocat',
    displayName: 'Octocat',
    email: null,
    avatarUrl: null,
    accessToken: 'gho_test',
  })));

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const startResponse = await fetch(`${origin}/start?redirect_to=${encodeURIComponent(redirectTo)}`);
    const cookie = startResponse.headers.get('set-cookie');
    assert.ok(cookie);

    const callbackResponse = await fetch(`${origin}/callback?state=validated-state&code=one-use-code`, {
      headers: { cookie: cookie.split(';', 1)[0] },
      redirect: 'manual',
    });

    assert.equal(callbackResponse.status, 302);
    assert.equal(callbackResponse.headers.get('location'), redirectTo);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('Fly registration survives the session round trip; mismatched state, code type, disabled gate and replays never redeem', async t => {
  const origin = 'https://fixture.fly.dev';
  const registration = '44bce1ec-489e-4cb8-8ff3-f8ce7e1d793c';
  const vars = {
    PROPR_FLY_CONNECT_ORIGIN_PROOF: 'enabled', PROPR_FLY_CONNECT_SIGN_IN: 'enabled',
    PROPR_FLY_CONNECT_REGISTRATION: registration, GH_AUTH_MODE: 'relay', GH_INSTALLATION_ID: '46',
    PROPR_CONNECT_URL: 'https://connect.propr.dev', PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1',
    PROPR_GH_RELAY_TOKEN: 'prt_' + 'a'.repeat(43), API_PUBLIC_URL: origin, FRONTEND_URL: origin,
    GH_OAUTH_CALLBACK_URL: origin + '/api/auth/github/callback',
  };
  const old = Object.fromEntries([...Object.keys(vars), 'COOKIE_DOMAIN'].map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  delete process.env.COOKIE_DOMAIN;
  t.after(() => { for (const [k,v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const app = express();
  const localPassport = new passport.Passport();
  localPassport.serializeUser((user, done) => done(null, user));
  app.use(session({ secret: 'test-only-fly-registration', resave: false, saveUninitialized: false }));
  app.use(localPassport.initialize());
  app.get('/start', createOAuthStartHandler('connect', false));
  const exchanges: string[] = [];
  app.get('/callback', createConnectCallbackHandler(async ({ code }) => {
    exchanges.push(code);
    return { id: '123', login: 'octocat', username: 'octocat', displayName: 'Octocat', email: null, avatarUrl: null, accessToken: 'gho_test' };
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  async function start() {
    const r = await fetch(base + '/start', { redirect: 'manual' });
    const target = new URL(r.headers.get('location')!);
    assert.equal(target.origin, vars.PROPR_CONNECT_URL);
    assert.equal(target.searchParams.get('origin_registration'), registration);
    assert.equal(target.searchParams.get('callback_url'), vars.GH_OAUTH_CALLBACK_URL);
    assert.ok(!target.href.includes(vars.PROPR_GH_RELAY_TOKEN));
    return { state: target.searchParams.get('state')!, cookie: r.headers.get('set-cookie')!.split(';')[0] };
  }
  const callback = ({ state, cookie }: { state: string; cookie: string }, code: string) => fetch(
    base + '/callback?' + new URLSearchParams({ state, code }),
    { headers: { cookie }, redirect: 'manual' },
  );
  const code = 'pia_origin_' + 'A'.repeat(43);
  const a = await start();
  await callback({ ...a, state: 'wrong' }, code);
  await callback(a, code);
  await callback(await start(), 'pia_legacy');
  const b = await start();
  delete process.env.PROPR_FLY_CONNECT_SIGN_IN;
  await callback(b, code);
  assert.deepEqual(exchanges, []);
  process.env.PROPR_FLY_CONNECT_SIGN_IN = 'enabled';
  const c = await start();
  await callback(c, code);
  await callback(c, code);
  assert.deepEqual(exchanges, [code]);
});
