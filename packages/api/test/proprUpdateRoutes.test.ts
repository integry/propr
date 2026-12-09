import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import type { Request, Response } from 'express';
import { FLY_PREVIOUS_IMAGE_METADATA_KEY } from '@propr/shared';
import { createFlySelfUpdate, FlyUpdateError, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { createProprUpdateRoutes } from '../routes/proprUpdateRoutes.js';
import { harness, pinnedImage, runningImage, tempStore } from './proprUpdateTestHelpers.js';

// Importing the update services opens @propr/core's database connection; close it so the process exits.
after(async () => { await db.destroy(); });

describe('boot reconciliation', () => {
  const base = { fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T00:00:00.000Z' };

  test('the new process marks the update completed', () => {
    const store = tempStore({ SESSION_SECRET: 's' });
    store.writeRecord({ ...base, phase: 'restarting' });
    assert.equal(reconcileFlyUpdateAtBoot(store, { currentVersion: '0.10.0' })?.phase, 'completed');
  });

  test('an older image after a completed update is reported with the fly.toml pin explanation', () => {
    const store = tempStore({ SESSION_SECRET: 's' });
    store.writeRecord({ ...base, phase: 'completed' });
    const logs: string[] = [];
    const record = reconcileFlyUpdateAtBoot(store, { currentVersion: '0.9.4', log: message => logs.push(message) });
    assert.equal(record?.phase, 'replaced');
    assert.match(logs[0], /fly\.toml that pins an older image/);
    assert.match(logs[0], /redeploy from an up-to-date integry\/propr `main`/);
  });
});

describe('routes', () => {
  function response() {
    const res = { statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string> };
    return Object.assign(res, {
      status(code: number) { res.statusCode = code; return this; },
      type(value: string) { res.headers['content-type'] = value; return this; },
      set(name: string, value: string) { res.headers[name.toLowerCase()] = value; return this; },
      json(body: unknown) { res.body = body; return this; },
    }) as unknown as Response & { statusCode: number; body: Record<string, unknown> };
  }

  test('return the error code and status of a refused update', async () => {
    const h = harness();
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const res = response();
    await routes.prepareFlyUpdate({ body: { version: '0.9.0' } } as Request, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_TARGET');

    const bad = response();
    await routes.prepareFlyUpdate({ body: { version: 1 } } as unknown as Request, bad);
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.code, 'INVALID_INPUT');

    // The switch needs a prepared update: there is no way to start one without first receiving its guard.
    const unprepared = response();
    await routes.startFlyUpdate({ body: { version: '0.10.0' } } as Request, unprepared);
    assert.equal(unprepared.statusCode, 400);
    assert.equal(unprepared.body.code, 'INVALID_INPUT');
    const unknown = response();
    await routes.startFlyUpdate({ body: { operationId: 'not-prepared' } } as Request, unknown);
    assert.equal(unknown.statusCode, 409);
    assert.equal(unknown.body.code, 'UPDATE_NOT_PREPARED');
    assert.equal(h.updates.length, 0);
  });

  test('prepare answers with the guard and its key before anything restarts; start then switches', async () => {
    const h = harness();
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const prepared = response();
    await routes.prepareFlyUpdate({ body: {} } as Request, prepared);
    assert.equal(prepared.statusCode, 200);
    assert.deepEqual(prepared.body.guard, { machineId: 'guard-1', url: 'https://my-propr.fly.dev', key: 'one-time-key', expiresAt: (prepared.body.guard as { expiresAt: string }).expiresAt });
    assert.deepEqual(prepared.body.plan, { fromImage: runningImage('0.9.4'), toImage: pinnedImage('0.10.0'), fromVersion: '0.9.4', toVersion: '0.10.0' });
    assert.deepEqual(h.events, ['guard'], 'nothing held or switched yet');

    const started = response();
    await routes.startFlyUpdate({ body: { operationId: prepared.body.operationId } } as Request, started);
    assert.equal(started.statusCode, 202);
    assert.match(String(started.body.pinNote), /integry\/propr `main`/);
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
  });

  test('cancel drops a prepared update and its guard', async () => {
    const h = harness();
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const prepared = response();
    await routes.prepareFlyUpdate({ body: {} } as Request, prepared);
    const missing = response();
    await routes.cancelFlyUpdate({ query: {} } as unknown as Request, missing);
    assert.equal(missing.statusCode, 400);
    const cancelled = response();
    await routes.cancelFlyUpdate({ query: { operationId: prepared.body.operationId } } as unknown as Request, cancelled);
    assert.deepEqual(cancelled.body, { prepared: false });
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
    const started = response();
    await routes.startFlyUpdate({ body: { operationId: prepared.body.operationId } } as Request, started);
    assert.equal(started.body.code, 'UPDATE_NOT_PREPARED');
  });

  test('send exception text and details as plain text in JSON (the UI renders it as text, so it is not escaped twice)', async () => {
    const h = harness();
    const fly = { ...createFlySelfUpdate(h.deps), start: async () => {
      throw new FlyUpdateError('FLY_API_FAILED', 502, 'Update failed: run --image registry.fly.io/a@<digest> & retry', { blockers: [{ detail: '<b>job</b>' }], extra: 'dropped' });
    } };
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly, gate: h.deps.gate });
    const res = response();
    await routes.startFlyUpdate({ body: { operationId: 'op-1' } } as Request, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, 'FLY_API_FAILED');
    assert.equal(res.body.error, 'Update failed: run --image registry.fly.io/a@<digest> & retry');
    assert.deepEqual(res.body.blockers, [{ detail: '<b>job</b>' }]);
    assert.equal('extra' in res.body, false, 'only the documented details are passed through');
    assert.equal(res.headers['content-type'], 'application/json');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });

  test('rollback validates its body and passes the confirmation through', async () => {
    const h = harness({
      idleStatus: null,
      machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } } },
    });
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const bad = response();
    await routes.rollbackFlyUpdate({ body: { confirmRunningWork: 'yes' } } as unknown as Request, bad);
    assert.equal(bad.statusCode, 400);
    const badRestore = response();
    await routes.rollbackFlyUpdate({ body: { restoreDatabase: 'yes' } } as unknown as Request, badRestore);
    assert.equal(badRestore.statusCode, 400);
    const refused = response();
    await routes.rollbackFlyUpdate({ body: {} } as Request, refused);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.body.code, 'RUNNING_WORK');
    assert.equal(refused.body.action, 'rollback');
    const ok = response();
    await routes.rollbackFlyUpdate({ body: { confirmRunningWork: true } } as Request, ok);
    assert.equal(ok.statusCode, 202);
  });

  test('rollback prepare answers with the watching guard before any switch; the start names it (F27)', async () => {
    const h = harness({
      machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } } },
    });
    h.deps.currentVersion = '0.10.0';
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const bad = response();
    await routes.prepareFlyRollback({ body: { confirmRunningWork: true } } as Request, bad);
    assert.equal(bad.statusCode, 400);
    const badId = response();
    await routes.rollbackFlyUpdate({ body: { operationId: 7 } } as unknown as Request, badId);
    assert.equal(badId.statusCode, 400);

    const prepared = response();
    await routes.prepareFlyRollback({ body: {} } as Request, prepared);
    assert.equal(prepared.statusCode, 200);
    const body = prepared.body as { operationId: string; guard: { machineId: string }; plan: { toImage: string } };
    assert.equal(body.guard.machineId, 'guard-1');
    assert.equal(body.plan.toImage, 'docker.io/propr/app:0.9.4');
    assert.deepEqual(h.events, ['guard'], 'nothing restarted yet');

    const started = response();
    await routes.rollbackFlyUpdate({ body: { operationId: body.operationId } } as Request, started);
    assert.equal(started.statusCode, 202);
    assert.deepEqual(started.body.guard, prepared.body.guard);
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
  });

  test('status never includes a token', async () => {
    const h = harness();
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const res = response();
    await routes.getStatus({} as Request, res);
    assert.doesNotMatch(JSON.stringify(res.body), /good-token/);
    assert.deepEqual((res.body.fly as { token: unknown }).token, { configured: true, sources: ['fly_secret'] });
  });
});
