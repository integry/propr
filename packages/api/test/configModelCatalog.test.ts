import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection, catalogDigest, CATALOG_BYTE_LIMIT, type InstalledModelCatalog } from '@propr/core';
import { bundledModelCatalog, serializeModelCatalog } from '@propr/shared';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createAgentConfigRouteEntries } from '../agentConfigRouteRegistry.js';
import { registerRouteEntries } from '../routeRegistry.js';
import { createModelCatalogRoutes } from '../routes/configModelCatalog.js';
after(closeConnection);
test('only agent managers can probe/apply; fixed endpoints, manifest-only check, CAS, and intact last good on bad downloads', async t => {
  const bundle = bundledModelCatalog(); const raw = serializeModelCatalog(bundle); const rev = catalogDigest(raw);
  let installed: InstalledModelCatalog = { agents: bundle.agents, revision: '0'.repeat(64), changedAt: null, source: 'bundled' };
  let mode = 'ok', writes = 0;
  const calls: string[] = [];
  const routes = createModelCatalogRoutes({
    load: async () => installed, transport: async (url, opts) => {
      const u = String(url); calls.push(u); assert.equal(opts?.redirect, 'error');
      if (u === 'https://catalog.propr.dev/models/v1/manifest.json') return Response.json({ schemaVersion: 1, previousRevisions: mode === 'behind' ? [] : ['0'.repeat(64)], revision: mode === 'stale' ? '1'.repeat(64) : rev, changedAt: '2026-12-20T12:00:00Z' });
      assert.equal(u, 'https://catalog.propr.dev/models/v1/catalog-' + rev + '.json');
      return new Response(mode === 'oversize' ? 'x'.repeat(CATALOG_BYTE_LIMIT + 1) : mode === 'corrupt' ? 'bad' : raw);
    }, persist: async (manifest, bytes) => { assert.equal(bytes, raw); writes++; return installed = { ...installed, revision: manifest.revision, changedAt: manifest.changedAt, source: 'downloaded' }; }
  });
  const app = express(); app.use(express.json(), (req, _res, next) => {
    req.authorization = { role: 'member', permissions: req.headers['x-manager'] ? ['instance.manage_agents'] : ['instance.manage_settings'], source: 'implicit' }; next();
  });
  const no = () => assert.fail();
  registerRouteEntries(app, createAgentConfigRouteEntries({ ...routes, getDotWakeEmail: no, putDotWakeEmail: no, getAgents: no, postAgents: no, patchAgentRuntime: no, getSyntheticAgents: no, postSyntheticAgents: no }));
  const server = app.listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/config/agents/model-catalog`;
  const send = (body?: unknown, admin = true) => fetch(url + (body ? '/apply' : ''), { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(admin ? { 'x-manager': '1' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await send(undefined, false)).status, 403); assert.equal((await send({ revision: rev }, false)).status, 403); assert.equal(calls.length, 0);
  assert.equal((await (await send()).json()).check, 'available'); await send(); assert.deepEqual(calls, ['https://catalog.propr.dev/models/v1/manifest.json']); assert.equal(writes, 0);
  assert.equal((await send({ revision: rev, url: 'https://example.test/' })).status, 400);
  mode = 'behind'; const callCount = calls.length;
  assert.equal((await send({ revision: rev })).status, 409);
  assert.equal((await (await send()).json()).check, 'unavailable');
  assert.equal(calls.length, callCount + 1); assert.equal(writes, 0); // No catalog body download.
  mode = 'stale'; assert.equal((await send({ revision: rev })).status, 409);
  for (const broken of ['oversize', 'corrupt']) { mode = broken; assert.equal((await send({ revision: rev })).status, 503); }
  assert.equal(writes, 0); mode = 'ok'; const result = await send({ revision: rev }); assert.equal(result.status, 200); assert.equal((await result.json()).check, 'current'); assert.equal(writes, 1);
});
