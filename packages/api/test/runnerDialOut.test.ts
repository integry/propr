import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import express from 'express';
import type { Knex } from 'knex';
import ssh2 from 'ssh2';
import WebSocket, { createWebSocketStream } from 'ws';
import {
    RUNNER_SESSION_CLOSE, RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, RUNNER_SESSION_SUBPROTOCOL,
    type RunnerRunSpec
} from '@propr/shared';
import {
    RemoteRunnerService, RunnerNotConnectedError, RunnerSessionHub, closeConnection, createMemoryRunnerFenceSchedule,
    createMemoryRunnerSessionDirectory, idleActivity, loadRunnerHostPrivateKey, openRunnerChannel, opensshPrivateKey
} from '@propr/core';
import { createRunnerRoutes } from '../routes/runnerRoutes.js';
import { attachRunnerSockets } from '../runnerSockets.js';
import { createIdleActivityMiddleware } from '../idleShutdownIntegration.js';
import { DialOutConnector, DialOutRefusedError, type DialOutStatus } from '../../cli/src/runner/dialOut.js';
import { opensshPrivateKeyText, pinnedHostKeyBlob, runnerKeyPath, runnerConfigPath } from '../../cli/src/runner/joinConfig.js';
import { joinInstance, runDialOutRunner, dialOutStateDir } from '../../cli/src/commands/runnerDialOutCommands.js';
import { DockerSimulator } from '../../cli/src/runner/testing/dockerSimulator.js';
import { TestInstance, eventually } from '../../cli/src/runner/testing/testInstance.js';
import { admin, openRunnerFixture } from './runnerTestHelpers.js';

const { Client } = ssh2;

after(async () => closeConnection());

const secretEnvironment = {
    PROPR_CREDENTIAL_ENCRYPTION_KEY: 'runner-enrolment-test-root',
    SYSTEM_TASK_SECRET: 'runner-dial-out-test-secret',
} as NodeJS.ProcessEnv;

const IMAGE = `ghcr.io/integry/propr-agent@sha256:${'e'.repeat(64)}`;
const spec: RunnerRunSpec = {
    profile: { image: IMAGE },
    name: 'run',
    args: ['--print', 'task'],
    entrypoint: 'claude',
    stdin: false,
    workdir: '/home/node/workspace',
    user: '0:0',
    workspace: { mode: 'clone', clone: { resultDir: '/run/propr-result', script: 'transport' } },
    env: [],
    mounts: [],
    envFiles: [],
    network: { mode: 'bridge', name: 'bridge' },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false },
    labels: {},
};

interface ApiProcess {
    server: Server;
    hub: RunnerSessionHub;
    url: string;
    close(): Promise<void>;
}

let database: Knex;
let service: RemoteRunnerService;
let fenced: string[];
let configDir: string;
const directory = createMemoryRunnerSessionDirectory();
const fences = createMemoryRunnerFenceSchedule();
const cleanups: Array<() => Promise<void> | void> = [];

/** One API process: the enrolment route behind the idle middleware, and the runner sockets. */
async function startApi(options: {
    port?: number; keepaliveIntervalMs?: number; keepaliveCountMax?: number; leaseWindowMs?: number; onClose?: (code: number) => void;
} = {}): Promise<ApiProcess> {
    const app = express();
    app.use(express.json());
    app.use(createIdleActivityMiddleware(() => null));
    app.post('/api/runners/enrol', createRunnerRoutes({ database, service }).enrol);
    const server = createServer(app);
    let advertised = '';
    const hub = new RunnerSessionHub({
        hostKey: async () => opensshPrivateKey(await loadRunnerHostPrivateKey(database, secretEnvironment)),
        authenticate: attempt => service.authenticateConnection(attempt),
        onConnected: async runnerId => { await service.recordConnected(runnerId); },
        onDisconnected: runnerId => service.recordDisconnected(runnerId),
        fenceHolders: async runnerId => { fenced.push(runnerId); return 1; },
        directory,
        fences,
        advertiseUrl: () => advertised,
        keepaliveIntervalMs: options.keepaliveIntervalMs ?? 1_000,
        keepaliveCountMax: options.keepaliveCountMax ?? 3,
        leaseWindowMs: options.leaseWindowMs ?? 60_000,
        fenceSweepMs: 20,
    });
    if (options.onClose) {
        // Observe the close code the hub gives each runner session.
        const accept = hub.acceptSocket.bind(hub);
        hub.acceptSocket = (stream, transport) => accept(stream, {
            close: (code, reason) => { options.onClose!(code); transport.close(code, reason); },
        });
    }
    const sockets = attachRunnerSockets(server, { hub, environment: secretEnvironment });
    await new Promise<void>(resolve => server.listen(options.port ?? 0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The hub reads the advertised URL when a runner connects; set it now that the port is known.
    advertised = url;
    let closed = false;
    const api: ApiProcess = {
        server, hub, url,
        async close() {
            if (closed) return;
            closed = true;
            sockets.close();
            await hub.close('restarting');
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
    cleanups.push(() => api.close());
    return api;
}

async function enrolledRunner(api: ApiProcess, id = 'laptop') {
    const { enrolment } = await service.createRunner(admin, { name: `Runner ${id}`, id });
    return joinInstance({ configDir, instanceUrl: api.url, token: enrolment.token, log: () => undefined });
}

const FAST_DIAL = { initialBackoffMs: 30, maxBackoffMs: 150, stableSessionMs: 60_000, keepaliveIntervalMs: 1_000, keepaliveCountMax: 3, handshakeTimeoutMs: 5_000 };

beforeEach(async () => {
    ({ database, service, fenced } = await openRunnerFixture(Date.now));
    // The fixture's service has no system secret; rebuild it with one, sharing its database and fence record.
    service = new RemoteRunnerService({ database, environment: secretEnvironment, fenceHolders: async runnerId => { fenced.push(runnerId); return 1; } });
    configDir = mkdtempSync(join(tmpdir(), 'propr-runner-join-'));
    directory.records.clear();
    fences.entries.clear();
});

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await database.destroy();
    rmSync(configDir, { recursive: true, force: true });
});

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
        assert.equal(api.hub.hasSession('laptop'), false);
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
});
