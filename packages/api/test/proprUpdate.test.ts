import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import { FLY_PREVIOUS_IMAGE_METADATA_KEY, FlyUpdateApiError } from '@propr/shared';
import { createReleaseChecker } from '../services/proprUpdate/releaseChecker.js';
import { createUpdateStore } from '../services/proprUpdate/updateStore.js';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { afterRestoreBoot, harness, prepareAndStart, rejectsWith, release, tempDirs, tempStore } from './proprUpdateTestHelpers.js';

// Importing the update services opens @propr/core's database connection; close it so the process exits.
after(async () => { await db.destroy(); });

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


describe('Fly self-update', () => {
  test('builds the machine update to the latest release and records the old image', async () => {
    const h = harness();
    const { record, guard } = await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.equal(guard?.machineId, 'guard-1');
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
      const error = await rejectsWith(prepareAndStart(update, { version }), 'INVALID_TARGET');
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
    const prepared = await update.prepare({});
    const error = await rejectsWith(update.start({ operationId: prepared.operationId }), 'RUNNING_WORK');
    assert.equal(error.httpStatus, 409);
    assert.deepEqual(error.details.blockers, [{ signal: 'agent_runs', detail: '1 agent run in progress' }]);
    assert.equal(h.updates.length, 0);
    // The confirmation resumes the same prepared update: its guard (and the key the page holds) stays.
    await update.start({ operationId: prepared.operationId, confirmRunningWork: true });
    assert.equal(h.updates.length, 1);
    assert.equal(h.events.filter(event => event === 'guard').length, 1);
  });

  test('an unknown running state also needs confirming', async () => {
    const h = harness({ idleStatus: null });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'RUNNING_WORK');
  });

  test('asks for a token when none is configured', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' } });
    const error = await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'TOKEN_REQUIRED');
    assert.equal(error.httpStatus, 428);
    assert.match(error.message, /fly tokens create deploy -a my-propr/);
  });

  test('refuses a token that does not cover the app, and falls through to one that does', async () => {
    const denied = harness({ acceptedTokens: [] });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(denied.deps), {}), 'TOKEN_INSUFFICIENT');
    assert.equal(denied.updates.length, 0);

    const fallback = harness({ env: { PROPR_FLY_MACHINE_STOP_TOKEN: 'stop-token' }, acceptedTokens: ['stop-token'] });
    await prepareAndStart(createFlySelfUpdate(fallback.deps), {});
    // Once as it is prepared, once more as it starts (the Machine is read again before the switch).
    assert.deepEqual(fallback.tokensTried, ['good-token', 'stop-token', 'good-token', 'stop-token']);
    assert.equal(fallback.updates.length, 1);
  });

  test('never uses the agent-runtime token', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '', FLY_API_TOKEN: 'org-token', PROPR_FLY_AGENT_TOKEN: 'org-token' }, acceptedTokens: ['org-token'] });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'TOKEN_REQUIRED');
    assert.deepEqual(h.tokensTried, []);
  });

  test('a pasted token is verified, then stored on the volume and used', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' }, acceptedTokens: ['pasted'] });
    const update = createFlySelfUpdate(h.deps);
    await rejectsWith(update.saveToken('wrong'), 'TOKEN_INSUFFICIENT');
    assert.equal(h.store.readToken(), null);
    await update.saveToken('pasted');
    assert.equal(h.store.readToken(), 'pasted');
    assert.deepEqual((await update.status()).token, { configured: true, sources: ['volume'] });
    await prepareAndStart(update, {});
    assert.equal(h.updates.length, 1);
  });

  test('checks that the target image exists before switching', async () => {
    const missing = harness({ imageExists: false });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(missing.deps), {}), 'IMAGE_NOT_FOUND');
    const offline = harness({ imageExists: new Error('ENOTFOUND') });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(offline.deps), {}), 'REGISTRY_UNAVAILABLE');
    assert.equal(missing.updates.length + offline.updates.length, 0);
  });

  test('is not offered off Fly or on an air-gapped deployment', async () => {
    const off = harness({ env: { FLY_APP_NAME: '', FLY_MACHINE_ID: '' } });
    assert.equal((await createFlySelfUpdate(off.deps).status()).supported, false);
    await rejectsWith(prepareAndStart(createFlySelfUpdate(off.deps), {}), 'NOT_FLY');
    const gapped = harness({ env: { PROPR_AIR_GAPPED: '1' } });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(gapped.deps), {}), 'AIR_GAPPED');
  });

  test('rolls back to the image recorded in the Machine metadata', async () => {
    const h = harness({
      machine: {
        id: 'm-123',
        config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } },
      },
    });
    const { record } = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(record.phase, 'rolling_back');
    assert.equal(record.toImage, 'docker.io/propr/app:0.9.4');
    // First the restore-only boot on 0.10.0 (the previous-image record stays for a retry), then its switch to 0.9.4.
    assert.equal(h.updates[0].config.image, 'docker.io/propr/app:0.10.0');
    assert.deepEqual(h.updates[0].config.metadata, { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' });
    const switched = afterRestoreBoot(h.updates[0]);
    assert.equal(switched.config.image, 'docker.io/propr/app:0.9.4');
    assert.deepEqual(switched.config.metadata, {});
    assert.equal(switched.config.init, undefined, 'the app gets its own command back');
    assert.deepEqual(switched.config.env, {});
  });

  test('rolls back from the volume record when the metadata has none, and refuses without either', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0' } } });
    const update = createFlySelfUpdate(h.deps);
    await rejectsWith(update.rollback(), 'NO_ROLLBACK_IMAGE');
    h.store.writeRecord({ phase: 'restarting', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: new Date().toISOString() });
    await update.rollback();
    assert.equal(afterRestoreBoot(h.updates[0]).config.image, 'docker.io/propr/app:0.9.4');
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
    const refused = await rejectsWith(prepareAndStart(update, {}), 'RUNNING_WORK');
    assert.match(refused.message, /could not read database/);
    assert.deepEqual(refused.details.blockers, [{ signal: 'unavailable', detail: 'could not read database' }]);
    await rejectsWith(update.rollback(), 'RUNNING_WORK');
    assert.equal(h.updates.length, 0);

    // Unread request counters cannot hide running work.
    const counters = harness({ idleStatus: { ...idleStatus, blockers: [{ signal: 'unavailable', detail: 'could not read API activity from api:1 (no current record)' }] } });
    await prepareAndStart(createFlySelfUpdate(counters.deps), {});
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
    assert.equal(afterRestoreBoot(h.updates[0]).config.image, 'docker.io/propr/app:0.9.4');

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
    h.machine.config = afterRestoreBoot(h.updates[0]).config;
    assert.equal((await update.status()).rollbackImage, null);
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
    assert.equal((await update.status()).rollbackImage, 'docker.io/propr/app:0.9.4');
    const { record } = await update.rollback();
    assert.equal(record.toImage, 'docker.io/propr/app:0.9.4');
    assert.equal(afterRestoreBoot(h.updates[0]).config.image, 'docker.io/propr/app:0.9.4');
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
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'FLY_API_FAILED');
    assert.equal(h.store.readRecord()?.phase, 'failed');
  });
});
