import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FlyUpdateApiError,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { createRollbackGuard, hashRollbackKey, type RollbackGuardConfig } from '../services/proprUpdate/rollbackGuard.js';
import { asRead, harness, prepareAndStart, rejectsWith, type Harness } from './proprUpdateTestHelpers.js';

// Importing @propr/core opens its database connection.
after(async () => { await db.destroy(); });

const FROM = 'docker.io/propr/app:0.9.4';
const TO = 'docker.io/propr/app:0.10.0';

/** The harness's Machines API, with a switch request that fails with `error` (after Fly applied it, when `applied`). */
function failingSwitch(h: Harness, error: unknown, options: { applied: boolean; unreadable?: boolean }) {
  h.deps.createClient = (): FlyMachineUpdateClient => ({
    getMachine: async () => {
      if (options.unreadable && h.events.includes('switch')) throw new TypeError('fetch failed');
      return asRead(h.machine);
    },
    updateMachine: async body => {
      h.events.push('switch');
      h.updates.push(body);
      if (options.applied) h.machine.config = structuredClone(body.config);
      throw error;
    },
  });
}

const lostAnswer = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

describe('Fly self-update: a switch Fly did not answer is not taken for a refused one', () => {
  test('a switch Fly applied but whose answer was lost keeps the guard and the pending record', async () => {
    // As reported: Fly accepted the new config, then the client's timeout fired.
    const h = harness();
    failingSwitch(h, lostAnswer(), { applied: true });
    const started = await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.equal(started.guard?.machineId, 'guard-1', 'the page can still roll back an image that never comes up');
    assert.deepEqual(h.events, ['guard', 'switch'], 'the guard is not let go');
    assert.equal(started.record.phase, 'restarting');
    assert.equal(h.store.readRecord()?.phase, 'restarting');
    // The process that boots on the new image confirms it.
    assert.equal(reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.10.0' })?.phase, 'completed');
  });

  test('a switch whose outcome stays unknown keeps the guard and the pending record, and says so', async () => {
    const cases: Array<{ error: unknown; unreadable?: boolean }> = [
      { error: lostAnswer() },
      { error: new TypeError('fetch failed') },
      { error: new FlyUpdateApiError(504, 'Fly Machines API POST machine m-123 failed with HTTP 504') },
      { error: lostAnswer(), unreadable: true },
    ];
    for (const { error, unreadable } of cases) {
      const h = harness();
      failingSwitch(h, error, { applied: false, unreadable });
      const started = await prepareAndStart(createFlySelfUpdate(h.deps), {});
      assert.equal(started.guard?.machineId, 'guard-1');
      assert.deepEqual(h.events, ['guard', 'switch']);
      assert.equal(h.store.readRecord()?.phase, 'restarting', 'a later boot on the new image still completes it');
      assert.match(started.record.message ?? '', /Fly did not confirm the switch .*may still restart on docker\.io\/propr\/app:0\.10\.0/);
    }
  });

  test('a switch Fly refused is still recorded as failed and removes the guard', async () => {
    const h = harness();
    failingSwitch(h, new FlyUpdateApiError(422, 'Fly Machines API POST machine m-123 failed with HTTP 422: invalid config'), { applied: false });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'FLY_API_FAILED');
    assert.deepEqual(h.events, ['guard', 'switch', 'guard-destroyed']);
    assert.equal(h.store.readRecord()?.phase, 'failed');
  });

  test('a rollback Fly applied but whose answer was lost keeps its guard and pending record', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, lostAnswer(), { applied: true });
    const { record, guard } = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(record.phase, 'rolling_back');
    // The guard watching it stays: the rollback may well be under way.
    assert.equal(guard?.machineId, 'guard-1');
    assert.deepEqual(h.events, ['guard', 'switch']);
    assert.equal(reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.9.4' })?.phase, 'rolled_back');
  });
});

describe('rollback guard: a rollback Fly did not answer', () => {
  const config: RollbackGuardConfig = {
    app: 'my-propr', machineId: 'm-123', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0',
    keyHash: hashRollbackKey('one-time-key'), port: 4000, deadlineAt: Date.parse('2026-12-07T12:30:00.000Z'),
  };
  const rollbackRequest = { method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } };

  function guardWith(updateMachine: (body: FlyMachineImageUpdate['body'], machine: FlyMachineSnapshot) => Promise<void>) {
    const machine: FlyMachineSnapshot = { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } };
    let calls = 0;
    const guard = createRollbackGuard({
      config,
      client: {
        getMachine: async () => structuredClone(machine),
        updateMachine: async body => { calls += 1; await updateMachine(body, machine); return { id: machine.id, config: body.config }; },
      },
      token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
      instanceVersion: async () => null,
      now: () => Date.parse('2026-12-07T12:06:00.000Z'),
      log: () => undefined,
    });
    return { guard, machine, calls: () => calls };
  }

  test('a rollback Fly applied but whose answer was lost is reported as done', async () => {
    const g = guardWith(async (body, machine) => { machine.config = structuredClone(body.config); throw lostAnswer(); });
    const answer = await g.guard.handle(rollbackRequest);
    assert.equal(answer.status, 202);
    assert.equal((answer.body as { update: { toImage: string } }).update.toImage, FROM);
  });

  test('a retry after an unconfirmed rollback that Fly applied later reports it, not a changed Machine', async () => {
    let apply: (() => void) | null = null;
    const g = guardWith(async (body, machine) => { apply = () => { machine.config = structuredClone(body.config); }; throw lostAnswer(); });
    const first = await g.guard.handle(rollbackRequest);
    assert.equal(first.status, 502);
    assert.match((first.body as { error: string }).error, /did not confirm the rollback/);
    (apply as unknown as () => void)();
    const retry = await g.guard.handle(rollbackRequest);
    assert.equal(retry.status, 202);
    assert.equal(g.calls(), 1, 'not switched a second time');
  });

  test('a rollback Fly refused is reported as failed and can be tried again', async () => {
    let refuse = true;
    const g = guardWith(async (body, machine) => {
      if (refuse) throw new FlyUpdateApiError(422, 'Fly Machines API POST machine m-123 failed with HTTP 422');
      machine.config = structuredClone(body.config);
    });
    const first = await g.guard.handle(rollbackRequest);
    assert.equal(first.status, 502);
    assert.match((first.body as { error: string }).error, /Rolling back the Machine image failed/);
    refuse = false;
    assert.equal((await g.guard.handle(rollbackRequest)).status, 202);
    assert.equal(g.calls(), 2);
  });
});

/** Makes every record write after the first `allowed` ones fail, as on a volume that filled up meanwhile. */
function failWritesAfter(h: Harness, allowed: number) {
  const write = h.store.writeRecord.bind(h.store);
  let writes = 0;
  h.store.writeRecord = record => {
    writes += 1;
    if (writes > allowed) throw new Error('ENOSPC: no space left on device');
    write(record);
  };
}

describe('Fly self-update: a failed note about an unconfirmed switch does not drop the guard', () => {
  test('an update whose outcome stays unknown keeps the guard, and its pending record, when the note cannot be written', async () => {
    const h = harness();
    failingSwitch(h, lostAnswer(), { applied: false });
    failWritesAfter(h, 1);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    const started = await update.start({ operationId: prepared.operationId });
    assert.equal(started.guard?.machineId, 'guard-1', 'the page can still roll back an image that never comes up');
    assert.deepEqual(h.events, ['guard', 'switch'], 'the guard is not let go');
    assert.equal(h.store.readRecord()?.phase, 'restarting', 'the record written before the switch stays pending');
    assert.match(started.record.message ?? '', /Fly did not confirm the switch/);
    // The update is no longer prepared: neither a cancel nor a retry can remove the guard now.
    await update.cancel(prepared.operationId);
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'UPDATE_NOT_PREPARED');
    assert.ok(!h.events.includes('guard-destroyed'));
  });

  test('a refused update still removes the guard when its failure cannot be recorded', async () => {
    const h = harness();
    failingSwitch(h, new FlyUpdateApiError(422, 'Fly Machines API POST machine m-123 failed with HTTP 422: invalid config'), { applied: false });
    failWritesAfter(h, 1);
    // Fly's refusal is what the caller hears; the failed write is only logged.
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'FLY_API_FAILED');
    assert.ok(h.events.includes('guard-destroyed'), 'Fly refused it: the Machine keeps its image');
    assert.deepEqual(h.events, ['guard', 'switch', 'guard-destroyed']);
  });

  test('a refused rollback still removes its guard when its failure cannot be recorded', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, new FlyUpdateApiError(422, 'Fly Machines API POST machine m-123 failed with HTTP 422: invalid config'), { applied: false });
    failWritesAfter(h, 1);
    await rejectsWith(createFlySelfUpdate(h.deps).rollback(), 'FLY_API_FAILED');
    assert.deepEqual(h.events, ['guard', 'switch', 'guard-destroyed']);
  });
  test('a prepared rollback whose outcome stays unknown keeps the guard that watches it when the note cannot be written', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, lostAnswer(), { applied: false });
    failWritesAfter(h, 1);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepareRollback({});
    const { record, guard } = await update.rollback({ operationId: prepared.operationId });
    assert.equal(guard?.machineId, 'guard-1');
    assert.equal(record.phase, 'rolling_back');
    assert.equal(h.store.readRecord()?.phase, 'rolling_back');
    await update.cancel(prepared.operationId);
    assert.deepEqual(h.events, ['guard', 'switch']);
  });

  test('a rollback prepared and started at once keeps its guard too', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, lostAnswer(), { applied: false });
    failWritesAfter(h, 1);
    const { guard } = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(guard?.machineId, 'guard-1');
    assert.deepEqual(h.events, ['guard', 'switch']);
  });
});

describe('Fly self-update: a record that cannot be written before the switch sends nothing', () => {
  test('an update is not switched, and it stays prepared for a retry', async () => {
    const h = harness();
    const write = h.store.writeRecord.bind(h.store);
    let full = true;
    h.store.writeRecord = record => {
      if (full) throw new Error('ENOSPC: no space left on device');
      write(record);
    };
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    await assert.rejects(update.start({ operationId: prepared.operationId }), /ENOSPC/);
    assert.deepEqual(h.events, ['guard'], 'nothing was sent: the guard is kept for a retry');
    assert.equal(h.updates.length, 0);
    full = false;
    await update.start({ operationId: prepared.operationId });
    assert.deepEqual(h.events, ['guard', 'switch'], 'retried at once with the same guard, without RESTART_IN_PROGRESS');
  });

  test('a rollback is not switched and its guard is removed', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failWritesAfter(h, 0);
    await assert.rejects(createFlySelfUpdate(h.deps).rollback(), /ENOSPC/);
    assert.deepEqual(h.events, ['guard', 'guard-destroyed']);
    assert.equal(h.updates.length, 0);
  });
});
