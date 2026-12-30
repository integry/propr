import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptsConnectGrant,
  buildConnectAuthorizationUrl,
  flyLoginRegistration,
  resolveDeviceClientId,
  redeemConnectAuthorizationCode,
  resolveBrowserAuthMode,
} from '../connectAuth.js';

test('relay tunnel mode uses Connect without local OAuth credentials', () => {
  assert.equal(resolveBrowserAuthMode({
    PROPR_UI_TUNNEL_ENABLED: 'true',
    PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1',
    PROPR_GH_RELAY_TOKEN: 'prt_secret',
  }), 'connect');
});

test('relay tunnel mode preserves Connect for operator-supplied service endpoints', () => {
  assert.equal(resolveBrowserAuthMode({
    PROPR_UI_TUNNEL_ENABLED: 'true',
    PROPR_GH_RELAY_URL: 'https://relay.example.com/v1',
    PROPR_GH_RELAY_TOKEN: 'prt_secret',
    PROPR_CONNECT_URL: 'https://connect.example.com',
  }), 'connect');
});

test('local relay mode uses Connect without a per-instance OAuth App', () => {
  assert.equal(resolveBrowserAuthMode({
    PROPR_UI_TUNNEL_ENABLED: 'false',
    PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1',
    PROPR_GH_RELAY_TOKEN: 'prt_secret',
    GH_OAUTH_CALLBACK_URL: 'http://localhost:4000/api/auth/github/callback',
  }), 'connect');
});

test('off-tunnel relay inference uses the shared canonical loopback rule', () => {
  for (const callbackUrl of [
    'http://api.dev.localhost:4000/api/auth/github/callback',
    'http://127.0.0.2:4000/api/auth/github/callback',
    'http://127.42.7.9:4000/api/auth/github/callback',
    'http://[::1]:4000/api/auth/github/callback',
  ]) {
    assert.equal(resolveBrowserAuthMode({
      PROPR_UI_TUNNEL_ENABLED: 'false',
      PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1',
      PROPR_GH_RELAY_TOKEN: 'prt_secret',
      GH_OAUTH_CALLBACK_URL: callbackUrl,
    }), 'connect', callbackUrl);
  }

  for (const callbackUrl of [
    'https://api.example.com/api/auth/github/callback',
    'https://localhost:4000/api/auth/github/callback',
    'http://127.1:4000/api/auth/github/callback',
    'http://0177.0.0.1:4000/api/auth/github/callback',
    'http://localhost.:4000/api/auth/github/callback',
    'http://localhost:4000/not-the-auth-callback',
  ]) {
    assert.equal(resolveBrowserAuthMode({
      PROPR_UI_TUNNEL_ENABLED: 'false',
      PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1',
      PROPR_GH_RELAY_TOKEN: 'prt_secret',
      GH_OAUTH_CALLBACK_URL: callbackUrl,
    }), 'device', callbackUrl);
  }
});

test('off-tunnel custom relay enrollment does not infer hosted Connect auth', () => {
  assert.equal(resolveBrowserAuthMode({
    PROPR_UI_TUNNEL_ENABLED: 'false',
    PROPR_GH_RELAY_URL: 'https://relay.example.com/v1',
    PROPR_GH_RELAY_TOKEN: 'prt_secret',
    GH_OAUTH_CALLBACK_URL: 'http://localhost:4000/api/auth/github/callback',
  }), 'disabled');
});

test('browser sign-in mode for every combination of OAuth client, tunnel, callback and relay', () => {
  const relay = { PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1', PROPR_GH_RELAY_TOKEN: 'prt_secret' };
  const oauth = { GH_OAUTH_CLIENT_ID: 'real-client-id', GH_OAUTH_CLIENT_SECRET: 'real-client-secret' };
  const tunnel = { PROPR_UI_TUNNEL_ENABLED: 'true' };
  const loopback = { GH_OAUTH_CALLBACK_URL: 'http://localhost:4000/api/auth/github/callback' };
  const publicHost = { GH_OAUTH_CALLBACK_URL: 'https://my-propr.fly.dev/api/auth/github/callback' };
  const privateHost = { GH_OAUTH_CALLBACK_URL: 'https://propr.internal.example/api/auth/github/callback' };
  const cases: Array<[string, NodeJS.ProcessEnv, string]> = [
    ['own OAuth client only', { ...oauth }, 'github'],
    ['own OAuth client on a public host', { ...oauth, ...publicHost }, 'github'],
    ['own OAuth client next to a relay', { ...oauth, ...relay, ...publicHost }, 'github'],
    ['tunnel with a relay', { ...tunnel, ...relay }, 'connect'],
    ['tunnel with a relay and an OAuth client', { ...tunnel, ...relay, ...oauth }, 'connect'],
    ['tunnel without a relay', { ...tunnel }, 'disabled'],
    ['relay on loopback', { ...relay, ...loopback }, 'connect'],
    ['relay-only on a public host', { ...relay, ...publicHost }, 'device'],
    ['relay-only on a private host', { ...relay, ...privateHost }, 'device'],
    ['relay-only without a callback URL', { ...relay }, 'device'],
    ['relay token without a relay URL', { PROPR_GH_RELAY_TOKEN: 'prt_secret', ...publicHost }, 'disabled'],
    ['nothing configured', { ...publicHost }, 'disabled'],
    ['operator relay without its client ID', { PROPR_GH_RELAY_URL: 'https://relay.example.com/v1', PROPR_GH_RELAY_TOKEN: 'prt_secret', ...publicHost }, 'disabled'],
    ['operator relay with its client ID', { PROPR_GH_RELAY_URL: 'https://relay.example.com/v1', PROPR_GH_RELAY_TOKEN: 'prt_secret', PROPR_GH_DEVICE_CLIENT_ID: 'Iv23custom', ...publicHost }, 'device'],
    ['own App keeping API auth next to a relay', { ...relay, GH_AUTH_MODE: 'app', GH_APP_ID: '42', GH_INSTALLATION_ID: '777', ...publicHost }, 'disabled'],
    ['own App keeping API auth next to an operator relay with its client ID', { PROPR_GH_RELAY_URL: 'https://relay.example.com/v1', PROPR_GH_RELAY_TOKEN: 'prt_secret', PROPR_GH_DEVICE_CLIENT_ID: 'Iv23custom', GH_AUTH_MODE: ' App ', ...publicHost }, 'disabled'],
    ['own App configured but relay mode pinned', { ...relay, GH_AUTH_MODE: 'relay', GH_APP_ID: '42', GH_INSTALLATION_ID: '777', ...publicHost }, 'device'],
    ['explicit device', { PROPR_WEB_AUTH_MODE: 'Device', ...oauth }, 'device'],
    ['explicit github wins over device inference', { PROPR_WEB_AUTH_MODE: 'github', ...relay }, 'github'],
    ['explicit disabled wins over device inference', { PROPR_WEB_AUTH_MODE: 'disabled', ...relay }, 'disabled'],
  ];
  for (const [label, env, expected] of cases) {
    assert.equal(resolveBrowserAuthMode(env), expected, label);
  }
});

test('device sign-in uses the shared App client ID unless overridden', () => {
  assert.equal(resolveDeviceClientId({}), 'Iv23liTCmmSNYyD0NtZA');
  assert.equal(resolveDeviceClientId({ PROPR_GH_DEVICE_CLIENT_ID: '  ' }), 'Iv23liTCmmSNYyD0NtZA');
  assert.equal(resolveDeviceClientId({ PROPR_GH_DEVICE_CLIENT_ID: 'your_client_id' }), 'Iv23liTCmmSNYyD0NtZA');
  assert.equal(resolveDeviceClientId({ PROPR_GH_DEVICE_CLIENT_ID: ' Iv23custom ' }), 'Iv23custom');
});

test('literal example OAuth placeholders do not enable GitHub web auth', () => {
  assert.equal(resolveBrowserAuthMode({
    GH_OAUTH_CLIENT_ID: 'your_github_oauth_client_id',
    GH_OAUTH_CLIENT_SECRET: 'your_github_oauth_client_secret',
  }), 'disabled');
});

test('explicit custom GitHub web auth remains supported', () => {
  assert.equal(resolveBrowserAuthMode({
    GH_OAUTH_CLIENT_ID: 'real-client-id',
    GH_OAUTH_CLIENT_SECRET: 'real-client-secret',
  }), 'github');
});

test('explicit custom GitHub web auth wins over relay inference off-tunnel', () => {
  assert.equal(resolveBrowserAuthMode({
    PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1',
    PROPR_GH_RELAY_TOKEN: 'prt_secret',
    GH_OAUTH_CLIENT_ID: 'real-client-id',
    GH_OAUTH_CLIENT_SECRET: 'real-client-secret',
  }), 'github');
});

test('Connect authorization URL carries the exact callback and CSRF state', () => {
  const url = new URL(buildConnectAuthorizationUrl({
    callbackUrl: 'https://t-abc.propr.dev/api/auth/github/callback',
    state: 'random-state',
    installationId: '123',
  }));
  assert.equal(url.origin, 'https://connect.propr.dev');
  assert.equal(url.pathname, '/instance-login');
  assert.equal(url.searchParams.get('callback_url'), 'https://t-abc.propr.dev/api/auth/github/callback');
  assert.equal(url.searchParams.get('state'), 'random-state');
  assert.equal(url.searchParams.get('installation_id'), '123');
});

test('Connect authorization URL rejects configured query strings and fragments', () => {
  for (const connectOrigin of [
    'https://connect.propr.dev?tenant=attacker',
    'https://connect.propr.dev#attacker',
  ]) {
    assert.throws(() => buildConnectAuthorizationUrl({
      connectOrigin,
      callbackUrl: 'https://t-abc.propr.dev/api/auth/github/callback',
      state: 'random-state',
    }), /PROPR_CONNECT_URL must be a bare HTTPS origin/);
  }
});

test('redeems a Connect code server-to-server without exposing the relay token in the body', async () => {
  let relayRequest: Request | undefined;
  let githubRequest: Request | undefined;
  const user = await redeemConnectAuthorizationCode({
    code: 'pia_code',
    relayUrl: 'https://webhook.propr.dev/v1',
    relayToken: 'prt_relay_secret',
    fetchImpl: (async (input, init) => {
      const request = new Request(input, init);
      if (request.url === 'https://api.github.com/user') {
        githubRequest = request;
        return Response.json({ id: 583231, login: 'octocat' });
      }
      relayRequest = request;
      return Response.json({
        username: 'octocat',
        avatar_url: 'https://avatar.test/1',
        access_token: 'gho_user_secret',
      });
    }) as typeof fetch,
  });

  assert.equal(relayRequest?.url, 'https://webhook.propr.dev/v1/auth/instance-grants/redeem');
  assert.equal(relayRequest?.headers.get('authorization'), 'Bearer prt_relay_secret');
  assert.deepEqual(JSON.parse(await relayRequest!.text()), { code: 'pia_code' });
  assert.equal(githubRequest?.headers.get('authorization'), 'Bearer gho_user_secret');
  assert.equal(user.id, '583231');
  assert.equal(user.username, 'octocat');
  assert.equal(user.accessToken, 'gho_user_secret');
});

test('binds the Connect identity username to the validated token owner', async () => {
  const user = await redeemConnectAuthorizationCode({
    code: 'pia_code',
    relayUrl: 'https://webhook.propr.dev/v1',
    relayToken: 'prt_relay_secret',
    fetchImpl: (async (input) => {
      if (String(input) === 'https://api.github.com/user') {
        return Response.json({ id: 583231, login: 'verified-owner' });
      }
      return Response.json({
        username: 'different-relay-user',
        avatar_url: null,
        access_token: 'gho_user_secret',
      });
    }) as typeof fetch,
  });

  assert.equal(user.login, 'verified-owner');
  assert.equal(user.username, 'verified-owner');
  assert.equal(user.displayName, 'verified-owner');
});

test('preserves expiring OAuth grant fields returned by Connect', async () => {
  const before = Date.now();
  const user = await redeemConnectAuthorizationCode({
    code: 'pia_code',
    relayUrl: 'https://webhook.propr.dev/v1',
    relayToken: 'prt_relay_secret',
    fetchImpl: (async (input) => {
      if (String(input) === 'https://api.github.com/user') {
        return Response.json({ id: 583231, login: 'octocat' });
      }
      return Response.json({
        username: 'octocat',
        avatar_url: null,
        access_token: 'gho_user_secret',
        refresh_token: 'ghr_refresh_secret',
        expires_in: 28_800,
        refresh_token_expires_in: 15_897_600,
      });
    }) as typeof fetch,
  });

  assert.equal(user.oauthSource, 'connect');
  assert.equal(user.refreshToken, 'ghr_refresh_secret');
  assert.ok((user.tokenExpiresAt || 0) >= before + 28_800_000);
  assert.ok((user.refreshTokenExpiresAt || 0) >= before + 15_897_600_000);
});

test('Fly sign-in requires exact opt-ins and selects only this registration on the hosted Connect path', () => {
  const origin = 'https://fixture.fly.dev';
  const registration = '44bce1ec-489e-4cb8-8ff3-f8ce7e1d793c';
  const env = {
    PROPR_FLY_CONNECT_ORIGIN_PROOF: 'enabled', PROPR_FLY_CONNECT_SIGN_IN: 'enabled',
    PROPR_FLY_CONNECT_REGISTRATION: registration, GH_AUTH_MODE: 'relay', GH_INSTALLATION_ID: '46',
    PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1', PROPR_GH_RELAY_TOKEN: 'prt_' + 'a'.repeat(43),
    FRONTEND_URL: origin, API_PUBLIC_URL: origin, GH_OAUTH_CALLBACK_URL: origin + '/api/auth/github/callback',
  };
  assert.equal(resolveBrowserAuthMode(env), 'connect');
  const code = 'pia_origin_' + 'a'.repeat(43);
  const binding = flyLoginRegistration(env);
  assert.equal(binding, registration);
  const target = new URL(buildConnectAuthorizationUrl({callbackUrl: env.GH_OAUTH_CALLBACK_URL, state: 'test-state', originRegistration: binding}));
  assert.equal(target.searchParams.get('origin_registration'), registration);
  assert.equal(target.origin, 'https://connect.propr.dev');
  assert.equal(acceptsConnectGrant(code, binding, env), true);
  assert.equal(acceptsConnectGrant('pia_old_grant', binding, env), false);
  assert.equal(acceptsConnectGrant(code, undefined, env), false);
  assert.equal(acceptsConnectGrant('pia_old_grant', undefined, env), true);
  for (const change of [
    {PROPR_FLY_CONNECT_SIGN_IN: undefined}, {PROPR_FLY_CONNECT_ORIGIN_PROOF: 'true'},
    {PROPR_FLY_CONNECT_REGISTRATION: 'not-a-registration'}, {PROPR_FLY_CONNECT_REGISTRATION: undefined},
    {COOKIE_DOMAIN: '.fly.dev'}, {GH_AUTH_MODE: 'app'}, {GH_INSTALLATION_ID: '0'}, {PROPR_GH_RELAY_TOKEN: ''},
    {PROPR_CONNECT_URL: 'https://operator.test'}, {PROPR_GH_RELAY_URL: 'https://operator.test/v1'},
    {PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1/../v1'}, {FRONTEND_URL: 'https://other.fly.dev'},
    {GH_OAUTH_CALLBACK_URL: 'https://other.fly.dev/api/auth/github/callback'}, {API_PUBLIC_URL: origin + '/'},
  ]) {
    const changed = { ...env, ...change };
    assert.equal(flyLoginRegistration(changed), undefined);
    assert.notEqual(resolveBrowserAuthMode(changed), 'connect');
    assert.equal(acceptsConnectGrant(code, binding, changed), false);
  }
  assert.equal(resolveBrowserAuthMode({ ...env, PROPR_WEB_AUTH_MODE: 'device' }), 'device');
});
