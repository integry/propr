import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRelayAuth, RelayInstallationSuspendedError } from '../packages/core/src/auth/relayAuth.js';

interface RelayHandlerInfo {
  count: number;
  lastAuth?: string;
  lastPath?: string;
  lastBody?: string;
}

async function startRelay(
  respond: (info: RelayHandlerInfo, res: http.ServerResponse) => void,
): Promise<{ url: string; info: RelayHandlerInfo; close: () => Promise<void> }> {
  const info: RelayHandlerInfo = { count: 0 };
  const server = http.createServer((req, res) => {
    info.count += 1;
    info.lastAuth = req.headers.authorization;
    info.lastPath = req.url;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      info.lastBody = Buffer.concat(chunks).toString();
      respond(info, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    info,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function jsonToken(token: string, ttlMs: number): (info: RelayHandlerInfo, res: http.ServerResponse) => void {
  return (_info, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ token, expires_at: new Date(Date.now() + ttlMs).toISOString() }));
  };
}

test('relay auth fetches an installation token and sends the relay credential', async () => {
  const relay = await startRelay(jsonToken('ghs_relaytoken1', 3_600_000));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'rly_secret', installationId: '42' });
    const result = await auth();
    assert.strictEqual(result.token, 'ghs_relaytoken1');
    assert.strictEqual(result.type, 'token');
    assert.strictEqual(result.tokenType, 'installation');
    assert.strictEqual(relay.info.lastAuth, 'Bearer rly_secret');
    assert.strictEqual(relay.info.lastPath, '/installation-token');
    assert.deepStrictEqual(JSON.parse(relay.info.lastBody ?? '{}'), { installation_id: '42' });
  } finally {
    await relay.close();
  }
});

test('relay auth caches the token until shortly before expiry', async () => {
  const relay = await startRelay(jsonToken('ghs_cached', 3_600_000));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'rly_secret' });
    await auth();
    await auth();
    await auth();
    assert.strictEqual(relay.info.count, 1, 'should fetch once and reuse the cached token');
  } finally {
    await relay.close();
  }
});

test('relay auth re-fetches when the token is within the refresh margin', async () => {
  // 30s TTL is inside the 60s refresh margin, so every call must re-fetch.
  const relay = await startRelay(jsonToken('ghs_short', 30_000));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'rly_secret' });
    await auth();
    await auth();
    assert.strictEqual(relay.info.count, 2, 'near-expiry token should be refreshed');
  } finally {
    await relay.close();
  }
});

test('relay auth throws a clear error when the relay rejects the credential', async () => {
  const relay = await startRelay((_info, res) => {
    res.statusCode = 401;
    res.end('unauthorized');
  });
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'bad' });
    await assert.rejects(() => auth(), /rejected the relay credential/i);
  } finally {
    await relay.close();
  }
});

function relayError(status: number, error: Record<string, unknown>): (info: RelayHandlerInfo, res: http.ServerResponse) => void {
  return (_info, res) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error }));
  };
}

test('relay auth explains a suspension ProPR is lifting and retries on the next call', async () => {
  let suspended = true;
  const relay = await startRelay((info, res) => suspended
    ? relayError(503, { code: 'installation_suspended_by_propr', message: 'retry shortly', details: { retry_after_seconds: 60 } })(info, res)
    : jsonToken('ghs_resumed', 3_600_000)(info, res));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'tok' });
    await assert.rejects(() => auth(), (error: unknown) => {
      assert.ok(error instanceof RelayInstallationSuspendedError);
      assert.equal(error.code, 'installation_suspended_by_propr');
      assert.equal(error.status, 503);
      assert.equal(error.retryAfterMs, 60_000);
      assert.match(error.message, /paused this GitHub App installation/);
      assert.doesNotMatch(error.message, /PROPR_GH_RELAY_TOKEN/);
      return true;
    });
    // The failed mint is not cached: once ProPR has lifted the pause, the
    // next call gets a token.
    suspended = false;
    assert.equal((await auth()).token, 'ghs_resumed');
    assert.equal(relay.info.count, 2);
  } finally {
    await relay.close();
  }
});

test('relay auth reports a suspension ProPR will not lift without blaming the relay token', async () => {
  const relay = await startRelay(relayError(403, {
    code: 'installation_suspended', message: 'suspended', details: { circuit_status: 'external_suspension' },
  }));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'tok' });
    await assert.rejects(() => auth(), (error: unknown) => {
      assert.ok(error instanceof RelayInstallationSuspendedError);
      assert.equal(error.code, 'installation_suspended');
      assert.equal(error.retryAfterMs, null);
      assert.match(error.message, /suspended on GitHub/);
      assert.doesNotMatch(error.message, /PROPR_GH_RELAY_TOKEN/);
      return true;
    });
  } finally {
    await relay.close();
  }
});

test('relay auth reports a GitHub mint refusal as GitHub\'s, not a bad relay token', async () => {
  const relay = await startRelay(relayError(403, {
    code: 'installation_token_request_rejected', message: 'GitHub rejected the installation token request (HTTP 403)',
  }));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'tok' });
    await assert.rejects(() => auth(), (error: unknown) => {
      assert.match((error as Error).message, /GitHub rejected the installation token request through the relay \(HTTP 403\)/);
      assert.doesNotMatch((error as Error).message, /PROPR_GH_RELAY_TOKEN/);
      assert.equal((error as { status?: number }).status, 403);
      return true;
    });
  } finally {
    await relay.close();
  }
});

test('relay auth still blames the relay token for an invalid relay token error', async () => {
  const relay = await startRelay(relayError(401, { code: 'invalid_relay_token', message: 'Invalid or revoked relay token' }));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'bad' });
    await assert.rejects(() => auth(), /rejected the relay credential \(HTTP 401\)\. Check PROPR_GH_RELAY_TOKEN/);
  } finally {
    await relay.close();
  }
});

test('relay auth hook sets the installation-token Authorization header', async () => {
  const relay = await startRelay(jsonToken('ghs_hooktoken', 3_600_000));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'rly_secret' });
    let capturedHeaders: Record<string, string> | undefined;
    // Minimal fake of octokit's request interface: .endpoint.merge + callable.
    const fakeRequest = Object.assign(
      (endpoint: { headers: Record<string, string> }) => {
        capturedHeaders = endpoint.headers;
        return Promise.resolve({ status: 200, url: '', headers: {}, data: {} });
      },
      { endpoint: { merge: (route: string) => ({ method: 'GET', url: route, headers: {} as Record<string, string> }) } },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await auth.hook(fakeRequest as any, 'GET /rate_limit');
    assert.strictEqual(capturedHeaders?.authorization, 'token ghs_hooktoken');
  } finally {
    await relay.close();
  }
});

test('relay auth surfaces a network error when the relay is unreachable', async () => {
  // Port 1 is not listening; fetch should fail to connect.
  const auth = createRelayAuth({ relayUrl: 'http://127.0.0.1:1', relayToken: 'rly_secret' });
  await assert.rejects(() => auth(), /relay unreachable/i);
});

test('relay auth rejects unsupported auth types instead of silently returning an installation token', async () => {
  const relay = await startRelay(jsonToken('ghs_typetoken', 3_600_000));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'rly_secret' });
    await assert.rejects(() => auth({ type: 'app' }), /only supports auth\({ type: "installation" }\)/);
    const result = await auth({ type: 'installation' });
    assert.strictEqual(result.token, 'ghs_typetoken');
  } finally {
    await relay.close();
  }
});

test('relay scopes are sent to the mint endpoint and cached separately from worker tokens', async () => {
  const relay = await startRelay((info, res) => {
    const body = JSON.parse(info.lastBody || '{}');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ token: body.permissions ? 'read-token' : 'write-token',
      permissions: body.permissions, repositories: body.repository_ids?.map((id: number) => ({ id })),
      expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
  });
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'relay-secret' });
    assert.equal((await auth()).token, 'write-token');
    const scope = { permissions: { contents: 'read' }, repositoryIds: [4, 9] };
    assert.equal((await auth(scope)).token, 'read-token');
    assert.deepEqual(JSON.parse(relay.info.lastBody!), { permissions: scope.permissions, repository_ids: [4, 9] });
    assert.equal((await auth()).token, 'write-token');
    assert.equal((await auth(scope)).token, 'read-token');
    assert.equal(relay.info.count, 2);
  } finally { await relay.close(); }
});

test('an old relay that ignores scoped mint fields cannot leak its full token to an agent', async () => {
  const relay = await startRelay(jsonToken('full-installation-token', 3_600_000));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'relay-secret' });
    await assert.rejects(auth({ permissions: { contents: 'read' } }), /did not honor scoped permissions/);
    await assert.rejects(auth({ repositoryIds: [1] }), /did not honor the context repository restriction/);
    assert.equal((await auth()).token, 'full-installation-token');
  } finally { await relay.close(); }
});

test('forced container mints bypass cached and concurrent tokens without changing worker cache', async () => {
  const relay = await startRelay((info, res) => {
    const body = JSON.parse(info.lastBody!);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ token: `fresh-${info.count}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: body.permissions, repositories: body.repository_ids?.map((id: number) => ({ id })) }));
  });
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'relay-secret' });
    const scope = { permissions: { contents: 'read' }, repositoryIds: [4] };
    const worker = await auth();
    const cached = await auth(scope);
    const fresh = await Promise.all([auth({ ...scope, refresh: true }), auth({ ...scope, refresh: true })]);
    assert.equal(new Set([cached.token, ...fresh.map(value => value.token)]).size, 3);
    assert.equal((await auth()).token, worker.token);
    assert.equal((await auth(scope)).token, cached.token);
    assert.equal(relay.info.count, 4);
  } finally { await relay.close(); }
});

test('relay suspension retry accepts only finite bounded numeric seconds; all malformed hints use the default', async () => {
  const observations: Array<{ value: unknown; expected: number }> = [
    { value: 1, expected: 1_000 }, { value: 120.5, expected: 120_500 }, { value: 3600, expected: 3_600_000 },
    ...[undefined, null, { toString: null }, [30], true, '30', '', 0, -1, 0.1, 3601, 1e308].map(value => ({ value, expected: 60_000 })),
  ];
  let value: unknown;
  const relay = await startRelay((info, res) => relayError(503, {
    code: 'installation_suspended_by_propr', details: { retry_after_seconds: value },
  })(info, res));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'tok' });
    for (const observation of observations) {
      value = observation.value;
      await assert.rejects(() => auth(), (error: unknown) => {
        assert.ok(error instanceof RelayInstallationSuspendedError);
        assert.equal(error.status, 503);
        assert.equal(error.code, 'installation_suspended_by_propr');
        assert.equal(error.retryAfterMs, observation.expected);
        assert.match(error.message, new RegExp(`Retry in about ${Math.ceil(observation.expected / 1000)}s`));
        assert.doesNotMatch(error.message, /Infinity|NaN|PROPR_GH_RELAY_TOKEN/);
        return true;
      });
    }
    assert.equal(relay.info.count, observations.length, 'no failed mint was cached');
  } finally { await relay.close(); }
});

test('structured mint refusal uses only string messages, never coercing other JSON values', async () => {
  let message: unknown;
  const relay = await startRelay((info, res) => relayError(403, {
    code: 'installation_token_request_rejected', message,
  })(info, res));
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'tok' });
    for (const value of ['Permissions denied', undefined, null, { toString: null }, ['malformed'], 42, true]) {
      message = value;
      await assert.rejects(() => auth(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { status: number }).status, 403);
        assert.equal((error as Error & { code: string }).code, 'installation_token_request_rejected');
        assert.equal(error.message, `GitHub rejected the installation token request through the relay (HTTP 403): ${typeof value === 'string' ? value : 'no details'}`);
        return true;
      });
    }
  } finally { await relay.close(); }
});

test('legacy or unknown relay errors still report authentication failures and other HTTP statuses', async () => {
  let status = 403, body = 'forbidden';
  const relay = await startRelay((_info, res) => { res.statusCode = status; res.end(body); });
  try {
    const auth = createRelayAuth({ relayUrl: relay.url, relayToken: 'tok' });
    await assert.rejects(() => auth(), /rejected the relay credential \(HTTP 403\).*PROPR_GH_RELAY_TOKEN/);
    status = 503;
    for (const response of ['unavailable', 'null', '{"error":{"code":42}}', '{"error":{"code":"new_code"}}']) {
      body = response;
      await assert.rejects(() => auth(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { status: number }).status, 503);
        assert.match(error.message, /GitHub token relay returned HTTP 503/);
        return true;
      });
    }
  } finally { await relay.close(); }
});
