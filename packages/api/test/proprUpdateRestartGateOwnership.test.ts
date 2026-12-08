import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import type { Request, Response } from 'express';
import { db, emptyIdleSignals } from '@propr/core';
import type { IdleShutdownStatus } from '@propr/shared';
import { RestartHoldActiveError, createRestartGate, type RestartGateDeps } from '../services/proprUpdate/restartGate.js';
import { createFlySelfUpdate } from '../services/proprUpdate/flySelfUpdate.js';
import { createProprUpdateRoutes } from '../routes/proprUpdateRoutes.js';
import { harness, rejectsWith } from './proprUpdateTestHelpers.js';

// Importing @propr/core opens its database connection.
after(async () => { await db.destroy(); });

const NOW = Date.parse('2026-12-07T12:00:00.000Z');

function idleStatus(): IdleShutdownStatus {
  return {
    enabled: false, afterMs: 900000, source: 'default', idle: true, idleSince: null, shutdownAt: null,
    blockers: [], nextDueAt: null, checkedAt: new Date(NOW - 10_000).toISOString(), lastShutdown: null, lastWake: null,
  };
}

/** A gate over stub queues whose resume can be made to fail, with a hook into the daemon status read. */
function gateHarness(options: { queues?: string[]; retryMs?: number; leaseMs?: number; onDaemonStatus?: () => Promise<void> } = {}) {
  const paused = new Map((options.queues ?? ['agent', 'webhooks']).map(name => [name, false]));
  const failResume = new Set<string>();
  let stored: string | null = null;
  const deps: RestartGateDeps = {
    queues: {
      names: async () => [...paused.keys()],
      isPaused: async name => paused.get(name) ?? false,
      pause: async name => { paused.set(name, true); },
      resume: async name => {
        if (failResume.has(name)) throw new Error('Redis went away');
        paused.set(name, false);
      },
    },
    store: {
      read: async () => stored,
      write: async value => { stored = value; },
      clear: async () => { stored = null; },
    },
    collectLive: async () => emptyIdleSignals(),
    readDaemonStatus: async () => { await options.onDaemonStatus?.(); return idleStatus(); },
    now: () => NOW,
    holder: 'm-123',
    leaseMs: options.leaseMs,
    retryMs: options.retryMs ?? 60_000,
  };
  return {
    deps,
    failResume,
    pausedQueues: () => [...paused].filter(([, value]) => value).map(([name]) => name),
    storedQueues: () => (stored ? (JSON.parse(stored) as { queues: string[] }).queues : null),
    setStored: (value: string | null) => { stored = value; },
    setPaused: (name: string, value: boolean) => { paused.set(name, value); },
  };
}

describe('restart gate: a failed resume stays owed', () => {
  test('a release whose resume fails keeps the queue recorded, and a later release resumes it', async () => {
    const g = gateHarness();
    const gate = createRestartGate(g.deps);
    const hold = await gate.hold();
    g.failResume.add('agent');
    await hold.release();
    assert.deepEqual(g.pausedQueues(), ['agent']);
    assert.deepEqual(g.storedQueues(), ['agent'], 'the obligation is kept in the store, not cleared');

    g.failResume.clear();
    await hold.release();
    assert.deepEqual(g.pausedQueues(), []);
    assert.equal(g.storedQueues(), null, 'cleared only once every queue resumed');
  });

  test('the owed resume is retried on its own', async () => {
    const g = gateHarness({ retryMs: 10 });
    const gate = createRestartGate(g.deps);
    const hold = await gate.hold();
    g.failResume.add('agent');
    await hold.release();
    g.failResume.clear();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(g.pausedQueues(), []);
    assert.equal(g.storedQueues(), null);
  });

  test('a later hold takes over a queue still owed a resume, and resumes it on release', async () => {
    const g = gateHarness();
    const gate = createRestartGate(g.deps);
    const first = await gate.hold();
    g.failResume.add('agent');
    await first.release();
    g.failResume.clear();

    const second = await gate.hold();
    assert.deepEqual(g.storedQueues()?.sort(), ['agent', 'webhooks']);
    await second.release();
    assert.deepEqual(g.pausedQueues(), []);
    assert.equal(g.storedQueues(), null);
  });

  test('a queue an earlier record names but that runs again is still paused by the new hold', async () => {
    const g = gateHarness();
    // The resume succeeded but clearing the record did not.
    g.setStored(JSON.stringify({ holder: 'm-123', heldAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW).toISOString(), queues: ['agent'] }));
    const hold = await createRestartGate(g.deps).hold();
    assert.deepEqual(g.pausedQueues().sort(), ['agent', 'webhooks']);
    await hold.release();
    assert.deepEqual(g.pausedQueues(), []);
  });

  test('a hold that cannot be taken keeps what it could not resume', async () => {
    const g = gateHarness();
    g.deps.queues.pause = async name => {
      if (name === 'webhooks') throw new Error('Redis went away');
      g.setPaused(name, true);
    };
    g.failResume.add('agent');
    const hold = await createRestartGate(g.deps).hold();
    assert.equal(hold.held, false);
    assert.deepEqual(g.pausedQueues(), ['agent']);
    assert.deepEqual(g.storedQueues(), ['agent']);
  });

  test('boot recovery reports what it could not resume and keeps it recorded', async () => {
    const g = gateHarness();
    g.setPaused('agent', true);
    g.setStored(JSON.stringify({ holder: 'h', heldAt: new Date(NOW - 600_000).toISOString(), expiresAt: new Date(NOW - 300_000).toISOString(), queues: ['agent'] }));
    g.failResume.add('agent');
    const gate = createRestartGate(g.deps);
    assert.deepEqual(await gate.releaseLeftoverHold(), { resumed: [], pending: ['agent'] });
    assert.deepEqual(g.pausedQueues(), ['agent']);
    assert.deepEqual(g.storedQueues(), ['agent']);

    g.failResume.clear();
    assert.deepEqual(await gate.releaseLeftoverHold(), { resumed: ['agent'], pending: [] });
    assert.deepEqual(g.pausedQueues(), []);
    assert.equal(g.storedQueues(), null);
  });
});

describe('restart gate: one hold at a time, released only by its owner', () => {
  test('a competing hold during the first one\'s check is refused and resumes nothing', async () => {
    let competing: Promise<unknown> | null = null;
    const g = gateHarness({
      onDaemonStatus: async () => {
        // Request B (the restart-hold endpoint) arrives while A reads the daemon status.
        competing ??= gate.hold().then(() => 'held', (error: unknown) => error);
        await new Promise(resolve => setImmediate(resolve));
      },
    });
    const gate = createRestartGate(g.deps);
    const a = await gate.hold();
    assert.equal(a.held, true);
    assert.deepEqual(a.work.blockers, []);
    assert.ok((await competing) instanceof RestartHoldActiveError);
    assert.deepEqual(g.pausedQueues().sort(), ['agent', 'webhooks'], 'A\'s queues stay paused through its switch');
    await a.release();
    assert.deepEqual(g.pausedQueues(), []);
  });

  test('concurrent acquisitions: one is held, the other refused', async () => {
    const g = gateHarness();
    const gate = createRestartGate(g.deps);
    const results = await Promise.allSettled([gate.hold(), gate.hold()]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const refused = results.find(result => result.status === 'rejected');
    assert.ok(refused?.status === 'rejected' && refused.reason instanceof RestartHoldActiveError);
  });

  test('an earlier hold\'s release leaves a later hold in place', async () => {
    const g = gateHarness({ leaseMs: 20 });
    const gate = createRestartGate(g.deps);
    const first = await gate.hold();
    await new Promise(resolve => setTimeout(resolve, 50)); // its lease lapsed
    const second = await gate.hold();
    await first.release();
    await gate.release(first.id as string);
    assert.deepEqual(g.pausedQueues().sort(), ['agent', 'webhooks']);
    assert.notEqual(g.storedQueues(), null);
    await second.release();
    assert.deepEqual(g.pausedQueues(), []);
  });

  test('another process\'s live hold in the store is refused', async () => {
    const g = gateHarness();
    g.setStored(JSON.stringify({ holder: 'other-host', heldAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(), queues: ['agent'] }));
    g.setPaused('agent', true);
    await assert.rejects(createRestartGate(g.deps).hold(), RestartHoldActiveError);
    assert.deepEqual(g.pausedQueues(), ['agent']);
    assert.deepEqual(g.storedQueues(), ['agent']);
  });

  test('an update during another update\'s hold is refused before it switches', async () => {
    const h = harness();
    h.deps.gate.hold = async () => { h.events.push('hold'); throw new RestartHoldActiveError(null); };
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    await rejectsWith(update.start({ operationId: prepared.operationId }), 'RESTART_IN_PROGRESS');
    // Not switched, and still prepared for a retry once the other restart is over.
    assert.deepEqual(h.events, ['guard', 'hold']);
    await update.cancel(prepared.operationId);
    assert.deepEqual(h.events, ['guard', 'hold', 'guard-destroyed']);
  });

  test('the routes return the hold id, refuse a competing hold, and release only the named hold', async () => {
    const h = harness();
    const g = gateHarness();
    const gate = createRestartGate(g.deps);
    const routes = createProprUpdateRoutes({ releases: h.deps.releases as never, fly: createFlySelfUpdate(h.deps), gate });
    const res = () => {
      const out = { statusCode: 200, body: {} as Record<string, unknown> };
      return Object.assign(out, {
        status(code: number) { out.statusCode = code; return this; },
        type() { return this; },
        set() { return this; },
        json(body: Record<string, unknown>) { out.body = body; return this; },
      }) as unknown as Response & typeof out;
    };
    const taken = res();
    await routes.holdRestart({ body: {} } as Request, taken);
    assert.equal(typeof taken.body.holdId, 'string');
    const competing = res();
    await routes.holdRestart({ body: {} } as Request, competing);
    assert.equal(competing.statusCode, 409);
    assert.equal(competing.body.code, 'RESTART_IN_PROGRESS');

    const unnamed = res();
    await routes.releaseRestartHold({ query: {} } as unknown as Request, unnamed);
    assert.equal(unnamed.statusCode, 400);
    await routes.releaseRestartHold({ query: { holdId: 'someone-else' } } as unknown as Request, res());
    assert.deepEqual(g.pausedQueues().sort(), ['agent', 'webhooks']);
    await routes.releaseRestartHold({ query: { holdId: taken.body.holdId } } as unknown as Request, res());
    assert.deepEqual(g.pausedQueues(), []);
  });
});
