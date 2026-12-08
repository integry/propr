import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db, emptyIdleSignals, type IdleSignals } from '@propr/core';
import { FLY_PREVIOUS_IMAGE_METADATA_KEY, FlyUpdateApiError, type IdleShutdownStatus } from '@propr/shared';
import { RestartHoldUnreadableError, createRestartGate, type RestartGateDeps } from '../services/proprUpdate/restartGate.js';
import { createFlySelfUpdate } from '../services/proprUpdate/flySelfUpdate.js';
import { harness, prepareAndStart, rejectsWith } from './proprUpdateTestHelpers.js';

// Importing @propr/core opens its database connection.
after(async () => { await db.destroy(); });

const NOW = Date.parse('2026-12-07T12:00:00.000Z');

function daemonStatus(blockers: IdleShutdownStatus['blockers'], checkedAt = new Date(NOW - 10_000).toISOString()): IdleShutdownStatus {
  return {
    enabled: false, afterMs: 900000, source: 'default', idle: blockers.length === 0, idleSince: null, shutdownAt: null,
    blockers, nextDueAt: null, checkedAt, lastShutdown: null, lastWake: null,
  };
}

function gateHarness(options: {
  queues?: Record<string, boolean>;
  live?: () => Partial<IdleSignals>;
  status?: IdleShutdownStatus | null;
  holder?: string;
  failPause?: string;
  leaseMs?: number;
} = {}) {
  const paused = new Map(Object.entries(options.queues ?? { 'github-issue-processor': false, 'agent-runtime-build': false }));
  const events: string[] = [];
  let stored: string | null = null;
  const deps: RestartGateDeps = {
    queues: {
      names: async () => [...paused.keys()],
      isPaused: async name => paused.get(name) ?? false,
      pause: async name => {
        if (name === options.failPause) throw new Error('Redis went away');
        events.push(`pause:${name}`);
        paused.set(name, true);
      },
      resume: async name => { events.push(`resume:${name}`); paused.set(name, false); },
    },
    store: {
      read: async () => stored,
      write: async value => { stored = value; },
      clear: async () => { stored = null; },
    },
    collectLive: async () => {
      events.push('collect');
      return { ...emptyIdleSignals(), ...options.live?.() };
    },
    readDaemonStatus: async () => (options.status === undefined ? daemonStatus([]) : options.status),
    now: () => NOW,
    holder: options.holder ?? 'm-123',
    leaseMs: options.leaseMs,
  };
  return { deps, paused, events, stored: () => stored, setStored: (value: string | null) => { stored = value; } };
}

describe('restart gate', () => {
  test('work started after the daemon published an empty status is found by the live check', async () => {
    // The detector's last status says nothing runs; an agent run and a goal started since.
    const g = gateHarness({ status: daemonStatus([]), live: () => ({ activeAgentRuns: 1, runningGoals: 1 }) });
    const hold = await createRestartGate(g.deps).hold();
    assert.deepEqual(hold.work.blockers?.map(blocker => blocker.signal), ['agent_runs', 'goals']);
    await hold.release();
  });

  test('new work is held back before the check, and a release lets it start again', async () => {
    const g = gateHarness({ queues: { tasks: false, builds: false, 'already-paused': true } });
    const gate = createRestartGate(g.deps);
    const hold = await gate.hold();
    assert.equal(hold.held, true);
    assert.deepEqual(g.events, ['pause:tasks', 'pause:builds', 'collect'], 'every queue is paused before work is read');
    assert.deepEqual(JSON.parse(g.stored() as string).queues, ['tasks', 'builds']);
    await hold.release();
    await hold.release();
    // Only the queues the hold paused resume; one paused before stays paused.
    assert.deepEqual(g.events.slice(3), ['resume:tasks', 'resume:builds']);
    assert.equal(g.paused.get('already-paused'), true);
    assert.equal(g.stored(), null);
  });

  test('a stale daemon status leaves running work unknown', async () => {
    const g = gateHarness({ status: daemonStatus([], new Date(NOW - 5 * 60_000).toISOString()) });
    const hold = await createRestartGate(g.deps).hold();
    assert.equal(hold.work.blockers, null);
    await hold.release();
  });

  test('daemon-only signals come from its status; queues and database work from the live read', async () => {
    const g = gateHarness({
      status: daemonStatus([
        { signal: 'connect_deliveries', detail: '1 Connect delivery being processed' },
        // Stale for what is read live: neither counts.
        { signal: 'agent_runs', detail: '3 active agent runs' },
        { signal: 'unavailable', detail: 'could not read database work' },
      ]),
      live: () => ({ queues: [{ name: 'tasks', waiting: 0, active: 1, prioritized: 0, waitingChildren: 0, paused: 0 }] }),
    });
    const hold = await createRestartGate(g.deps).hold();
    assert.deepEqual(hold.work.blockers?.map(blocker => blocker.detail), ['tasks: 1 active', '1 Connect delivery being processed']);
    assert.deepEqual(hold.work.unreadable, []);
    await hold.release();
  });

  test('a hold that cannot be taken resumes what it paused and leaves running work unknown', async () => {
    const g = gateHarness({ queues: { tasks: false, builds: false }, failPause: 'builds' });
    const hold = await createRestartGate(g.deps).hold();
    assert.equal(hold.held, false);
    assert.equal(hold.work.blockers, null);
    assert.equal(g.paused.get('tasks'), false);
    assert.equal(g.stored(), null);
  });

  test('the hold lapses after its lease when no restart follows', async () => {
    const g = gateHarness({ queues: { tasks: false }, leaseMs: 20 });
    await createRestartGate(g.deps).hold();
    assert.equal(g.paused.get('tasks'), true);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(g.paused.get('tasks'), false);
    assert.equal(g.stored(), null);
  });

  test('the process that boots after the restart resumes the held queues', async () => {
    const g = gateHarness({ queues: { tasks: true } });
    g.setStored(JSON.stringify({ holder: 'm-123', heldAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(), queues: ['tasks'] }));
    assert.deepEqual(await createRestartGate(g.deps).releaseLeftoverHold(), { resumed: ['tasks'], pending: [] });
    assert.equal(g.paused.get('tasks'), false);
    assert.equal(g.stored(), null);

    // Another live API process's hold is left to it.
    const other = gateHarness({ queues: { tasks: true } });
    other.setStored(JSON.stringify({ holder: 'other-host', heldAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(), queues: ['tasks'] }));
    assert.deepEqual(await createRestartGate(other.deps).releaseLeftoverHold(), { resumed: [], pending: [] });
    assert.equal(other.paused.get('tasks'), true);
  });

  test('a boot read that fails is not taken for an absent hold: it is retried until the held queues resume', async () => {
    const g = gateHarness({ queues: { tasks: true, builds: true } });
    g.setStored(JSON.stringify({ holder: 'm-123', heldAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(), queues: ['tasks', 'builds'] }));
    const read = g.deps.store.read;
    let failures = 2;
    g.deps.store.read = async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('Redis is loading the dataset in memory');
      }
      return read();
    };
    const gate = createRestartGate({ ...g.deps, retryMs: 5 });
    // Startup learns that the hold could not be read, rather than an empty result.
    await assert.rejects(gate.releaseLeftoverHold(), (error: Error) => error instanceof RestartHoldUnreadableError && /Redis is loading/.test(error.message));
    assert.equal(g.paused.get('tasks'), true);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(failures, 0, 'read again after the failure, and again after a second one');
    assert.equal(g.paused.get('tasks'), false);
    assert.equal(g.paused.get('builds'), false);
    assert.equal(g.stored(), null);
  });

  test('a failed boot read leaves a live hold of another API process alone when it is read again', async () => {
    const g = gateHarness({ queues: { tasks: true } });
    g.setStored(JSON.stringify({ holder: 'other-host', heldAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(), queues: ['tasks'] }));
    const read = g.deps.store.read;
    let failed = false;
    g.deps.store.read = async () => {
      if (!failed) {
        failed = true;
        throw new Error('connection reset');
      }
      return read();
    };
    await assert.rejects(createRestartGate({ ...g.deps, retryMs: 5 }).releaseLeftoverHold(), RestartHoldUnreadableError);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(g.paused.get('tasks'), true);
    assert.equal(JSON.parse(g.stored() as string).holder, 'other-host');
  });

  /** The previous process's hold (paused queues), and a store whose first `failures` reads fail. */
  function leftoverWithFailingReads(record: { holder: string; expiresAt: number }, failures: number) {
    const g = gateHarness({ queues: { tasks: true, builds: true } });
    g.setStored(JSON.stringify({ holder: record.holder, heldAt: new Date(NOW - 60_000).toISOString(), expiresAt: new Date(record.expiresAt).toISOString(), queues: ['tasks', 'builds'] }));
    const read = g.deps.store.read;
    let left = failures;
    g.deps.store.read = async () => {
      if (left > 0) {
        left -= 1;
        throw new Error('connection reset');
      }
      return read();
    };
    return g;
  }

  test('a hold whose own read fails after a failed boot read does not clear the leftover hold: its queues resume', async () => {
    // Boot read fails, the acquisition's read fails, the cleanup read after the failed acquisition succeeds.
    const g = leftoverWithFailingReads({ holder: 'm-123', expiresAt: NOW + 60_000 }, 2);
    const gate = createRestartGate({ ...g.deps, retryMs: 60_000 });
    await assert.rejects(gate.releaseLeftoverHold(), RestartHoldUnreadableError);
    const hold = await gate.hold();
    assert.equal(hold.held, false);
    assert.equal(g.paused.get('tasks'), false, 'the leftover hold\'s queues are resumed, not forgotten');
    assert.equal(g.paused.get('builds'), false);
    assert.equal(g.stored(), null, 'cleared only once its queues resumed');
  });

  test('a lapsed leftover hold read only by a failed acquisition\'s cleanup stays recorded while a resume fails', async () => {
    const g = leftoverWithFailingReads({ holder: 'other-host', expiresAt: NOW - 1_000 }, 2);
    let failBuilds = true;
    const resume = g.deps.queues.resume;
    g.deps.queues.resume = async name => {
      if (name === 'builds' && failBuilds) throw new Error('Redis went away');
      await resume(name);
    };
    const gate = createRestartGate({ ...g.deps, retryMs: 5 });
    await assert.rejects(gate.releaseLeftoverHold(), RestartHoldUnreadableError);
    assert.equal((await gate.hold()).held, false);
    assert.equal(g.paused.get('tasks'), false);
    assert.equal(g.paused.get('builds'), true);
    assert.deepEqual(JSON.parse(g.stored() as string).queues, ['builds'], 'the queue still owed a resume stays recorded');

    failBuilds = false;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(g.paused.get('builds'), false, 'retried until it resumes');
    assert.equal(g.stored(), null);
  });
});

describe('Fly self-update holds new work right before the switch', () => {
  test('the update checks work after every other step, immediately before switching', async () => {
    const h = harness();
    await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);
  });

  test('a refusal for running work lets held work start again and keeps the guard for the confirmed retry', async () => {
    const h = harness({ idleStatus: null });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'RUNNING_WORK');
    assert.deepEqual(h.events, ['guard', 'hold', 'release']);
    await update.start({ operationId: prepared.operationId, confirmRunningWork: true });
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'hold', 'switch']);
  });

  test('a refusal the administrator does not confirm is cancelled, which removes the guard', async () => {
    const h = harness({ idleStatus: null });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'RUNNING_WORK');
    await update.cancel(prepared.operationId);
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'guard-destroyed']);
  });

  test('a switch Fly refuses lets held work start again', async () => {
    const h = harness();
    h.deps.createClient = () => ({
      getMachine: async () => structuredClone(h.machine),
      updateMachine: async () => { throw new FlyUpdateApiError(500, 'Fly Machines API POST machine m-123 failed with HTTP 500'); },
    });
    await rejectsWith(prepareAndStart(createFlySelfUpdate(h.deps), {}), 'FLY_API_FAILED');
    assert.deepEqual(h.events, ['guard', 'hold', 'release', 'guard-destroyed']);
  });

  test('a rollback reads work after authorizing, right before switching, and releases on refusal', async () => {
    const machine = { id: 'm-123', config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' } } };
    const busy = harness({ idleStatus: null, machine });
    await rejectsWith(createFlySelfUpdate(busy.deps).rollback(), 'RUNNING_WORK');
    // The guard that would watch the rollback starts before the hold, and goes with the refusal.
    assert.deepEqual(busy.events, ['guard', 'hold', 'release', 'guard-destroyed']);
    // Authorized when the rollback is prepared, and again right before the hold.
    assert.equal(busy.tokensTried.length, 2, 'authorized before the hold');

    const idle = harness({ machine });
    await createFlySelfUpdate(idle.deps).rollback();
    assert.deepEqual(idle.events, ['guard', 'hold', 'switch']);
  });
});
