import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { statSync } from 'node:fs';
import { describe, test } from 'node:test';
import ssh2 from 'ssh2';
import WebSocket, { createWebSocketStream } from 'ws';
import { RUNNER_SESSION_CLOSE, RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, RUNNER_SESSION_SUBPROTOCOL } from '@propr/shared';
import { RunnerNotConnectedError, RunnerProbeUnsupportedError, idleActivity, openRunnerChannel, probeRunnerAgentImage } from '@propr/core';
import { runnerSessionAdvertiseUrl } from '../runnerSessionSetup.js';
import { DialOutConnector, DialOutRefusedError, type DialOutStatus } from '../../cli/src/runner/dialOut.js';
import { opensshPrivateKeyText, pinnedHostKeyBlob, runnerKeyPath, runnerConfigPath } from '../../cli/src/runner/joinConfig.js';
import { joinInstance, runDialOutRunner, dialOutStateDir } from '../../cli/src/commands/runnerDialOutCommands.js';
import { DockerSimulator } from '../../cli/src/runner/testing/dockerSimulator.js';
import { TestInstance, eventually } from '../../cli/src/runner/testing/testInstance.js';
import { admin } from './runnerTestHelpers.js';
import {
    FAST_DIAL, IMAGE, configDir, dialOut, directory, enrolledRunner, fenced, fences, installDialOutHarness,
    secretEnvironment, service, spec, startApi, cleanups
} from './runnerDialOutHarness.js';

const { Client } = ssh2;

installDialOutHarness();

describe('dial-out runner transport', () => {
    test('join enrols, stores the key owner-only with the pinned instance key, connects, and a worker in another process drives a run through the API', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        assert.equal(joined.enrolled, true);
        assert.equal(joined.config.runnerId, 'laptop');
        assert.match(joined.config.hostKey, /^-----BEGIN PUBLIC KEY-----/);
        assert.match(joined.config.hostKeyFingerprint, /^SHA256:/);
        if (process.platform !== 'win32') {
            assert.equal(statSync(runnerKeyPath(configDir)).mode & 0o777, 0o600);
            assert.equal(statSync(runnerConfigPath(configDir)).mode & 0o777, 0o600);
            assert.equal(statSync(configDir).mode & 0o777, 0o700);
        }
        // A later start needs no token: the stored identity is reused.
        const again = await joinInstance({ configDir, log: () => undefined });
        assert.equal(again.enrolled, false);
        assert.equal(again.config.runnerId, 'laptop');

        const simulator = new DockerSimulator();
        simulator.images.set(IMAGE, 'amd64');
        simulator.program = (container, docker) => {
            docker.emit(container.name, 'stdout', 'hello from the runner\n');
            docker.exit(container.name, 0);
        };
        let connector: DialOutConnector | undefined;
        const running = runDialOutRunner({
            config: again.config, key: again.key, stateDir: dialOutStateDir(configDir, again.config),
            spoolCapBytes: 1024 * 1024, graceMs: 60_000, backend: simulator, log: () => undefined,
            handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
            sampleIntervalMs: 0, leaseCheckMs: 20,
        });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        const record = await directory.lookup('laptop');
        assert.equal(record?.url, api.url);
        const stored = await service.getRunner('laptop');
        assert.ok(stored?.connectedAt, 'the runner is marked connected');

        // A worker in another process: no hub here, so it finds the holder in the directory and goes through the API.
        const channel = await openRunnerChannel('laptop', { directory, hub: undefined, environment: secretEnvironment });
        const instance = new TestInstance(channel);
        const hello = await instance.hello;
        assert.equal(hello.runnerId, 'laptop');
        assert.equal(hello.instanceHash, again.config.instanceHash);
        await instance.request<'start'>({ op: 'start', runId: 'task-1', spec, files: [] });
        await instance.waitFor(() => instance.runEvents('task-1').some(event => event.kind === 'lifecycle' && event.state === 'exited'), 5_000, 'run exit');
        assert.equal(instance.output('task-1'), 'hello from the runner\n');
        await instance.request<'remove'>({ op: 'remove', runId: 'task-1' });
        assert.deepEqual(instance.violations, []);

        // A worker request with the wrong secret is refused.
        await assert.rejects(openRunnerChannel('laptop', { directory, hub: undefined, environment: { SYSTEM_TASK_SECRET: 'wrong' } as NodeJS.ProcessEnv }), /HTTP 401/);
        // A runner nobody holds is reported as not connected.
        await assert.rejects(openRunnerChannel('nobody', { directory, hub: undefined, environment: secretEnvironment }), RunnerNotConnectedError);

        channel.close();
        connector!.stop();
        await running;
    });

    test('the connection test probes the agent image through a probe channel, beside the worker connection, which it never replaces', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const simulator = new DockerSimulator();
        simulator.images.set(IMAGE, 'amd64');
        simulator.engine = { ...simulator.engine, engineArchitecture: 'arm64' };
        let connector: DialOutConnector | undefined;
        const running = runDialOutRunner({
            config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
            spoolCapBytes: 1024 * 1024, graceMs: 60_000, backend: simulator, log: () => undefined,
            handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
            sampleIntervalMs: 0, leaseCheckMs: 20,
        });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        const channel = await openRunnerChannel('laptop', { directory, hub: undefined, environment: secretEnvironment });
        const worker = new TestInstance(channel);
        await worker.hello;

        // From another process (through the API holding the session), and in the API process itself.
        const remote = await probeRunnerAgentImage('laptop', IMAGE, { directory, hub: undefined, environment: secretEnvironment });
        assert.deepEqual(remote, { ok: true, probe: { image: IMAGE, architecture: 'amd64', engineArchitecture: 'arm64', execution: 'emulated' } });
        const local = await probeRunnerAgentImage('laptop', IMAGE, { directory, hub: api.hub, environment: secretEnvironment });
        assert.equal(local.ok, true);
        // A runner that cannot start the image answers with its refusal.
        simulator.runError = 'exec format error';
        const refused = await probeRunnerAgentImage('laptop', IMAGE, { directory, hub: undefined, environment: secretEnvironment });
        assert.equal(refused.ok, false);
        assert.match(refused.ok ? '' : refused.error, /linux\/amd64 only/);
        simulator.runError = undefined;

        // The worker's protocol connection is still the runner's: requests on it keep being answered.
        assert.equal(channel.closed, false);
        const capabilities = await worker.request<'capabilities'>({ op: 'capabilities' });
        assert.equal(capabilities.docker.engineArchitecture, 'arm64');
        assert.deepEqual(worker.violations, []);

        channel.close();
        connector!.stop();
        await running;
    });

    test('a runner that predates probe channels is reported as such, and its protocol connection is left alone', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const channels: unknown[] = [];
        const connector = new DialOutConnector({
            instanceUrl: api.url, runnerId: joined.config.runnerId,
            privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
            onChannel: stream => { channels.push(stream); }, log: () => undefined, ...FAST_DIAL,
        });
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        await assert.rejects(probeRunnerAgentImage('laptop', IMAGE, { directory, hub: undefined, environment: secretEnvironment }), RunnerProbeUnsupportedError);
        await assert.rejects(probeRunnerAgentImage('laptop', IMAGE, { directory, hub: api.hub, environment: secretEnvironment }), RunnerProbeUnsupportedError);
        assert.equal(channels.length, 0, 'no protocol channel was opened');
        connector.stop();
        await running.catch(() => undefined);
    });

    test('a wrong key for the claimed runner id is refused', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const other = generateKeyPairSync('ed25519');
        const connector = new DialOutConnector({
            instanceUrl: api.url, runnerId: joined.config.runnerId,
            privateKey: opensshPrivateKeyText(other.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
            onChannel: () => assert.fail('a refused runner gets no channel'), log: () => undefined, ...FAST_DIAL,
        });
        await assert.rejects(connector.run(), DialOutRefusedError);
        assert.equal(api.hub.hasSession('laptop'), false);
        // An unknown runner id with an otherwise valid key is refused too.
        const stranger = new DialOutConnector({
            instanceUrl: api.url, runnerId: 'someone-else',
            privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
            onChannel: () => assert.fail('a refused runner gets no channel'), log: () => undefined, ...FAST_DIAL,
        });
        await assert.rejects(stranger.run(), DialOutRefusedError);
    });

    test('a runner whose login cannot be checked (the database failed) is not refused, and connects once it recovers', async () => {
        let outage = 2;
        const codes: number[] = [];
        const api = await startApi({
            onClose: code => codes.push(code),
            authenticate: async attempt => {
                if (outage-- > 0) throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
                return service.authenticateConnection(attempt);
            },
        });
        const joined = await enrolledRunner(api);
        const statuses: DialOutStatus[] = [];
        const connector = dialOut(api, joined, { onStatus: status => statuses.push(status) });
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session once the database is back');
        assert.equal(statuses.some(status => status.state === 'refused'), false, 'a failure to check the login is not a refusal');
        assert.equal(statuses.filter(status => status.state === 'waiting').length, 2, 'each failed attempt is retried with backoff');
        assert.deepEqual(codes.slice(0, 2), [RUNNER_SESSION_CLOSE.unavailable, RUNNER_SESSION_CLOSE.unavailable]);
        connector.stop();
        await running;
    });

    test('an instance without the pinned host key is refused by the runner', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const impostor = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
        const connector = new DialOutConnector({
            instanceUrl: api.url, runnerId: joined.config.runnerId,
            privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(impostor),
            onChannel: () => assert.fail('no channel from an unpinned instance'), log: () => undefined, ...FAST_DIAL,
        });
        await assert.rejects(connector.run(), /pinned at enrolment/);
    });

    test('a revoked runner is disconnected and its reconnects are refused', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const connector = new DialOutConnector({
            instanceUrl: api.url, runnerId: joined.config.runnerId,
            privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
            onChannel: () => undefined, log: () => undefined, ...FAST_DIAL,
        });
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        const revocation = await service.revokeRunner(admin, 'laptop');
        assert.equal(revocation.closedConnections, 1);
        await assert.rejects(running, DialOutRefusedError);
        assert.equal(connector.status.state, 'refused');
        // The runner reads the refusal as the API side is still closing its end.
        await eventually(() => !api.hub.hasSession('laptop'), 5_000, 'the session to close');
    });

    test('the runner reconnects with backoff after the API restarts, and at once after the machine sleeps', async () => {
        let api = await startApi();
        const joined = await enrolledRunner(api);
        const port = Number(new URL(api.url).port);
        let clock = Date.now();
        const statuses: DialOutStatus[] = [];
        const channels: number[] = [];
        const connector = new DialOutConnector({
            instanceUrl: api.url, runnerId: joined.config.runnerId,
            privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
            onChannel: () => channels.push(1), log: () => undefined, onStatus: status => statuses.push(status),
            ...FAST_DIAL, clockTickMs: 20, clockJumpMs: 5_000, now: () => clock,
        });
        const advance = setInterval(() => { clock += 20; }, 20);
        cleanups.push(() => clearInterval(advance));
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the first session');

        // The API restarts: the session closes (the runner is marked disconnected) and the runner reconnects to the new process.
        await api.close();
        await eventually(async () => (await service.getRunner('laptop'))?.connectedAt === null, 5_000, 'marked disconnected');
        api = await startApi({ port });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session after the restart');
        assert.ok(statuses.some(status => status.state === 'waiting'), 'the runner waited out a backoff');
        // Reconnecting in time cancels the fence owed to the disconnect.
        assert.equal(fences.entries.has('laptop'), false);

        // The machine sleeps: the clock jumps, and the runner drops the stale session and reconnects at once.
        const before = statuses.filter(status => status.state === 'connected').length;
        clock += 10 * 60_000;
        await eventually(() => statuses.filter(status => status.state === 'connected').length > before && api.hub.hasSession('laptop'), 5_000, 'the session after sleep');

        connector.stop();
        await running;
        assert.deepEqual(fenced, []);
    });

    test('a session silent past the keepalive timeout is closed, the runner marked disconnected, and its holders fenced after the lease window', async () => {
        const closeCodes: number[] = [];
        const api = await startApi({ keepaliveIntervalMs: 50, keepaliveCountMax: 2, leaseWindowMs: 300, onClose: code => closeCodes.push(code) });
        const joined = await enrolledRunner(api);
        // A runner whose machine stopped answering: it authenticates, then neither sends nor reads anything.
        const socket = new WebSocket(`${api.url.replace('http', 'ws')}/api/runners/connect`, RUNNER_SESSION_SUBPROTOCOL);
        // The stream attaches as the socket opens: the server's SSH banner follows at once.
        const stream = await new Promise<ReturnType<typeof createWebSocketStream>>((resolve, reject) => {
            socket.once('open', () => resolve(createWebSocketStream(socket)));
            socket.once('error', reject);
        });
        const client = new Client();
        client.on('error', () => undefined);
        await new Promise<void>((resolve, reject) => {
            client.once('ready', () => client.forwardIn(RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, error => error ? reject(error) : resolve()));
            client.once('error', reject);
            client.connect({
                sock: stream as never, username: joined.config.runnerId,
                privateKey: opensshPrivateKeyText(joined.key.privateKey),
                hostVerifier: (key: Buffer) => key.equals(pinnedHostKeyBlob(joined.config.hostKey)),
            });
        });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session');
        socket.pause();
        const silentCloses = closeCodes;

        // The paused socket reads nothing, so the close frame is seen on the API side only.
        await eventually(async () => (await service.getRunner('laptop'))?.disconnectedAt !== null && !api.hub.hasSession('laptop'), 5_000, 'marked disconnected');
        assert.equal((await service.getRunner('laptop'))?.connectedAt, null);
        // Holders stay for the lease window...
        assert.deepEqual(fenced, []);
        // ...and are fenced once it passes without a new session.
        await eventually(() => fenced.includes('laptop'), 5_000, 'the fence');
        assert.deepEqual(fenced, ['laptop']);
        assert.deepEqual(silentCloses, [RUNNER_SESSION_CLOSE.silent]);
        socket.terminate();
    });

    test('a connected idle runner and its keepalives are not idle-shutdown activity', async () => {
        const api = await startApi({ keepaliveIntervalMs: 30 });
        const joined = await enrolledRunner(api);
        // Settle after the enrolment request (which is a request, as it should be).
        await eventually(() => idleActivity.snapshot().httpRequests === 0, 5_000, 'the enrolment request to end');
        const baseline = idleActivity.snapshot();
        const connector = new DialOutConnector({
            instanceUrl: api.url, runnerId: joined.config.runnerId,
            privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
            onChannel: () => undefined, log: () => undefined, ...FAST_DIAL, keepaliveIntervalMs: 30,
        });
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session');
        // Several keepalive rounds in both directions.
        await new Promise(resolve => setTimeout(resolve, 300));
        const during = idleActivity.snapshot();
        assert.equal(during.httpRequests, 0);
        assert.equal(during.mcpRequests, 0);
        assert.equal(during.uiSessions, 0);
        assert.equal(during.lastRequestAt, baseline.lastRequestAt, 'the runner session did not restart the idle period');
        connector.stop();
        await running;
    });
    test('without an advertised URL, a worker reaches the session through its own internal API URL', async () => {
        assert.equal(runnerSessionAdvertiseUrl({}), '');
        assert.equal(runnerSessionAdvertiseUrl({ PROPR_INTERNAL_API_URL: 'http://api:4000/' }), 'http://api:4000');
        assert.equal(runnerSessionAdvertiseUrl({ PROPR_RUNNER_SESSION_URL: 'http://api-2:4000', PROPR_INTERNAL_API_URL: 'http://api:4000' }), 'http://api-2:4000');

        const api = await startApi({ advertise: false });
        const joined = await enrolledRunner(api);
        let channels = 0;
        const connector = dialOut(api, joined, { onChannel: () => { channels++; } });
        const running = connector.run();
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the session');
        await eventually(async () => Boolean(await directory.lookup('laptop')), 5_000, 'the record');
        assert.equal((await directory.lookup('laptop'))?.url, '');
        const channel = await openRunnerChannel('laptop', { directory, hub: undefined, environment: { ...secretEnvironment, PROPR_INTERNAL_API_URL: api.url } });
        await eventually(() => channels === 1, 5_000, 'the channel at the runner');
        channel.close();
        connector.stop();
        await running;
    });

    test('when the runner process restarts, its old session and the channels on it close, and the new session serves the instance', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const start = () => {
            let connector: DialOutConnector | undefined;
            const running = runDialOutRunner({
                config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
                spoolCapBytes: 1024 * 1024, graceMs: 60_000, backend: new DockerSimulator(), log: () => undefined,
                handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
                sampleIntervalMs: 0, leaseCheckMs: 20,
            });
            return { running, stop: async () => { connector?.stop(); await running; } };
        };
        const first = start();
        let second: ReturnType<typeof start> | undefined;
        try {
            await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the first session');
            const before = await api.hub.openChannel('laptop');
            let beforeClosed = false;
            before.onClose(() => { beforeClosed = true; });
            await new TestInstance(before).hello;

            // The process goes away; ws ends only the readable side of the socket's stream, so
            // without destroying it the SSH session and this channel stayed open, and a worker
            // kept sending requests no runner would ever answer.
            await first.stop();
            await eventually(() => beforeClosed, 5_000, 'the channel on the ended session to close');
            await eventually(() => !api.hub.hasSession('laptop'), 5_000, 'the ended session to leave the hub');

            second = start();
            await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the new session');
            const after = await api.hub.openChannel('laptop');
            await new TestInstance(after).hello;
            assert.equal(after.closed, false);
            after.close();
        } finally {
            await first.stop();
            await second?.stop();
        }
    });

    test('a newer protocol connection closes the older one at its worker', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const simulator = new DockerSimulator();
        let connector: DialOutConnector | undefined;
        const running = runDialOutRunner({
            config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
            spoolCapBytes: 1024 * 1024, graceMs: 60_000, backend: simulator, log: () => undefined,
            handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
            sampleIntervalMs: 0, leaseCheckMs: 20,
        });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        const first = await api.hub.openChannel('laptop');
        let firstClosed = false;
        first.onClose(() => { firstClosed = true; });
        await new TestInstance(first).hello;
        const second = await api.hub.openChannel('laptop');
        await new TestInstance(second).hello;
        await eventually(() => firstClosed, 5_000, 'the replaced connection to close at its worker');
        assert.equal(second.closed, false);
        second.close();
        connector!.stop();
        await running;
    });

    test('a refused runner keeps supervising its runs until their leases lapse and they are removed', async () => {
        const api = await startApi();
        const joined = await enrolledRunner(api);
        const simulator = new DockerSimulator();
        simulator.images.set(IMAGE, 'amd64');
        // A long run: it never exits on its own.
        simulator.program = () => undefined;
        const logs: string[] = [];
        let connector: DialOutConnector | undefined;
        let settled = false;
        const running = runDialOutRunner({
            config: joined.config, key: joined.key, stateDir: dialOutStateDir(configDir, joined.config),
            spoolCapBytes: 1024 * 1024, graceMs: 300, backend: simulator, log: line => logs.push(line),
            handleSignals: false, dialOut: FAST_DIAL, onConnector: created => { connector = created; },
            sampleIntervalMs: 0, leaseCheckMs: 20, drainCheckMs: 20,
        }).finally(() => { settled = true; });
        await eventually(() => api.hub.hasSession('laptop'), 5_000, 'the runner session');
        const instance = new TestInstance(await api.hub.openChannel('laptop'));
        await instance.hello;
        await instance.request<'start'>({ op: 'start', runId: 'task-1', spec, files: [], leaseMs: 300 });
        await eventually(() => [...simulator.containers.values()].some(container => container.state === 'running'), 5_000, 'the run to start');

        await service.revokeRunner(admin, 'laptop');
        await eventually(() => connector?.status.state === 'refused', 5_000, 'the refusal');
        assert.equal(settled, false, 'the runner still supervises its run');
        await assert.rejects(running, DialOutRefusedError);
        assert.equal(simulator.containers.size, 0, 'the run was removed before the runner exited');
        assert.ok(logs.some(line => /supervising 1 run/.test(line)));
    });
});
