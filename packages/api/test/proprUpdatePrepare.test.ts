import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  PROPR_RESTORE_DATABASE_ENV,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import { createFlySelfUpdate } from '../services/proprUpdate/flySelfUpdate.js';
import { harness, rejectsWith, type Harness } from './proprUpdateTestHelpers.js';

// Importing @propr/core (through the update service) opens its database connection.
after(async () => { await db.destroy(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A Machines API whose switch Fly applies and then never answers: Fly stops the process that asked. */
function switchThatStopsThisProcess(h: Harness): void {
  h.deps.createClient = (): FlyMachineUpdateClient => ({
    getMachine: async () => structuredClone(h.machine),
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
    assert.deepEqual(prepared.plan, { fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0' });

    // As reported: the switch request never settles, so the start never answers.
    let settled = false;
    void update.start({ operationId: prepared.operationId }).finally(() => { settled = true; });
    await sleep(50);
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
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
    const hold = h.deps.gate.hold;
    h.deps.gate.hold = async () => { await sleep(60); return hold(); };
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    await update.start({ operationId: prepared.operationId });
    await sleep(30);
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
  });

  test('a start, a second start and a cancel of the same update do not race', async () => {
    const h = harness();
    const hold = h.deps.gate.hold;
    h.deps.gate.hold = async () => { await sleep(30); return hold(); };
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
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
    assert.deepEqual(h.updates[0].config.metadata, { fly_process_group: 'app', changed: 'since', [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' });
  });
});

describe('Fly rollback: the database the previous image starts on (F20)', () => {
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

    const record = await update.rollback({ restoreDatabase: true });
    assert.equal(record.toImage, 'docker.io/propr/app:0.9.4');
    assert.equal(h.updates[0].config.image, 'docker.io/propr/app:0.9.4');
    assert.deepEqual(h.updates[0].config.env, { [PROPR_RESTORE_DATABASE_ENV]: '0.10.0' });
  });

  test('a database migrated without a copy to restore is not rolled back onto an image that cannot start', async () => {
    const h = harness({ machine: updated() });
    h.deps.currentVersion = '0.10.0';
    h.deps.rollbackDatabase = async () => ({ kind: 'unavailable', migrations: ['20261207020000_b.js'] });
    const update = createFlySelfUpdate(h.deps);
    const refused = await rejectsWith(update.rollback({ restoreDatabase: true, confirmRunningWork: true }), 'DATABASE_INCOMPATIBLE');
    assert.match(refused.message, /copy taken before the update is missing\. Nothing was changed/);
    assert.equal(h.updates.length, 0);
  });

  test('a compatible database is rolled back as it is, and any earlier restore request is dropped', async () => {
    const machine = updated();
    machine.config = { ...machine.config, env: { [PROPR_RESTORE_DATABASE_ENV]: '0.9.9', KEEP: '1' } };
    const h = harness({ machine });
    h.deps.currentVersion = '0.10.0';
    await createFlySelfUpdate(h.deps).rollback({});
    assert.deepEqual(h.updates[0].config.env, { KEEP: '1' });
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
