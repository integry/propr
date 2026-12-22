import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { closeConnection, getDotWakeSettings, saveDotWakeSettings } from '@propr/core';
import express from 'express';
import { createAgentConfigRouteEntries } from '../agentConfigRouteRegistry.js';
import { configureDemoMode, DEMO_VIEWER_PERMISSIONS, resetConfiguredDemoMode } from '../demoMode.js';
import { registerRouteEntries } from '../routeRegistry.js';
import { createDotWakeEmailRoutes } from '../routes/configDotWakeEmail.js';

import { csrf, fixture } from './dotWorkerOAuth.fixture.js';
import { up as wake } from '../../core/src/db/migrations/20261221000000_add_dot_wake_email.js';
import { up as routes } from '../../core/src/db/migrations/20261222000000_add_dot_worker_wake_routes.js';

after(closeConnection);

test('Dot wake settings remain private and the write route only saves preferences', async t => {
  const credential = 'TEST-RELAY-CREDENTIAL';
  const unexpected = () => assert.fail('unrelated route called');
  const settings = { workers: [], enabled: false, recipient: 'dot@example.test', sender: 'relay@example.test', relayConfigured: true };
  const writes: unknown[] = [];
  let reads = 0;
  const routes = createDotWakeEmailRoutes({
    load: async () => { reads++; return settings; },
    save: async input => {
      if (typeof input === 'object' && input && 'invalid' in input) throw new TypeError(credential);
      if (typeof input === 'object' && input && 'failure' in input) throw new Error(credential);
      writes.push(input);
    },
  });
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    const role = req.get('x-test-role');
    req.authorization = role === 'demo'
      ? { role: 'member', permissions: DEMO_VIEWER_PERMISSIONS, source: 'demo' }
      : { role: 'member', permissions: role === 'agent-manager' ? ['instance.manage_agents'] : ['instance.manage_settings'], source: 'implicit' };
    next();
  });
  registerRouteEntries(app, createAgentConfigRouteEntries({
    getModelCatalog: () => assert.fail(), applyModelCatalog: () => assert.fail(),
    ...routes,
    getAgents: unexpected, postAgents: unexpected, patchAgentRuntime: unexpected,
    getSyntheticAgents: unexpected, postSyntheticAgents: unexpected,
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/config/agents/dot/wake-email`;
  const send = (role: string, method: 'PUT' | 'GET', body?: unknown) => fetch(url, {
    method,
    headers: { 'x-test-role': role, 'content-type': 'application/json' },
    ...(method === 'PUT' && { body: JSON.stringify(body) }),
  });
  configureDemoMode(true);
  try {
    for (const role of ['settings-manager', 'demo']) {
      for (const method of ['GET', 'PUT'] as const) {
        const denied = await send(role, method, {});
        assert.equal(denied.status, 403);
        assert.doesNotMatch(await denied.text(), /example\.test/);
      }
    }
  } finally {
    resetConfiguredDemoMode();
  }
  assert.equal(reads, 0);
  assert.deepEqual(writes, []);
  const loaded = await send('agent-manager', 'GET');
  assert.equal(loaded.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await loaded.json(), settings);
  const preferences = { enabled: true, recipient: settings.recipient };
  const saved = await send('agent-manager', 'PUT', preferences);
  assert.equal(saved.status, 204);
  assert.equal(await saved.text(), '');
  assert.deepEqual(writes, [preferences]);
  for (const [body, status] of [[{ invalid: true }, 400], [{ failure: true }, 500]] as const) {
    const failed = await send('agent-manager', 'PUT', body);
    assert.equal(failed.status, status);
    assert.doesNotMatch(await failed.text(), /TEST-RELAY-CREDENTIAL/);
  }
  assert.equal(reads, 1);
  assert.deepEqual(writes, [preferences]);
});

test('private roster follows real consent, refresh and Connected apps revocation without sending mail', async t => {
  const f = await fixture(t);
  await wake(f.database); await routes(f.database);
  const a = await f.connect(), b = await f.connect();
  const id = (await f.workerOAuth.verifyAccessToken(a.access_token)).extra.grantId;
  const otherId = (await f.workerOAuth.verifyAccessToken(b.access_token)).extra.grantId;
  assert.notEqual(id, otherId);
  const list = async () => (await getDotWakeSettings(f.database, {})).workers;
  const original = (await list()).find(w => w.connectionId === id)!;
  await saveDotWakeSettings(f.database, { ...original, label: 'Fixture Dot', recipient: 'fixture@dotmail.com' }, {});
  assert.equal((await f.refresh(a)).status, 200);
  assert.deepEqual((await list()).find(w => w.connectionId === id), { ...original, label: 'Fixture Dot', recipient: 'fixture@dotmail.com' });
  assert.equal((await f.posted('/mcp/apps/revoke', { csrf, grant: id })).status, 302);
  assert.deepEqual((await list()).map(w => w.connectionId), [otherId]);
  await assert.rejects(saveDotWakeSettings(f.database, original, {}), /no longer active/);
});
