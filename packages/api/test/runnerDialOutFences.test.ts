import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RunnerFenceQueue } from '@propr/core';
import { eventually } from '../../cli/src/runner/testing/testInstance.js';
import {
    directory, enrolledRunner, fenced, fences, installDialOutHarness, rawSession, service, startApi, watches
} from './runnerDialOutHarness.js';

installDialOutHarness();

/** A promise to wait on, and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
    let open!: () => void;
    const wait = new Promise<void>(resolve => { open = resolve; });
    return { wait, open };
}

// The fence owed to a disconnected runner: kept until it is durably scheduled, and never carried out over a reconnect.
describe('dial-out runner fences', () => {
    test('a fence that cannot be scheduled at teardown keeps the session watch, and a sweep schedules and carries it out', async () => {
        let failures = 1;
        const flaky: RunnerFenceQueue = {
            ...fences,
            schedule: async (runnerId, dueAt) => {
                if (failures-- > 0) throw new Error('Redis connection lost');
                await fences.schedule(runnerId, dueAt);
            },
        };
        const api = await startApi({ fences: flaky, leaseWindowMs: 1_000, fenceSweepMs: 60_000 });
        const joined = await enrolledRunner(api);
        const { client, socket } = await rawSession(api.url, joined);
        await eventually(() => watches.entries.has('laptop'), 5_000, 'the session watch');
        client.end();
        socket.terminate();
        await eventually(async () => (await service.getRunner('laptop'))?.connectedAt === null, 5_000, 'marked disconnected');
        await eventually(() => (watches.entries.get('laptop') ?? Infinity) <= Date.now(), 5_000, 'the watch made due');
        assert.equal(fences.entries.has('laptop'), false, 'the schedule failed');

        // The next watch sweep finds no session and schedules the fence; the watch goes only then.
        let offset = 0;
        const sweeper = await startApi({ fences: flaky, now: () => Date.now() + offset, leaseWindowMs: 1_000, fenceSweepMs: 60_000 });
        assert.deepEqual(await sweeper.hub.sweepWatches(), ['laptop']);
        assert.ok(fences.entries.has('laptop'));
        assert.equal(watches.entries.has('laptop'), false);
        offset += 1_000;
        assert.deepEqual(await sweeper.hub.sweepFences(), ['laptop']);
        assert.deepEqual(fenced, ['laptop']);
    });

    test('a sweep that read a due fence before the runner reconnected does not fence it', async () => {
        const api = await startApi({ leaseWindowMs: 1_000, fenceSweepMs: 60_000 });
        const joined = await enrolledRunner(api);
        const first = await rawSession(api.url, joined);
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session');
        first.client.end();
        first.socket.terminate();
        await eventually(() => fences.entries.has('laptop'), 5_000, 'the fence owed to the disconnect');

        // Another API process reads the due fence, then stalls before acting on it.
        const read = gate();
        const stalled = gate();
        const stale: RunnerFenceQueue = { ...fences, due: async now => { const due = await fences.due(now); read.open(); await stalled.wait; return due; } };
        const sweeper = await startApi({ fences: stale, now: () => Date.now() + 1_000, fenceSweepMs: 60_000 });
        const sweep = sweeper.hub.sweepFences();
        await read.wait;

        // The runner reconnects meanwhile: its announcement cancels the fence and records the session.
        await rawSession(api.url, joined);
        await eventually(async () => Boolean(await directory.lookup('laptop')), 5_000, 'the new session record');
        assert.equal(fences.entries.has('laptop'), false);
        stalled.open();
        assert.deepEqual(await sweep, []);
        assert.deepEqual(fenced, []);
        assert.ok((await service.getRunner('laptop'))?.connectedAt);
    });

    test('a runner reconnecting while a sweep carries out its fence waits for it before its session is used', async () => {
        const api = await startApi({ leaseWindowMs: 1_000, fenceSweepMs: 60_000 });
        const joined = await enrolledRunner(api);
        const first = await rawSession(api.url, joined);
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session');
        first.client.end();
        first.socket.terminate();
        await eventually(() => fences.entries.has('laptop'), 5_000, 'the fence owed to the disconnect');

        // Another API process claims the due fence and is in the middle of fencing the holders.
        const entered = gate();
        const fencing = gate();
        const sweeper = await startApi({
            now: () => Date.now() + 1_000, fenceSweepMs: 60_000,
            fenceHolders: async runnerId => { entered.open(); await fencing.wait; fenced.push(runnerId); return 1; },
        });
        const sweep = sweeper.hub.sweepFences();
        await entered.wait;

        // The runner reconnects: the session is held, but neither published nor usable until the fence is done.
        const second = await rawSession(api.url, joined);
        second.client.on('tcp connection', (_info, accept) => { accept().end(); });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the new session');
        let settled = false;
        const opening = api.hub.openStream('laptop').then(channel => { channel.close(); return true; }).finally(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(await directory.lookup('laptop'), null, 'not published while its fence is carried out');
        assert.equal(settled, false, 'no channel opens while its fence is carried out');
        assert.ok(fences.entries.has('laptop'), 'a claimed fence cannot be cancelled');

        fencing.open();
        assert.deepEqual(await sweep, ['laptop']);
        assert.deepEqual(fenced, ['laptop']);
        // Then the session is announced and opens channels; the work it admits from now on is not fenced.
        await eventually(async () => Boolean(await directory.lookup('laptop')), 5_000, 'the new session record');
        assert.equal(await opening, true, 'the channel opens once the fence is done');
        assert.equal(fences.entries.has('laptop'), false);
        assert.ok((await service.getRunner('laptop'))?.connectedAt);
    });
});
