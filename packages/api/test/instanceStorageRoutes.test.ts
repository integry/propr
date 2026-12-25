import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { InstanceStorageService } from '../../core/src/storage/service.js';
import { StorageLifecycle } from '../../core/src/storage/lifecycle.js';
import { STORAGE_CONFIRMATION_INVALID_CODE, STORAGE_INSTANCE_CHANGED_CODE } from '@propr/shared';

test('instance storage enforces administrator, CSRF, instance and confirmation actor boundaries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-api-'));
  process.env.DB_FILENAME = path.join(root, 'fixture.sqlite');
  process.env.PROPR_DEMO_MODE = 'false';
  const { createInstanceStorageRoutes } = await import('../routes/instanceStorageRoutes.js');
  const { createStorageRouteEntries } = await import('../instanceStorageRouteRegistry.js');
  const { registerRouteEntries } = await import('../routeRegistry.js');
  const { closeConnection } = await import('@propr/core');
  t.after(async () => { await closeConnection(); await fs.rm(root, { recursive: true, force: true }); });
  const fixture = path.join(root, 'ordinary-storage-fixture');
  await fs.writeFile(fixture, 'ordinary synthetic storage file');
  const service = new InstanceStorageService({ lifecycle: new StorageLifecycle(path.join(root, 'control')), clonesRoot: path.join(root, 'clones'), roots: [{ category: 'database_config', path: fixture }], hasPendingTasks: async () => false });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    const admin = req.get('x-role') !== 'member';
    req.authorization = { role: admin ? 'admin' : 'member', permissions: admin ? ['instance.manage_settings'] : [], source: 'local' };
    const actor = req.get('x-actor');
    if (actor) req.user = { id: actor, username: actor } as typeof req.user;
    next();
  });
  registerRouteEntries(app, createStorageRouteEntries(createInstanceStorageRoutes(service, async user => ({ role: user.id === 'member' ? 'member' : 'admin', permissions: user.id === 'member' ? [] : ['instance.manage_settings'], source: 'local' }))));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/instance/storage/v1`;
  assert.equal((await fetch(`${base}/usage`)).status, 401);
  assert.equal((await fetch(`${base}/usage`, { headers: { 'x-actor': 'member', 'x-role': 'member' } })).status, 403);
  const usage = await fetch(`${base}/usage`, { headers: { 'x-actor': 'admin' } }).then(r => r.json());
  assert.equal(usage.version, 1);
  if (process.platform === 'linux') {
    const expected = (await fs.lstat(fixture)).blocks * 512;
    let completed = usage;
    for (let attempt = 0; completed.scanning && attempt < 100; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      completed = await fetch(`${base}/usage`, { headers: { 'x-actor': 'admin' } }).then(r => r.json());
    }
    assert.equal(completed.scanning, false);
    assert.equal(completed.ownedBytes, expected);
    assert.equal(completed.filesystems.length, 1);
    assert.equal(await fs.readFile(fixture, 'utf8'), 'ordinary synthetic storage file');
  } else assert.equal(usage.ownedBytes, null);
  const headers = { 'x-actor': 'admin', 'content-type': 'application/json', 'x-propr-storage': '1' };
  const body = { instanceId: usage.instanceId, categories: ['repository_caches'] };
  assert.equal((await fetch(`${base}/cleanup/preview`, { method: 'POST', headers: { 'x-actor': 'admin', 'content-type': 'application/json' }, body: JSON.stringify(body) })).status, 403);
  assert.equal((await fetch(`${base}/cleanup/preview`, { method: 'POST', headers, body: JSON.stringify({ ...body, path: '/etc' }) })).status, 400);
  const changed = await fetch(`${base}/cleanup/preview`, { method: 'POST', headers, body: JSON.stringify({ ...body, instanceId: 'another-instance' }) });
  assert.equal(changed.status, 409);
  // Clients classify the authority change by structured code, never by message text.
  assert.equal((await changed.json()).code, STORAGE_INSTANCE_CHANGED_CODE);
  const preview = await fetch(`${base}/cleanup/preview`, { method: 'POST', headers, body: JSON.stringify(body) }).then(r => r.json());
  const execute = { instanceId: usage.instanceId, confirmation: preview.confirmation };
  assert.equal((await fetch(`${base}/cleanup/execute`, { method: 'POST', headers: { ...headers, 'x-actor': 'other-admin' }, body: JSON.stringify(execute) })).status, 403);
  const result = await fetch(`${base}/cleanup/execute`, { method: 'POST', headers, body: JSON.stringify(execute) });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).state, 'completed');
  const reused = await fetch(`${base}/cleanup/execute`, { method: 'POST', headers, body: JSON.stringify(execute) });
  assert.equal(reused.status, 409); assert.equal((await reused.json()).code, STORAGE_CONFIRMATION_INVALID_CODE);
  assert.equal((await fetch(`${base}/cleanup/operations/${preview.confirmation}?instanceId=${usage.instanceId}`, { headers: { 'x-actor': 'other-admin' } })).status, 404);
});
