import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db, emptyIdleSignals } from '@propr/core';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FlyUpdateApiError,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
  type IdleShutdownStatus,
} from '@propr/shared';
import { createRestartGate, type RestartGateDeps, type RestartHold } from '../services/proprUpdate/restartGate.js';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { createRollbackGuard, hashRollbackKey, type RollbackGuardConfig } from '../services/proprUpdate/rollbackGuard.js';
import { asRead, harness, prepareAndStart, rejectsWith, type Harness } from './proprUpdateTestHelpers.js';

// Importing @propr/core opens its database connection.
after(async () => { await db.destroy(); });

const FROM = 'docker.io/propr/app:0.9.4';
const TO = 'docker.io/propr/app:0.10.0';

function idleStatus(): IdleShutdownStatus {
  return {
    enabled: false, afterMs: 900000, source: 'default', idle: true, idleSince: null, shutdownAt: null,
    blockers: [], nextDueAt: null, checkedAt: new Date().toISOString(), lastShutdown: null, lastWake: null,
  };
}

/** A gate over two stub queues whose daemon status read can be slowed down or made to run past the lease. */
function slowGate(options: { leaseMs: number; onDaemonStatus?: () => Promise<void>; now?: () => number }) {
  const paused = new Map([['agent', false], ['webhooks', false]]);
  let stored: string | null = null;
  const deps: RestartGateDeps = {
    queues: {
      names: async () => [...paused.keys()],
      isPaused: async name => paused.get(name) ?? false,
      pause: async name => { paused.set(name, true); },
      resume: async name => { paused.set(name, false); },
    },
    store: {
      read: async () => stored,
      write: async value => { stored = value; },
      clear: async () => { stored = null; },
    },
    collectLive: async () => emptyIdleSignals(),
    readDaemonStatus: async () => { await options.onDaemonStatus?.(); return idleStatus(); },
    leaseMs: options.leaseMs,
    now: options.now,
    holder: 'm-123',
  };
  return { gate: createRestartGate(deps), pausedQueues: () => [...paused].filter(([, value]) => value).map(([name]) => name), stored: () => stored };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('restart gate: a check never outlasts its hold', () => {
  test('a check still running at half the lease is abandoned: the hold is still in place and running work is unknown', async () => {
    // As reported: the daemon status read takes longer than the lease.
    const g = slowGate({ leaseMs: 400, onDaemonStatus: () => sleep(1_000) });
    const hold = await g.gate.hold();
    assert.equal(hold.held, true);
    assert.equal(hold.work.blockers, null, 'unknown, so the restart needs confirming');
    assert.ok(hold.remainingMs() > 0 && (hold.expiresAt as number) > Date.now(), 'returned before its lease lapsed');
    assert.deepEqual(g.pausedQueues(), ['agent', 'webhooks'], 'new work is still held back');
    assert.notEqual(g.stored(), null);
    await hold.release();
    assert.deepEqual(g.pausedQueues(), []);
  });

  test('the update does not switch on such a check without confirmation, and lets held work start again', async () => {
    const h = harness();
    const g = slowGate({ leaseMs: 400, onDaemonStatus: () => sleep(1_000) });
    h.deps.gate = g.gate;
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'RUNNING_WORK');
    assert.equal(h.updates.length, 0);
    assert.deepEqual(g.pausedQueues(), []);
  });

  test('a hold whose lease lapsed while running work was read is not returned as held', async () => {
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    let stalled = false;
    // The first read returns, but only after the lease (the event loop stalled, or the clock moved on).
    const g = slowGate({ leaseMs: 60_000, now: () => clock, onDaemonStatus: async () => { if (!stalled) clock += 61_000; stalled = true; } });
    const hold = await g.gate.hold();
    assert.equal(hold.held, false);
    assert.equal(hold.id, null);
    assert.equal(hold.work.blockers, null, 'its check vouches for nothing');
    assert.equal(hold.remainingMs(), 0);
    assert.deepEqual(g.pausedQueues(), [], 'what it paused is let go');
    assert.equal(g.stored(), null);
    const next = await g.gate.hold();
    assert.equal(next.held, true, 'the lapsed hold does not refuse the next one');
    await next.release();
  });
});

/** A stub hold with `remainingMs` left on it. */
function stubHold(h: Harness, remainingMs: number): RestartHold {
  h.events.push('hold');
  return {
    id: `hold-${h.events.length}`, work: { blockers: [], unreadable: [] }, held: true,
    expiresAt: Date.now() + remainingMs, remainingMs: () => remainingMs, release: async () => { h.events.push('release'); },
  };
}

describe('Fly self-update: the hold must outlast the switch', () => {
  test('a hold with too little time left is taken, and work checked, again before the switch', async () => {
    const h = harness();
    const left = [1_000, 5 * 60_000];
    h.deps.gate.hold = async () => stubHold(h, left.shift() as number);
    await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'hold', 'switch']);
  });

  test('a hold that cannot be kept until the switch needs confirming, like one that could not be taken', async () => {
    const h = harness();
    h.deps.gate.hold = async () => stubHold(h, 1_000);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    const refused = await rejectsWith(update.start({ operationId: prepared.operationId }), 'RUNNING_WORK');
    assert.equal(refused.details.blockers, null);
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'hold', 'release']);
    assert.equal(h.updates.length, 0);

    await update.start({ operationId: prepared.operationId, confirmRunningWork: true });
    assert.equal(h.updates.length, 1);
  });
});

/**
 * Holds with an 80s lease on a test clock, and a Machine read made while a
 * hold is in place (the one that builds the switch) that takes `readMs` of it,
 * one value per such read.
 */
function slowReadAfterHold(h: Harness, readMs: number[]) {
  let clock = 0;
  h.deps.gate.hold = async () => {
    h.events.push('hold');
    const expiresAt = clock + 80_000;
    return {
      id: `hold-${h.events.length}`, work: { blockers: [], unreadable: [] }, held: true,
      expiresAt, remainingMs: () => Math.max(0, expiresAt - clock), release: async () => { h.events.push('release'); },
    };
  };
  const createClient = h.deps.createClient;
  h.deps.createClient = (context, token) => {
    const client = createClient(context, token);
    return {
      ...client,
      getMachine: async () => {
        const read = await client.getMachine();
        if (h.events.at(-1) === 'hold') {
          h.events.push('read');
          clock += readMs.shift() ?? 0;
        }
        return read;
      },
    };
  };
}

describe('Fly self-update: the hold is checked again after the Machine read that builds the switch (F38)', () => {
  const owing = () => ({ id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } });

  test('an update whose hold runs short during that read takes it, checks work and reads the Machine again before the switch', async () => {
    const h = harness();
    slowReadAfterHold(h, [29_000, 1_000]);
    await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.deepEqual(h.events, ['guard', 'hold', 'read', 'release', 'hold', 'read', 'switch']);
    assert.equal(h.updates.length, 1);
  });

  test('an update whose hold cannot be kept through that read is refused without confirmation, and switches once confirmed', async () => {
    const h = harness();
    slowReadAfterHold(h, [29_000, 29_000]);
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    const refused = await rejectsWith(update.start({ operationId: prepared.operationId }), 'RUNNING_WORK');
    assert.equal(refused.details.blockers, null);
    assert.deepEqual(h.events, ['guard', 'hold', 'read', 'release', 'hold', 'read', 'release'], 'no switch was sent');
    assert.equal(h.updates.length, 0);
    assert.equal(h.store.readRecord(), null, 'nothing recorded');

    slowReadAfterHold(h, [29_000, 29_000]);
    await update.start({ operationId: prepared.operationId, confirmRunningWork: true });
    assert.equal(h.updates.length, 1);
  });

  test('a rollback whose hold runs short during that read is held and checked again, or refused without confirmation', async () => {
    const h = harness({ machine: owing() });
    h.deps.currentVersion = '0.10.0';
    slowReadAfterHold(h, [29_000, 1_000]);
    await createFlySelfUpdate(h.deps).rollback({});
    assert.deepEqual(h.events.filter(event => event !== 'guard'), ['hold', 'read', 'release', 'hold', 'read', 'switch']);

    const short = harness({ machine: owing() });
    short.deps.currentVersion = '0.10.0';
    slowReadAfterHold(short, [29_000, 29_000]);
    await rejectsWith(createFlySelfUpdate(short.deps).rollback({}), 'RUNNING_WORK');
    assert.equal(short.updates.length, 0);
  });
});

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
  test('a switch Fly applied but whose answer was lost keeps the guard, the hold and the pending record', async () => {
    // As reported: Fly accepted the new config, then the client's timeout fired.
    const h = harness();
    failingSwitch(h, lostAnswer(), { applied: true });
    const started = await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.equal(started.guard?.machineId, 'guard-1', 'the page can still roll back an image that never comes up');
    assert.deepEqual(h.events, ['guard', 'hold', 'switch'], 'neither the hold nor the guard is let go');
    assert.equal(started.record.phase, 'restarting');
    assert.equal(h.store.readRecord()?.phase, 'restarting');
    // The process that boots on the new image confirms it.
    assert.equal(reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.10.0' })?.phase, 'completed');
  });

  test('a switch whose outcome stays unknown keeps the guard, the hold and the pending record, and says so', async () => {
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
      assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
      assert.equal(h.store.readRecord()?.phase, 'restarting', 'a later boot on the new image still completes it');
      assert.match(started.record.message ?? '', /Fly did not confirm the switch .*may still restart on docker\.io\/propr\/app:0\.10\.0/);
    }
  });

  test('a switch Fly refused is still recorded as failed, lets held work start again and removes the guard', async () => {
    const h = harness();
    failingSwitch(h, new FlyUpdateApiError(422, 'Fly Machines API POST machine m-123 failed with HTTP 422: invalid config'), { applied: false });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'FLY_API_FAILED');
    assert.deepEqual(h.events, ['guard', 'hold', 'switch', 'release', 'guard-destroyed']);
    assert.equal(h.store.readRecord()?.phase, 'failed');
  });

  test('a rollback Fly applied but whose answer was lost keeps its hold and pending record', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, lostAnswer(), { applied: true });
    const { record, guard } = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(record.phase, 'rolling_back');
    // The guard watching it stays: the rollback may well be under way.
    assert.equal(guard?.machineId, 'guard-1');
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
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
    assert.deepEqual(h.events, ['guard', 'hold', 'switch'], 'neither the hold nor the guard is let go');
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
    await assert.rejects(prepareAndStart(createFlySelfUpdate(h.deps), {}), /ENOSPC/);
    assert.ok(h.events.includes('guard-destroyed'), 'Fly refused it: the Machine keeps its image');
    assert.deepEqual(h.events, ['guard', 'hold', 'switch', 'release', 'guard-destroyed'], 'held work starts again');
  });

  test('a refused rollback lets held work start again when its failure cannot be recorded', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, new FlyUpdateApiError(422, 'Fly Machines API POST machine m-123 failed with HTTP 422: invalid config'), { applied: false });
    failWritesAfter(h, 1);
    await assert.rejects(createFlySelfUpdate(h.deps).rollback(), /ENOSPC/);
    assert.deepEqual(h.events, ['guard', 'hold', 'switch', 'release', 'guard-destroyed']);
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
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
  });

  test('a rollback prepared and started at once keeps its guard too', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failingSwitch(h, lostAnswer(), { applied: false });
    failWritesAfter(h, 1);
    const { guard } = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(guard?.machineId, 'guard-1');
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
  });
});

describe('Fly self-update: a record that cannot be written before the switch lets held work start again', () => {
  test('an update is not switched, its hold is released, and it stays prepared for a retry', async () => {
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
    assert.deepEqual(h.events, ['guard', 'hold', 'release'], 'nothing was sent: the hold is let go, the guard kept for a retry');
    assert.equal(h.updates.length, 0);
    full = false;
    await update.start({ operationId: prepared.operationId });
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'hold', 'switch'], 'retried at once, without RESTART_IN_PROGRESS');
  });

  test('a rollback is not switched and its hold is released', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } } });
    failWritesAfter(h, 0);
    await assert.rejects(createFlySelfUpdate(h.deps).rollback(), /ENOSPC/);
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'guard-destroyed']);
    assert.equal(h.updates.length, 0);
  });
});
