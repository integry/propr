import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { Request, Response } from 'express';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FlyUpdateApiError,
  IDLE_STATUS_REDIS_KEY,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
  type ProprRelease,
} from '@propr/shared';
import { createReleaseChecker } from '../services/proprUpdate/releaseChecker.js';
import { createUpdateStore, type UpdateStore } from '../services/proprUpdate/updateStore.js';
import {
  createFlySelfUpdate,
  FlyUpdateError,
  reconcileFlyUpdateAtBoot,
  type FlySelfUpdateDeps,
} from '../services/proprUpdate/flySelfUpdate.js';
import { createProprUpdateRoutes } from '../routes/proprUpdateRoutes.js';

const tempDirs: string[] = [];
after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

function tempStore(env: NodeJS.ProcessEnv): UpdateStore {
  const dir = mkdtempSync(join(tmpdir(), 'propr-update-'));
  tempDirs.push(dir);
  return createUpdateStore(env, join(dir, 'propr-update'));
}

const release = (version: string): ProprRelease => ({ version, releaseNotesUrl: `https://github.com/integry/propr/releases/tag/v${version}`, publishedAt: null });

describe('release check', () => {
  test('caches the latest release and compares it with the running version', async () => {
    let calls = 0;
    let clock = 1_000;
    const checker = createReleaseChecker({
      env: {}, currentVersion: '0.9.4', now: () => clock, ttlMs: 10_000,
      fetchLatest: async () => { calls += 1; return release('0.10.0'); },
    });
    const first = await checker.refresh();
    assert.equal(first.updateAvailable, true);
    assert.equal(first.latest?.version, '0.10.0');
    // Fresh: answered from the cache without a request.
    assert.equal(checker.status().latest?.version, '0.10.0');
    assert.equal(calls, 1);
    clock += 10_000;
    checker.status();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2, 'a stale cache starts a background refresh');
  });

  test('reports no update when the running version is the latest', async () => {
    const checker = createReleaseChecker({ env: {}, currentVersion: '0.10.0', fetchLatest: async () => release('0.10.0') });
    assert.equal((await checker.refresh()).updateAvailable, false);
  });

  test('is off with PROPR_UPDATE_CHECK=off and on air-gapped deployments, without any request', async () => {
    let calls = 0;
    const fetchLatest = async () => { calls += 1; return release('0.10.0'); };
    for (const env of [{ PROPR_UPDATE_CHECK: 'off' }, { PROPR_AIR_GAPPED: '1' }]) {
      const checker = createReleaseChecker({ env, currentVersion: '0.9.4', fetchLatest });
      const status = await checker.refresh();
      assert.equal(status.enabled, false);
      assert.ok(status.disabledReason);
      assert.equal(checker.status().updateAvailable, false);
    }
    assert.equal(calls, 0);
  });

  test('offline: records the error, keeps the last known release and never throws', async () => {
    let online = true;
    const checker = createReleaseChecker({
      env: {}, currentVersion: '0.9.4', ttlMs: 0, errorTtlMs: 0,
      fetchLatest: async () => { if (!online) throw new Error('getaddrinfo ENOTFOUND api.github.com'); return release('0.10.0'); },
    });
    await checker.refresh();
    online = false;
    const status = await checker.refresh();
    assert.match(status.error ?? '', /ENOTFOUND/);
    assert.equal(status.latest?.version, '0.10.0');
  });

  test('status() never waits on the network', () => {
    const checker = createReleaseChecker({ env: {}, currentVersion: '0.9.4', fetchLatest: () => new Promise(() => {}) });
    const status = checker.status();
    assert.equal(status.checkedAt, null);
    assert.equal(status.latest, null);
  });
});

describe('update store', () => {
  test('stores the token encrypted with mode 0600', () => {
    const env = { SESSION_SECRET: 'session-secret' };
    const store = tempStore(env);
    store.writeToken(' FlyV1 abc123 ');
    assert.equal(store.readToken(), 'FlyV1 abc123');
    const dir = join(tempDirs[tempDirs.length - 1], 'propr-update');
    const raw = readFileSync(join(dir, 'fly-update-token'), 'utf8');
    assert.doesNotMatch(raw, /abc123/);
    assert.equal(statSync(join(dir, 'fly-update-token')).mode & 0o777, 0o600);
    // A rotated secret makes the token unreadable rather than crashing.
    assert.equal(createUpdateStore({ SESSION_SECRET: 'other' }, dir).readToken(), null);
  });
});

const FLY_ENV = {
  FLY_APP_NAME: 'my-propr',
  FLY_MACHINE_ID: 'm-123',
  FLY_IMAGE_REF: 'docker.io/propr/app:0.9.4',
  SESSION_SECRET: 'session-secret',
};

interface Harness {
  deps: FlySelfUpdateDeps;
  store: UpdateStore;
  updates: FlyMachineImageUpdate['body'][];
  tokensTried: string[];
  machine: FlyMachineSnapshot;
}

function harness(options: {
  env?: NodeJS.ProcessEnv;
  idleStatus?: unknown;
  latest?: string | null;
  acceptedTokens?: string[];
  imageExists?: boolean | Error;
  machine?: FlyMachineSnapshot;
} = {}): Harness {
  const env = { ...FLY_ENV, PROPR_FLY_UPDATE_TOKEN: 'good-token', ...options.env };
  const store = tempStore(env);
  const updates: FlyMachineImageUpdate['body'][] = [];
  const tokensTried: string[] = [];
  const accepted = new Set(options.acceptedTokens ?? ['good-token']);
  const machine = options.machine ?? {
    id: 'm-123', region: 'iad',
    config: { image: 'docker.io/propr/app:0.9.4', metadata: { fly_process_group: 'app' } },
  };
  const idleStatus = options.idleStatus === undefined
    ? { enabled: false, afterMs: 900000, source: 'default', idle: true, idleSince: null, shutdownAt: null, blockers: [], nextDueAt: null, checkedAt: new Date().toISOString(), lastShutdown: null, lastWake: null }
    : options.idleStatus;
  const latest = options.latest === undefined ? '0.10.0' : options.latest;
  const deps: FlySelfUpdateDeps = {
    env,
    currentVersion: '0.9.4',
    store,
    releases: createReleaseChecker({ env: {}, currentVersion: '0.9.4', fetchLatest: async () => (latest ? release(latest) : null) }),
    redis: { get: async key => (key === IDLE_STATUS_REDIS_KEY && idleStatus ? JSON.stringify(idleStatus) : null) },
    createClient: (_context, token): FlyMachineUpdateClient => {
      const deny = () => { throw new FlyUpdateApiError(403, `the Fly token does not cover app ${FLY_ENV.FLY_APP_NAME} (HTTP 403)`); };
      return {
        getMachine: async () => { tokensTried.push(token); if (!accepted.has(token)) deny(); return structuredClone(machine); },
        updateMachine: async body => { if (!accepted.has(token)) deny(); updates.push(body); return { id: machine.id, config: body.config }; },
      };
    },
    imageExists: async () => {
      if (options.imageExists instanceof Error) throw options.imageExists;
      return options.imageExists ?? true;
    },
  };
  return { deps, store, updates, tokensTried, machine };
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<FlyUpdateError> {
  let caught: unknown;
  await promise.catch(error => { caught = error; });
  assert.ok(caught instanceof FlyUpdateError, `expected FlyUpdateError ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}

describe('Fly self-update', () => {
  test('builds the machine update to the latest release and records the old image', async () => {
    const h = harness();
    const record = await createFlySelfUpdate(h.deps).start({});
    assert.equal(h.updates.length, 1);
    assert.deepEqual(h.updates[0], {
      skip_launch: false,
      region: 'iad',
      config: {
        image: 'docker.io/propr/app:0.10.0',
        metadata: { fly_process_group: 'app', [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' },
      },
    });
    assert.equal(record.phase, 'restarting');
    assert.equal(record.fromVersion, '0.9.4');
    assert.equal(record.toVersion, '0.10.0');
    assert.deepEqual(h.store.readRecord(), record);
  });

  test('refuses a downgrade, the running version and a non-stable release', async () => {
    const update = createFlySelfUpdate(harness().deps);
    for (const version of ['0.9.3', '0.9.4', '0.10.0-rc.1']) {
      const error = await rejectsWith(update.start({ version }), 'INVALID_TARGET');
      assert.equal(error.httpStatus, 400);
    }
  });

  test('refuses while tasks are running unless the admin confirms', async () => {
    const h = harness({
      idleStatus: {
        enabled: false, afterMs: 900000, source: 'default', idle: false, idleSince: null, shutdownAt: null,
        blockers: [{ signal: 'agent_runs', detail: '1 agent run in progress' }, { signal: 'ui_sessions', detail: '1 browser session' }],
        nextDueAt: null, checkedAt: new Date().toISOString(), lastShutdown: null, lastWake: null,
      },
    });
    const update = createFlySelfUpdate(h.deps);
    const error = await rejectsWith(update.start({}), 'RUNNING_WORK');
    assert.equal(error.httpStatus, 409);
    assert.deepEqual(error.details.blockers, [{ signal: 'agent_runs', detail: '1 agent run in progress' }]);
    assert.equal(h.updates.length, 0);
    await update.start({ confirmRunningWork: true });
    assert.equal(h.updates.length, 1);
  });

  test('an unknown running state also needs confirming', async () => {
    const h = harness({ idleStatus: null });
    await rejectsWith(createFlySelfUpdate(h.deps).start({}), 'RUNNING_WORK');
  });

  test('asks for a token when none is configured', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' } });
    const error = await rejectsWith(createFlySelfUpdate(h.deps).start({}), 'TOKEN_REQUIRED');
    assert.equal(error.httpStatus, 428);
    assert.match(error.message, /fly tokens create deploy -a my-propr/);
  });

  test('refuses a token that does not cover the app, and falls through to one that does', async () => {
    const denied = harness({ acceptedTokens: [] });
    await rejectsWith(createFlySelfUpdate(denied.deps).start({}), 'TOKEN_INSUFFICIENT');
    assert.equal(denied.updates.length, 0);

    const fallback = harness({ env: { PROPR_FLY_MACHINE_STOP_TOKEN: 'stop-token' }, acceptedTokens: ['stop-token'] });
    await createFlySelfUpdate(fallback.deps).start({});
    assert.deepEqual(fallback.tokensTried, ['good-token', 'stop-token']);
    assert.equal(fallback.updates.length, 1);
  });

  test('never uses the agent-runtime token', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '', FLY_API_TOKEN: 'org-token', PROPR_FLY_AGENT_TOKEN: 'org-token' }, acceptedTokens: ['org-token'] });
    await rejectsWith(createFlySelfUpdate(h.deps).start({}), 'TOKEN_REQUIRED');
    assert.deepEqual(h.tokensTried, []);
  });

  test('a pasted token is verified, then stored on the volume and used', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' }, acceptedTokens: ['pasted'] });
    const update = createFlySelfUpdate(h.deps);
    await rejectsWith(update.saveToken('wrong'), 'TOKEN_INSUFFICIENT');
    assert.equal(h.store.readToken(), null);
    await update.saveToken('pasted');
    assert.equal(h.store.readToken(), 'pasted');
    assert.deepEqual(update.status().token, { configured: true, sources: ['volume'] });
    await update.start({});
    assert.equal(h.updates.length, 1);
  });

  test('checks that the target image exists before switching', async () => {
    const missing = harness({ imageExists: false });
    await rejectsWith(createFlySelfUpdate(missing.deps).start({}), 'IMAGE_NOT_FOUND');
    const offline = harness({ imageExists: new Error('ENOTFOUND') });
    await rejectsWith(createFlySelfUpdate(offline.deps).start({}), 'REGISTRY_UNAVAILABLE');
    assert.equal(missing.updates.length + offline.updates.length, 0);
  });

  test('is not offered off Fly or on an air-gapped deployment', async () => {
    const off = harness({ env: { FLY_APP_NAME: '', FLY_MACHINE_ID: '' } });
    assert.equal(createFlySelfUpdate(off.deps).status().supported, false);
    await rejectsWith(createFlySelfUpdate(off.deps).start({}), 'NOT_FLY');
    const gapped = harness({ env: { PROPR_AIR_GAPPED: '1' } });
    await rejectsWith(createFlySelfUpdate(gapped.deps).start({}), 'AIR_GAPPED');
  });

  test('rolls back to the image recorded in the Machine metadata', async () => {
    const h = harness({
      machine: {
        id: 'm-123',
        config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } },
      },
    });
    const record = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(record.phase, 'rolling_back');
    assert.equal(record.toImage, 'docker.io/propr/app:0.9.4');
    assert.equal(h.updates[0].config.image, 'docker.io/propr/app:0.9.4');
    assert.deepEqual(h.updates[0].config.metadata, {});
  });

  test('rolls back from the volume record when the metadata has none, and refuses without either', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0' } } });
    const update = createFlySelfUpdate(h.deps);
    await rejectsWith(update.rollback(), 'NO_ROLLBACK_IMAGE');
    h.store.writeRecord({ phase: 'restarting', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: new Date().toISOString() });
    await update.rollback();
    assert.equal(h.updates[0].config.image, 'docker.io/propr/app:0.9.4');
  });

  test('a fresh status with an unread work source needs confirming, for update and rollback', async () => {
    const idleStatus = {
      enabled: false, afterMs: 900000, source: 'default', idle: false, idleSince: null, shutdownAt: null,
      blockers: [{ signal: 'unavailable', detail: 'could not read database' }],
      nextDueAt: null, checkedAt: new Date().toISOString(), lastShutdown: null, lastWake: null,
    };
    const h = harness({
      idleStatus,
      machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.9.4', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.3' } } },
    });
    const update = createFlySelfUpdate(h.deps);
    const refused = await rejectsWith(update.start({}), 'RUNNING_WORK');
    assert.match(refused.message, /could not read database/);
    assert.deepEqual(refused.details.blockers, [{ signal: 'unavailable', detail: 'could not read database' }]);
    await rejectsWith(update.rollback(), 'RUNNING_WORK');
    assert.equal(h.updates.length, 0);

    // Unread request counters cannot hide running work.
    const counters = harness({ idleStatus: { ...idleStatus, blockers: [{ signal: 'unavailable', detail: 'could not read API activity from api:1 (no current record)' }] } });
    await createFlySelfUpdate(counters.deps).start({});
    assert.equal(counters.updates.length, 1);
  });

  test('rollback refuses while tasks are running unless the admin confirms the rollback', async () => {
    const h = harness({
      idleStatus: {
        enabled: false, afterMs: 900000, source: 'default', idle: false, idleSince: null, shutdownAt: null,
        blockers: [{ signal: 'agent_runs', detail: '1 agent run in progress' }],
        nextDueAt: null, checkedAt: new Date().toISOString(), lastShutdown: null, lastWake: null,
      },
      machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } } },
    });
    const update = createFlySelfUpdate(h.deps);
    const error = await rejectsWith(update.rollback(), 'RUNNING_WORK');
    assert.equal(error.details.action, 'rollback');
    assert.match(error.message, /confirm to roll back anyway/);
    assert.equal(h.updates.length, 0);
    await update.rollback({ confirmRunningWork: true });
    assert.equal(h.updates[0].config.image, 'docker.io/propr/app:0.9.4');

    const unknown = harness({ idleStatus: null, machine: h.machine });
    await rejectsWith(createFlySelfUpdate(unknown.deps).rollback(), 'RUNNING_WORK');
  });

  test('a completed rollback consumes its target, so a second rollback does not reverse it', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } } } });
    const update = createFlySelfUpdate(h.deps);
    await update.rollback();
    assert.equal(h.store.readRecord()?.action, 'rollback');
    // The new process (0.9.4) confirms the rollback; the Machine now runs 0.9.4 with no metadata.
    reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.9.4' });
    assert.equal(h.store.readRecord()?.phase, 'rolled_back');
    assert.equal(update.status().rollbackImage, null);
    h.machine.config = h.updates[0].config;
    await rejectsWith(update.rollback(), 'NO_ROLLBACK_IMAGE');
    assert.equal(h.updates.length, 1);
  });

  test('retrying a failed rollback keeps the rollback target', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0' } } });
    h.store.writeRecord({
      phase: 'failed', action: 'rollback', fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4',
      fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: new Date().toISOString(),
    });
    const update = createFlySelfUpdate(h.deps);
    assert.equal(update.status().rollbackImage, 'docker.io/propr/app:0.9.4');
    const record = await update.rollback();
    assert.equal(record.toImage, 'docker.io/propr/app:0.9.4');
    assert.equal(h.updates[0].config.image, 'docker.io/propr/app:0.9.4');
  });

  test('a failed update leaves nothing to roll back', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.9.4' } } });
    h.store.writeRecord({
      phase: 'failed', action: 'update', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0',
      fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: new Date().toISOString(),
    });
    await rejectsWith(createFlySelfUpdate(h.deps).rollback(), 'NO_ROLLBACK_IMAGE');
    assert.equal(h.updates.length, 0);
  });

  test('a failed switch is recorded as failed', async () => {
    const h = harness();
    h.deps.createClient = () => ({
      getMachine: async () => structuredClone(h.machine),
      updateMachine: async () => { throw new FlyUpdateApiError(500, 'Fly Machines API POST machine m-123 failed with HTTP 500'); },
    });
    await rejectsWith(createFlySelfUpdate(h.deps).start({}), 'FLY_API_FAILED');
    assert.equal(h.store.readRecord()?.phase, 'failed');
  });
});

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
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps) });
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
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps) });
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
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps) });
    const res = response();
    await routes.getStatus({} as Request, res);
    assert.doesNotMatch(JSON.stringify(res.body), /good-token/);
    assert.deepEqual((res.body.fly as { token: unknown }).token, { configured: true, sources: ['fly_secret'] });
  });
});
