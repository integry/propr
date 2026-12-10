import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FLY_ROLLBACK_RESTORE_ENTRY,
  flyRollbackRestorePlan,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import { createFlySelfUpdate, FLY_SETTINGS_TOKEN_SECRET } from '../services/proprUpdate/flySelfUpdate.js';
import { afterRestoreBoot, asRead, harness, runningImage, pinnedImage, rejectsWith, type Harness } from './proprUpdateTestHelpers.js';

// Importing @propr/core (through the update service) opens its database connection.
after(async () => { await db.destroy(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Once armed, every Machine read takes `ms` longer. Set up before the update service is created, which keeps the client factory. */
function slowReads(h: Harness, ms: number): () => void {
  const createClient = h.deps.createClient as NonNullable<typeof h.deps.createClient>;
  let armed = false;
  h.deps.createClient = (context, token) => {
    const client = createClient(context, token);
    return { ...client, getMachine: async () => { if (armed) await sleep(ms); return client.getMachine(); } };
  };
  return () => { armed = true; };
}

/** A Machines API whose switch Fly applies and then never answers: Fly stops the process that asked. */
function switchThatStopsThisProcess(h: Harness): void {
  h.deps.createClient = (): FlyMachineUpdateClient => ({
    getMachine: async () => asRead(h.machine),
    updateMachine: async body => {
      h.events.push('switch');
      h.updates.push(body);
      h.machine.config = body.config;
      return new Promise<FlyMachineSnapshot>(() => undefined);
    },
  });
}

describe('Fly self-update: the recovery handle reaches the page before the restart (F19)', () => {
  test('prepare returns the guard and its key before anything is held or switched; a start Fly never answers needs nothing more', async () => {
    const h = harness();
    switchThatStopsThisProcess(h);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    assert.deepEqual(h.events, ['guard'], 'only the guard is up: nothing restarts yet');
    assert.equal(prepared.guard?.key, 'one-time-key');
    assert.equal(prepared.guard?.machineId, 'guard-1');
    assert.deepEqual(prepared.plan, { fromImage: runningImage('0.9.4'), toImage: pinnedImage('0.10.0'), fromVersion: '0.9.4', toVersion: '0.10.0' });

    // As reported: the switch request never settles, so the start never answers.
    let settled = false;
    void update.start({ operationId: prepared.operationId }).finally(() => { settled = true; });
    await sleep(50);
    assert.deepEqual(h.events, ['guard', 'switch']);
    assert.equal(settled, false);
    assert.equal(h.store.readRecord()?.phase, 'restarting');
    // The page already holds what it needs to wait for 0.10.0 and roll back through the guard.
    assert.equal(h.events.includes('guard-destroyed'), false);
  });

  test('a prepared update that is never started lapses and its guard is removed', async () => {
    const h = harness();
    h.deps.preparedTtlMs = 20;
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    await sleep(60);
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'UPDATE_NOT_PREPARED');
    assert.equal(h.updates.length, 0);
  });

  test('a start running when the prepared update lapses still switches, and keeps the guard', async () => {
    const h = harness();
    h.deps.preparedTtlMs = 20;
    const arm = slowReads(h, 30);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    arm();
    await update.start({ operationId: prepared.operationId });
    await sleep(30);
    assert.deepEqual(h.events, ['guard', 'switch']);
  });

  test('a start, a second start and a cancel of the same update do not race', async () => {
    const h = harness();
    const arm = slowReads(h, 15);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    arm();
    const first = update.start({ operationId: prepared.operationId });
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'RESTART_IN_PROGRESS');
    await rejectsWith(update.cancel(prepared.operationId), 'RESTART_IN_PROGRESS');
    await first;
    assert.equal(h.updates.length, 1);
    assert.equal(h.events.includes('guard-destroyed'), false);
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'UPDATE_NOT_PREPARED');
  });

  test('the Machine is read again at the start: one moved meanwhile is not switched, and the guard is removed', async () => {
    const h = harness();
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    h.machine.config = { ...h.machine.config, image: 'docker.io/propr/app:0.10.0' };
    const error = await rejectsWith(update.start({ operationId: prepared.operationId }), 'MACHINE_CHANGED');
    assert.match(error.message, /now runs docker\.io\/propr\/app:0\.10\.0/);
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
    assert.equal(h.updates.length, 0);
  });

  test('the switch is built from the Machine as it is at the start', async () => {
    const h = harness();
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    h.machine.config = { ...h.machine.config, metadata: { fly_process_group: 'app', changed: 'since' } };
    await update.start({ operationId: prepared.operationId });
    assert.deepEqual(h.updates[0].config.metadata, { fly_process_group: 'app', changed: 'since', [FLY_PREVIOUS_IMAGE_METADATA_KEY]: runningImage('0.9.4') });
  });
});

describe('Fly rollback: the database the previous image starts on (F20, F21)', () => {
  const updated = (): FlyMachineSnapshot => ({
    id: 'm-123', region: 'iad',
    config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } },
  });

  test('a database the running version migrated is restored only once confirmed, and the rollback asks the previous image to', async () => {
    const h = harness({ machine: updated() });
    h.deps.currentVersion = '0.10.0';
    h.deps.rollbackDatabase = async () => ({ kind: 'restore', snapshotTakenAt: '2026-12-07T12:00:00.000Z', migrations: ['20261207020000_b.js'] });
    const update = createFlySelfUpdate(h.deps);
    const status = await update.status();
    assert.equal(status.rollbackImage, 'docker.io/propr/app:0.9.4');
    assert.deepEqual(status.rollbackDatabase, { kind: 'restore', snapshotTakenAt: '2026-12-07T12:00:00.000Z', migrations: ['20261207020000_b.js'] });

    const refused = await rejectsWith(update.rollback({}), 'DATABASE_RESTORE_REQUIRED');
    assert.match(refused.message, /0\.10\.0 applied 1 database migration that 0\.9\.4 does not have/);
    assert.match(refused.message, /restores the copy taken 2026-12-07T12:00:00\.000Z; changes made since then are discarded/);
    assert.deepEqual(h.events, [], 'refused before new work is held back');

    const { record } = await update.rollback({ restoreDatabase: true });
    assert.equal(record.toImage, 'docker.io/propr/app:0.9.4');
    // 0.10.0 restores the database in its restore-only boot (with the app's token secret), then switches to 0.9.4: nothing is asked of 0.9.4.
    const plan = flyRollbackRestorePlan(h.updates[0].config);
    assert.equal(plan?.fromImage, 'docker.io/propr/app:0.10.0');
    assert.equal(plan?.toImage, 'docker.io/propr/app:0.9.4');
    assert.equal(plan?.tokenSecret, 'PROPR_FLY_UPDATE_TOKEN');
    assert.equal('files' in h.updates[0].config, false, 'no token file: Fly decodes files[].secret_name as base64');
    assert.equal(afterRestoreBoot(h.updates[0]).config.image, 'docker.io/propr/app:0.9.4');
  });

  test('a database migrated without a copy to restore is not rolled back onto an image that cannot start', async () => {
    const h = harness({ machine: updated() });
    h.deps.currentVersion = '0.10.0';
    h.deps.rollbackDatabase = async () => ({ kind: 'unavailable', migrations: ['20261207020000_b.js'] });
    const update = createFlySelfUpdate(h.deps);
    const refused = await rejectsWith(update.rollback({ restoreDatabase: true }), 'DATABASE_INCOMPATIBLE');
    assert.match(refused.message, /no copy from before the update is on the volume\. Nothing was changed/);
    assert.equal(h.updates.length, 0);
  });

  test('a database whose provenance is unknown (no record of what the running version applied) is not rolled back', async () => {
    const h = harness({ machine: updated() });
    h.deps.currentVersion = '0.10.0';
    h.deps.rollbackDatabase = async () => ({ kind: 'unknown', reason: 'no readable record of the migrations 0.10.0 found when it started is on the volume' });
    const update = createFlySelfUpdate(h.deps);
    assert.equal((await update.status()).rollbackDatabase?.kind, 'unknown');
    const refused = await rejectsWith(update.rollback({ restoreDatabase: true }), 'DATABASE_INCOMPATIBLE');
    assert.match(refused.message, /Whether 0\.9\.4 can start on the database cannot be established/);
    assert.equal(h.updates.length, 0);
    assert.deepEqual(h.events, []);
  });

  test('a compatible database is rolled back through the restore-only boot too, which keeps the env and the command to give back', async () => {
    const machine = updated();
    machine.config = { ...machine.config, env: { KEEP: '1' }, init: { cmd: ['sh', 'scripts/start.sh'] }, files: [{ guest_path: '/etc/x', raw_value: 'eA==' }] };
    const h = harness({ machine, env: { PROPR_FLY_UPDATE_TOKEN: '' }, acceptedTokens: ['stored-token'] });
    h.store.writeToken('stored-token');
    h.deps.currentVersion = '0.10.0';
    await createFlySelfUpdate(h.deps).rollback({});
    const boot = h.updates[0].config;
    assert.deepEqual(boot.init, { exec: ['node', FLY_ROLLBACK_RESTORE_ENTRY] });
    // A token from the volume reaches the boot as a Fly secret, by name: its value is nowhere in the Machine config (S2).
    assert.deepEqual(boot.files, [{ guest_path: '/etc/x', raw_value: 'eA==' }], 'the token is never mounted as a file');
    assert.equal(flyRollbackRestorePlan(boot)?.tokenSecret, FLY_SETTINGS_TOKEN_SECRET);
    assert.equal(JSON.stringify(h.updates).includes('stored-token'), false);
    assert.equal(JSON.stringify(h.updates).includes(Buffer.from('stored-token').toString('base64')), false);
    assert.equal(h.secrets.get(FLY_SETTINGS_TOKEN_SECRET), 'stored-token');
    const switched = afterRestoreBoot(h.updates[0]).config;
    assert.deepEqual(switched.init, { cmd: ['sh', 'scripts/start.sh'] });
    assert.deepEqual(switched.files, [{ guest_path: '/etc/x', raw_value: 'eA==' }]);
    assert.deepEqual(switched.env, { KEEP: '1' });
  });

  test('without a rollback image the status reports nothing about the database', async () => {
    const h = harness();
    let asked = false;
    h.deps.rollbackDatabase = async () => { asked = true; return { kind: 'compatible' }; };
    const status = await createFlySelfUpdate(h.deps).status();
    assert.equal(status.rollbackImage, null);
    assert.equal(status.rollbackDatabase, null);
    assert.equal(asked, false);
  });
});
