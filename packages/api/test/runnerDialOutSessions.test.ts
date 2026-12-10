import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { RemoteRunnerService, RUNNER_SESSION_RECORD_TTL_MS, setRunnerRevocationPublisher, type RunnerFenceSchedule } from '@propr/core';
import { DialOutRefusedError } from '../../cli/src/runner/dialOut.js';
import { eventually } from '../../cli/src/runner/testing/testInstance.js';
import { admin } from './runnerTestHelpers.js';
import {
    cleanups, database, dialOut, directory, enrolledRunner, fenced, fences, installDialOutHarness, rawSession,
    secretEnvironment, service, startApi, watches
} from './runnerDialOutHarness.js';

installDialOutHarness();

// Runner sessions across API processes: revocations, obsolete and lost sessions, and their records.
describe('dial-out runner sessions across API processes', () => {
    test('a runner revoked through another API process loses its session here: no new channel opens, and the next refresh closes it', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const connector = dialOut(api, joined);
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        // The revocation reaches another API process, whose registry holds no connection of this runner.
        const elsewhere = new RemoteRunnerService({ database, environment: secretEnvironment, closeConnections: async () => 0, fenceHolders: async () => 0 });
        assert.equal((await elsewhere.revokeRunner(admin, 'laptop')).closedConnections, 0);
        // A worker asking this process for a channel is refused at once, and the session goes with it.
        await assert.rejects(api.hub.openStream('laptop'), /revoked/);
        await assert.rejects(running, DialOutRefusedError);
        await eventually(() => !api.hub.hasSession('laptop'), 5_000, 'the session to close');
    });

    test('a revoked runner whose session opens no channel is closed on the next record refresh', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const connector = dialOut(api, joined);
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        const elsewhere = new RemoteRunnerService({ database, environment: secretEnvironment, closeConnections: async () => 0, fenceHolders: async () => 0 });
        await elsewhere.revokeRunner(admin, 'laptop');
        assert.equal(api.hub.hasSession('laptop'), true, 'no notice reached this process');
        await api.hub.refreshRecords();
        await assert.rejects(running, DialOutRefusedError);
        await eventually(() => !api.hub.hasSession('laptop'), 5_000, 'the session to close');
    });

    test('a revocation is published to the other API processes', async () => {
        const published: Array<{ runnerId: string; reason: string }> = [];
        setRunnerRevocationPublisher(async (runnerId, reason) => { published.push({ runnerId, reason }); });
        cleanups.push(() => setRunnerRevocationPublisher(undefined));
        await service.createRunner(admin, { name: 'Runner laptop', id: 'laptop' });
        await service.revokeRunner(admin, 'laptop');
        assert.deepEqual(published, [{ runnerId: 'laptop', reason: 'Runner revoked' }]);
    });

    test('an obsolete session in another API process closes instead of reclaiming the record of the newer one', async () => {
        const first = await startApi();
        const second = await startApi();
        const joined = await enrolledRunner(first);
        await rawSession(first.url, joined);
        await eventually(async () => (await directory.lookup('laptop'))?.url === first.url, 5_000, 'the first session record');
        // The runner's newer session lands on the other process, which takes the record.
        await rawSession(second.url, joined);
        await eventually(async () => (await directory.lookup('laptop'))?.url === second.url, 5_000, 'the newer session record');
        const newer = (await directory.lookup('laptop'))!.sessionId;

        await first.hub.refreshRecords();
        await eventually(() => !first.hub.hasSession('laptop'), 5_000, 'the obsolete session to close');
        const record = await directory.lookup('laptop');
        assert.equal(record?.sessionId, newer, 'the newer session keeps its record');
        assert.equal(record?.url, second.url);
        // The obsolete session's end is not a disconnect: the runner is still connected through the newer one.
        assert.ok((await service.getRunner('laptop'))?.connectedAt);
        assert.equal(fences.entries.has('laptop'), false);

        // A record that is gone (Redis restarted) is written again by its own session.
        directory.records.delete('laptop');
        await second.hub.refreshRecords();
        assert.equal((await directory.lookup('laptop'))?.sessionId, newer);
        assert.equal(second.hub.hasSession('laptop'), true);
    });

    test('a session that ends while it is being announced is not published as connected', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        // Cancelling the pending fence (the announcement's first step) waits until the session has ended.
        const gated: RunnerFenceSchedule = { ...fences, cancel: async runnerId => { await gate; await fences.cancel(runnerId); } };
        const api = await startApi({ fences: gated });
        const joined = await enrolledRunner(api);
        const { client, socket } = await rawSession(api.url, joined);
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session');
        client.end();
        socket.terminate();
        await eventually(() => !api.hub.hasSession('laptop'), 5_000, 'the session to end');
        release();

        await eventually(() => fences.entries.has('laptop'), 5_000, 'the fence owed to the disconnect');
        assert.equal(await directory.lookup('laptop'), null, 'no record of the ended session');
        const runner = await service.getRunner('laptop');
        assert.equal(runner?.connectedAt, null);
        assert.ok(runner?.disconnectedAt);
    });

    test('a runner whose API process died without ending its session is marked disconnected and fenced by another process', async () => {
        const crashed = await startApi({ fenceSweepMs: 60_000 });
        const joined = await enrolledRunner(crashed);
        await rawSession(crashed.url, joined);
        await eventually(async () => Boolean((await service.getRunner('laptop'))?.connectedAt) && watches.entries.has('laptop'), 5_000, 'the session and its watch');
        // The process dies: it stops refreshing, and its record expires with it (nothing ends the session).
        directory.records.delete('laptop');

        // A surviving process, once the record's lifetime has passed.
        let offset = RUNNER_SESSION_RECORD_TTL_MS + 1;
        const survivor = await startApi({ now: () => Date.now() + offset, leaseWindowMs: 1_000, fenceSweepMs: 60_000 });
        assert.deepEqual(await survivor.hub.sweepWatches(), ['laptop']);
        const runner = await service.getRunner('laptop');
        assert.equal(runner?.connectedAt, null);
        assert.ok(runner?.disconnectedAt);
        assert.equal(watches.entries.has('laptop'), false);
        // Its holders stay for the lease window, then they are fenced.
        assert.deepEqual(await survivor.hub.sweepFences(), []);
        offset += 1_000;
        assert.deepEqual(await survivor.hub.sweepFences(), ['laptop']);
        assert.deepEqual(fenced, ['laptop']);
    });

    test('a live session\'s watch is kept while its holder still records it', async () => {
        const api = await startApi({ fenceSweepMs: 60_000 });
        const joined = await enrolledRunner(api);
        await rawSession(api.url, joined);
        await eventually(() => watches.entries.has('laptop'), 5_000, 'the watch');
        const other = await startApi({ now: () => Date.now() + RUNNER_SESSION_RECORD_TTL_MS + 1, fenceSweepMs: 60_000 });
        assert.deepEqual(await other.hub.sweepWatches(), []);
        assert.ok((await service.getRunner('laptop'))?.connectedAt);
        assert.ok(watches.entries.has('laptop'));
    });
});
