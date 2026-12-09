import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import { FLY_PREVIOUS_IMAGE_METADATA_KEY } from '@propr/shared';
import { createFlySelfUpdate } from '../services/proprUpdate/flySelfUpdate.js';
import { afterRestoreBoot, harness, rejectsWith } from './proprUpdateTestHelpers.js';

// Importing @propr/core (through the update service) opens its database connection.
after(async () => { await db.destroy(); });

const FROM = 'docker.io/propr/app:0.9.4';
const TO = 'docker.io/propr/app:0.10.0';

describe('a rollback from Settings hands the page its watching guard before the restart (F27)', () => {
  const owing = () => ({ id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } });
  const rolledBackHarness = (options: Parameters<typeof harness>[0] = {}) => {
    const h = harness({ machine: owing(), ...options });
    h.deps.currentVersion = '0.10.0';
    return h;
  };

  test('prepare starts the guard and returns it without switching; the start uses that same guard', async () => {
    const h = rolledBackHarness();
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepareRollback();
    // The page holds the guard and its key before anything can stop this instance.
    assert.equal(prepared.guard?.machineId, 'guard-1');
    assert.equal(prepared.guard?.key, 'one-time-key');
    assert.deepEqual(prepared.plan, { fromImage: TO, toImage: FROM, fromVersion: '0.10.0', toVersion: '0.9.4' });
    assert.deepEqual(h.events, ['guard']);
    assert.equal(h.updates.length, 0);

    const started = await update.rollback({ operationId: prepared.operationId });
    assert.deepEqual(started.guard, prepared.guard);
    assert.deepEqual(h.events, ['guard', 'switch'], 'no second guard; kept after the switch');
    assert.equal(afterRestoreBoot(h.updates[0]).config.image, FROM);
    // Started once: the operation is gone.
    await rejectsWith(update.rollback({ operationId: prepared.operationId }), 'UPDATE_NOT_PREPARED');
  });

  test('a refusal before the switch keeps the prepared rollback and its guard for the retry the page resumes', async () => {
    const h = rolledBackHarness();
    let migrated = false;
    h.deps.rollbackDatabase = async () => (migrated
      ? { kind: 'restore', snapshotTakenAt: '2026-12-07T12:00:00.000Z', migrations: ['20261207020000_b.js'] }
      : { kind: 'compatible' });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepareRollback();
    // The database changed after the prepare: a restore now needs confirming.
    migrated = true;
    await rejectsWith(update.rollback({ operationId: prepared.operationId }), 'DATABASE_RESTORE_REQUIRED');
    assert.ok(!h.events.includes('guard-destroyed'));
    assert.equal(h.updates.length, 0);
    const started = await update.rollback({ operationId: prepared.operationId, restoreDatabase: true });
    assert.deepEqual(started.guard, prepared.guard);
    assert.deepEqual(h.events.filter(event => event.startsWith('guard')), ['guard']);
  });

  test('a database restore confirmed at prepare carries to the start; one refused at prepare starts no guard', async () => {
    const h = rolledBackHarness();
    h.deps.rollbackDatabase = async () => ({ kind: 'restore', snapshotTakenAt: '2026-12-07T12:00:00.000Z', migrations: ['20261207020000_b.js'] });
    const update = createFlySelfUpdate(h.deps);
    await rejectsWith(update.prepareRollback(), 'DATABASE_RESTORE_REQUIRED');
    assert.deepEqual(h.events, [], 'nothing to watch');
    const prepared = await update.prepareRollback({ restoreDatabase: true });
    await update.rollback({ operationId: prepared.operationId });
    assert.deepEqual(h.events, ['guard', 'switch']);
  });

  test('cancelling a prepared rollback removes its guard', async () => {
    const h = rolledBackHarness();
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepareRollback();
    await update.cancel(prepared.operationId);
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
    await rejectsWith(update.rollback({ operationId: prepared.operationId }), 'UPDATE_NOT_PREPARED');
  });

  test('a Machine that no longer owes the prepared rollback switches nothing and drops the guard', async () => {
    const h = rolledBackHarness();
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepareRollback();
    // A deploy moved the Machine on meanwhile.
    h.machine.config = { image: 'docker.io/propr/app:0.11.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: TO } };
    await rejectsWith(update.rollback({ operationId: prepared.operationId }), 'MACHINE_CHANGED');
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
    assert.equal(h.updates.length, 0);
  });

  test('a prepared rollback that lapses is not started and its guard goes', async () => {
    const h = rolledBackHarness();
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    h.deps.now = () => clock;
    h.deps.preparedTtlMs = 60_000;
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepareRollback();
    clock += 61_000;
    await rejectsWith(update.rollback({ operationId: prepared.operationId }), 'UPDATE_NOT_PREPARED');
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
  });
});

