// The harness the dial-out runner transport tests share: API processes with
// runner sockets, enrolled runners, and hand-opened runner sessions. The
// `let` state below is reassigned before each test; importers see the current
// values through ES module live bindings.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach } from 'node:test';
import express from 'express';
import type { Knex } from 'knex';
import ssh2 from 'ssh2';
import WebSocket, { createWebSocketStream } from 'ws';
import { RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, RUNNER_SESSION_SUBPROTOCOL, type RunnerRunSpec } from '@propr/shared';
import {
    RemoteRunnerService, RunnerSessionHub, closeConnection, createMemoryRunnerFenceQueue, createMemoryRunnerFenceSchedule,
    createMemoryRunnerSessionDirectory, loadRunnerHostPrivateKey, opensshPrivateKey, type RunnerFenceQueue, type RunnerFenceSchedule,
    type RunnerFenceScope, type RunnerSessionDirectory, type RunnerSessionHubOptions
} from '@propr/core';
import { createRunnerRoutes } from '../routes/runnerRoutes.js';
import { attachRunnerSockets } from '../runnerSockets.js';
import { createIdleActivityMiddleware } from '../idleShutdownIntegration.js';
import { DialOutConnector } from '../../cli/src/runner/dialOut.js';
import { opensshPrivateKeyText, pinnedHostKeyBlob } from '../../cli/src/runner/joinConfig.js';
import { joinInstance } from '../../cli/src/commands/runnerDialOutCommands.js';
import { admin, openRunnerFixture } from './runnerTestHelpers.js';

const { Client } = ssh2;

export const secretEnvironment = {
    PROPR_CREDENTIAL_ENCRYPTION_KEY: 'runner-enrolment-test-root',
    SYSTEM_TASK_SECRET: 'runner-dial-out-test-secret',
} as NodeJS.ProcessEnv;

export const IMAGE = `ghcr.io/integry/propr-agent@sha256:${'e'.repeat(64)}`;
export const spec: RunnerRunSpec = {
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

export interface ApiProcess {
    server: Server;
    hub: RunnerSessionHub;
    url: string;
    close(): Promise<void>;
}

export let database: Knex;
export let service: RemoteRunnerService;
export let fenced: string[];
export let configDir: string;
export const directory = createMemoryRunnerSessionDirectory();
export const fences = createMemoryRunnerFenceQueue(directory);
export const watches = createMemoryRunnerFenceSchedule();
export const cleanups: Array<() => Promise<void> | void> = [];

/** One API process: the enrolment route behind the idle middleware, and the runner sockets. */
export async function startApi(options: {
    port?: number; keepaliveIntervalMs?: number; keepaliveCountMax?: number; leaseWindowMs?: number; onClose?: (code: number) => void;
    fences?: RunnerFenceQueue; now?: () => number; advertise?: boolean; checkActive?: boolean; fenceSweepMs?: number;
    fenceHolders?: (runnerId: string, scope: RunnerFenceScope) => Promise<number>;
    authenticate?: RunnerSessionHubOptions['authenticate']; watches?: RunnerFenceSchedule; directory?: RunnerSessionDirectory;
} = {}): Promise<ApiProcess> {
    const app = express();
    app.use(express.json());
    app.use(createIdleActivityMiddleware(() => null));
    app.post('/api/runners/enrol', createRunnerRoutes({ database, service }).enrol);
    const server = createServer(app);
    let advertised = '';
    const hub = new RunnerSessionHub({
        hostKey: async () => opensshPrivateKey(await loadRunnerHostPrivateKey(database, secretEnvironment)),
        authenticate: options.authenticate ?? (attempt => service.authenticateConnection(attempt)),
        onConnected: async runnerId => { await service.recordConnected(runnerId); },
        onDisconnected: runnerId => service.recordDisconnected(runnerId),
        fenceHolders: options.fenceHolders ?? (async runnerId => { fenced.push(runnerId); return 1; }),
        ...(options.checkActive === false ? {} : { isActive: (runnerId: string) => service.isActive(runnerId) }),
        directory: options.directory ?? directory,
        fences: options.fences ?? fences,
        watches: options.watches ?? watches,
        advertiseUrl: () => advertised,
        keepaliveIntervalMs: options.keepaliveIntervalMs ?? 1_000,
        keepaliveCountMax: options.keepaliveCountMax ?? 3,
        leaseWindowMs: options.leaseWindowMs ?? 60_000,
        fenceSweepMs: options.fenceSweepMs ?? 20,
        ...(options.now ? { now: options.now } : {}),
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
    if (options.advertise !== false) advertised = url;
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

export async function enrolledRunner(api: ApiProcess, id = 'laptop') {
    const { enrolment } = await service.createRunner(admin, { name: `Runner ${id}`, id });
    return joinInstance({ configDir, instanceUrl: api.url, token: enrolment.token, log: () => undefined });
}

export type Joined = Awaited<ReturnType<typeof enrolledRunner>>;

/** A runner session opened by hand (no reconnects), to the API at `url`. */
export async function rawSession(url: string, joined: Joined): Promise<{ socket: WebSocket; client: InstanceType<typeof Client> }> {
    const socket = new WebSocket(`${url.replace('http', 'ws')}/api/runners/connect`, RUNNER_SESSION_SUBPROTOCOL);
    // The stream attaches as the socket opens: the server's SSH banner follows at once.
    const stream = await new Promise<ReturnType<typeof createWebSocketStream>>((resolve, reject) => {
        socket.once('open', () => resolve(createWebSocketStream(socket)));
        socket.once('error', reject);
    });
    stream.on('error', () => undefined);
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
    cleanups.push(() => { client.end(); socket.terminate(); });
    return { socket, client };
}

export function dialOut(api: ApiProcess, joined: Joined, extra: Partial<ConstructorParameters<typeof DialOutConnector>[0]> = {}): DialOutConnector {
    return new DialOutConnector({
        instanceUrl: api.url, runnerId: joined.config.runnerId,
        privateKey: opensshPrivateKeyText(joined.key.privateKey), hostKeyBlob: pinnedHostKeyBlob(joined.config.hostKey),
        onChannel: () => undefined, log: () => undefined, ...FAST_DIAL, ...extra,
    });
}

export const FAST_DIAL = { initialBackoffMs: 30, maxBackoffMs: 150, stableSessionMs: 60_000, keepaliveIntervalMs: 1_000, keepaliveCountMax: 3, handshakeTimeoutMs: 5_000 };

/** Registers the hooks that give each test a fresh database, runner service and config directory. */
export function installDialOutHarness(): void {
    after(async () => closeConnection());
    beforeEach(async () => {
        ({ database, service, fenced } = await openRunnerFixture(Date.now));
        // The fixture's service has no system secret; rebuild it with one, sharing its database and fence record.
        service = new RemoteRunnerService({ database, environment: secretEnvironment, fenceHolders: async runnerId => { fenced.push(runnerId); return 1; } });
        configDir = mkdtempSync(join(tmpdir(), 'propr-runner-join-'));
        directory.records.clear();
        fences.entries.clear();
        fences.claims.clear();
        watches.entries.clear();
    });

    afterEach(async () => {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
        await database.destroy();
        rmSync(configDir, { recursive: true, force: true });
    });
}
