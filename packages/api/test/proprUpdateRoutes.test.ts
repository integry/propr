import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Request, Response } from 'express';
import { FLY_PREVIOUS_IMAGE_METADATA_KEY } from '@propr/shared';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { createProprUpdateRoutes } from '../routes/proprUpdateRoutes.js';
import { harness, tempStore } from './proprUpdateTestHelpers.js';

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
    const res = { statusCode: 200, body: undefined as unknown };
    return Object.assign(res, {
      status(code: number) { res.statusCode = code; return this; },
      json(body: unknown) { res.body = body; return this; },
    }) as unknown as Response & { statusCode: number; body: Record<string, unknown> };
  }

  test('return the error code and status of a refused update', async () => {
    const h = harness();
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate: h.deps.gate });
    const res = response();
    await routes.startFlyUpdate({ body: { version: '0.9.0' } } as Request, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_TARGET');

    const bad = response();
    await routes.startFlyUpdate({ body: { version: 1 } } as unknown as Request, bad);
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.code, 'INVALID_INPUT');

    const ok = response();
    await routes.startFlyUpdate({ body: {} } as Request, ok);
    assert.equal(ok.statusCode, 202);
    assert.match(String(ok.body.pinNote), /integry\/propr `main`/);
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
    const refused = response();
    await routes.rollbackFlyUpdate({ body: {} } as Request, refused);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.body.code, 'RUNNING_WORK');
    assert.equal(refused.body.action, 'rollback');
    const ok = response();
    await routes.rollbackFlyUpdate({ body: { confirmRunningWork: true } } as Request, ok);
    assert.equal(ok.statusCode, 202);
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
