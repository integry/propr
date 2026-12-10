import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Duplex } from 'node:stream';
import ssh2, { type Connection, type ServerChannel } from 'ssh2';
import {
    DEFAULT_RUNNER_GRACE_MS,
    DEFAULT_RUNNER_KEEPALIVE_COUNT_MAX,
    DEFAULT_RUNNER_KEEPALIVE_INTERVAL_MS,
    RUNNER_SESSION_CLOSE,
    RUNNER_SESSION_FORWARD_HOST,
    RUNNER_SESSION_FORWARD_PORT,
    type InstanceSideChannel,
} from '@propr/shared';
import logger from '../utils/logger.js';
import { registerRunnerConnection } from './runnerConnections.js';
import type { RemoteRunnerConnectionAttempt } from './remoteRunnerService.js';
import { RemoteRunnerError } from './remoteRunnerInput.js';
import {
    RUNNER_SESSION_RECORD_REFRESH_MS,
    RUNNER_SESSION_RECORD_TTL_MS,
    createMemoryRunnerSessionDirectory,
    type RunnerSessionDirectory,
} from './runnerSessionDirectory.js';
import type { RunnerSessionHolderRecord } from '@propr/shared';
import { spkiPemFromSshBlob } from './runnerSshKeys.js';
import { createInstanceStreamChannel } from './runnerStreamChannel.js';

const { Server } = ssh2;

/** The WebSocket (or other byte transport) a runner session arrived on. */
export interface RunnerSessionTransport {
    /** Ends the transport with a close code the runner reads (see `RUNNER_SESSION_CLOSE`). */
    close(code: number, reason: string): void;
}

/** No session of this runner is held by this API process. */
export class RunnerNotConnectedError extends Error {
    readonly code = 'RUNNER_NOT_CONNECTED';
    constructor(readonly runnerId: string, detail = 'is not connected') {
        super(`Runner ${runnerId} ${detail}`);
        this.name = 'RunnerNotConnectedError';
    }
}

/** Pending fences of runners whose session ended, so another process can carry them out after a restart. */
export interface RunnerFenceSchedule {
    schedule(runnerId: string, dueAt: number): Promise<void>;
    cancel(runnerId: string): Promise<void>;
    /** Runner ids whose fence is due at `now`. */
    due(now: number): Promise<string[]>;
    /** Removes the entry when it is still the one due at or before `now`. */
    complete(runnerId: string, now: number): Promise<void>;
}

export function createMemoryRunnerFenceSchedule(): RunnerFenceSchedule & { entries: Map<string, number> } {
    const entries = new Map<string, number>();
    return {
        entries,
        async schedule(runnerId, dueAt) { entries.set(runnerId, dueAt); },
        async cancel(runnerId) { entries.delete(runnerId); },
        async due(now) { return [...entries].filter(([, dueAt]) => dueAt <= now).map(([runnerId]) => runnerId); },
        async complete(runnerId, now) { if ((entries.get(runnerId) ?? Infinity) <= now) entries.delete(runnerId); },
    };
}

export interface RunnerSessionHubOptions {
    /** The instance host private key, in the OpenSSH format (see `opensshPrivateKey`). */
    hostKey: () => Promise<string>;
    /** Accepts only the enrolled key of an active runner; throws a `RemoteRunnerError` to refuse. */
    authenticate: (attempt: RemoteRunnerConnectionAttempt) => Promise<unknown>;
    onConnected?: (runnerId: string) => Promise<void>;
    /** Called when a runner has no session left anywhere: it is marked disconnected. */
    onDisconnected?: (runnerId: string) => Promise<void>;
    /** Fences the admission holders on a runner whose session stayed gone past the lease window. */
    fenceHolders?: (runnerId: string) => Promise<number>;
    /**
     * Whether the runner may still use its session (it is not revoked). Checked
     * before each protocol channel is opened and on every record refresh, so a
     * runner revoked through another API process loses its session here too.
     */
    isActive?: (runnerId: string) => Promise<boolean>;
    directory?: RunnerSessionDirectory;
    fences?: RunnerFenceSchedule;
    /** Deadlines live sessions' holders keep pushing forward; one that passes means the holder died. */
    watches?: RunnerFenceSchedule;
    /** How often the holder refreshes its session records (default `RUNNER_SESSION_RECORD_REFRESH_MS`). */
    recordRefreshMs?: number;
    /** This API process, as recorded in the directory. */
    holderId?: string;
    /** The internal base URL other processes reach this API process at (read when a runner connects). */
    advertiseUrl?: string | (() => string);
    keepaliveIntervalMs?: number;
    keepaliveCountMax?: number;
    /** How long a disconnected runner's holders stay before they are fenced (the runner's grace window). */
    leaseWindowMs?: number;
    /** How long a connection may take to authenticate. */
    handshakeTimeoutMs?: number;
    /** How often due fences are checked. */
    fenceSweepMs?: number;
    now?: () => number;
}

interface Session {
    id: string;
    runnerId: string;
    client: Connection;
    transport: RunnerSessionTransport;
    forwardReady: Promise<void>;
    markForwardReady: () => void;
    /** Set when another session of this runner replaced this one. */
    replaced: boolean;
    ended: boolean;
    end: (code: number, reason: string) => void;
    /** Announcement, refreshes and teardown of the session run one after another, in this chain. */
    lifecycle: Promise<void>;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const FORWARD_READY_TIMEOUT_MS = 10_000;
const MAX_AUTH_ATTEMPTS = 3;

/**
 * The API side of dial-out runner sessions: an SSH server on each runner's
 * WebSocket byte stream. Only the key enrolled for the claimed runner id (the
 * SSH user name) is accepted, and only while the runner is active. The hub
 * records which process holds each session, opens protocol connections to a
 * runner as channels of its session, closes sessions silent past the
 * keepalive timeout, and fences a disconnected runner's holders once the lease
 * window passes without a new session.
 *
 * Runner sessions and their keepalives never pass through the HTTP request
 * pipeline, so they are not idle-shutdown activity: a connected idle runner
 * does not keep the control plane awake.
 */
export class RunnerSessionHub {
    private readonly sessions = new Map<string, Session>();
    private readonly directory: RunnerSessionDirectory;
    private readonly fences: RunnerFenceSchedule;
    private readonly watches: RunnerFenceSchedule;
    private readonly holderId: string;
    private readonly now: () => number;
    private hostKeyText?: Promise<string>;
    private readonly refreshTimer: NodeJS.Timeout;
    private readonly fenceTimer: NodeJS.Timeout;
    private closed = false;

    constructor(private readonly options: RunnerSessionHubOptions) {
        this.directory = options.directory ?? createMemoryRunnerSessionDirectory();
        this.fences = options.fences ?? createMemoryRunnerFenceSchedule();
        this.watches = options.watches ?? createMemoryRunnerFenceSchedule();
        this.holderId = options.holderId ?? `${hostname()}:${process.pid}`;
        this.now = options.now ?? Date.now;
        this.refreshTimer = setInterval(() => void this.refreshRecords(), options.recordRefreshMs ?? RUNNER_SESSION_RECORD_REFRESH_MS);
        this.refreshTimer.unref();
        this.fenceTimer = setInterval(() => void this.sweepWatches().then(() => this.sweepFences()), options.fenceSweepMs ?? 15_000);
        this.fenceTimer.unref();
    }

    private get advertiseUrl(): string {
        const value = this.options.advertiseUrl;
        return (typeof value === 'function' ? value() : value ?? '').replace(/\/+$/, '');
    }

    private get leaseWindowMs(): number { return this.options.leaseWindowMs ?? DEFAULT_RUNNER_GRACE_MS; }

    /** Runner ids with a session in this process. */
    get connectedRunnerIds(): string[] { return [...this.sessions.keys()]; }

    hasSession(runnerId: string): boolean { return this.sessions.has(runnerId); }

    private hostKey(): Promise<string> {
        this.hostKeyText ??= this.options.hostKey().catch((error: unknown) => {
            this.hostKeyText = undefined;
            throw error;
        });
        return this.hostKeyText;
    }

    /**
     * Runs an SSH server session on `stream` (a runner's WebSocket bytes). The
     * transport is closed with a code the runner reads when the session is
     * refused, replaced, silent or the hub stops.
     */
    acceptSocket(stream: Duplex, transport: RunnerSessionTransport): void {
        if (this.closed) {
            transport.close(RUNNER_SESSION_CLOSE.serverStopping, 'The instance is stopping');
            return;
        }
        this.hostKey().then(
            key => this.serve(stream, transport, key),
            (error: unknown) => {
                logger.error({ err: error instanceof Error ? error.message : String(error) }, '[runners] The runner host key is unusable; refusing runner sessions');
                transport.close(1011, 'The instance cannot use its runner host key');
            },
        );
    }

    private serve(stream: Duplex, transport: RunnerSessionTransport, hostKey: string): void {
        let closeCode: number = RUNNER_SESSION_CLOSE.serverStopping;
        let closeReason = 'Runner session ended';
        let transportClosed = false;
        const closeTransport = (code: number, reason: string) => {
            if (transportClosed) return;
            transportClosed = true;
            transport.close(code, reason);
        };
        const server = new Server({
            hostKeys: [hostKey],
            ident: 'propr-runner-session',
            keepaliveInterval: this.options.keepaliveIntervalMs ?? DEFAULT_RUNNER_KEEPALIVE_INTERVAL_MS,
            keepaliveCountMax: this.options.keepaliveCountMax ?? DEFAULT_RUNNER_KEEPALIVE_COUNT_MAX,
        }, (client: Connection) => {
            let runnerId: string | null = null;
            let attempts = 0;
            let session: Session | undefined;
            const handshake = setTimeout(() => {
                if (session) return;
                closeTransport(RUNNER_SESSION_CLOSE.silent, 'Runner session did not authenticate in time');
                client.end();
            }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
            handshake.unref();

            client.on('authentication', ctx => {
                if (ctx.method !== 'publickey' || ctx.key.algo !== 'ssh-ed25519') {
                    ctx.reject(['publickey']);
                    return;
                }
                const publicKey = spkiPemFromSshBlob(ctx.key.data);
                if (!publicKey) {
                    ctx.reject(['publickey']);
                    return;
                }
                // A key query: the client asks whether to sign with this key. Only the signed attempt is checked.
                if (!ctx.signature || !ctx.blob) {
                    ctx.accept();
                    return;
                }
                if (++attempts > MAX_AUTH_ATTEMPTS) {
                    ctx.reject([]);
                    closeTransport(RUNNER_SESSION_CLOSE.refused, 'Runner connection refused');
                    return;
                }
                const claimed = ctx.username;
                this.options.authenticate({ runnerId: claimed, publicKey, challenge: ctx.blob, signature: ctx.signature }).then(
                    () => {
                        runnerId = claimed;
                        ctx.accept();
                    },
                    (error: unknown) => {
                        ctx.reject([]);
                        if (error instanceof RemoteRunnerError) {
                            closeTransport(RUNNER_SESSION_CLOSE.refused, 'Runner connection refused');
                        } else {
                            logger.error({ runnerId: claimed, err: error instanceof Error ? error.message : String(error) }, '[runners] Could not authenticate a runner session');
                            closeTransport(1011, 'Runner authentication is unavailable');
                        }
                        client.end();
                    },
                );
            });

            client.on('ready', () => {
                clearTimeout(handshake);
                if (!runnerId) { client.end(); return; }
                if (this.closed) {
                    closeTransport(RUNNER_SESSION_CLOSE.serverStopping, 'The instance is stopping');
                    client.end();
                    return;
                }
                session = this.register(runnerId, client, {
                    close: (code, reason) => { closeCode = code; closeReason = reason; closeTransport(code, reason); },
                });
            });

            client.on('request', (accept, reject, name, info) => {
                const forward = info as { bindAddr?: string; bindPort?: number } | undefined;
                if (session && name === 'tcpip-forward' && forward?.bindAddr === RUNNER_SESSION_FORWARD_HOST
                    && forward.bindPort === RUNNER_SESSION_FORWARD_PORT) {
                    accept?.();
                    session.markForwardReady();
                    return;
                }
                reject?.();
            });
            // Nothing but the remote forward is offered: no shell, exec, or forwards into the instance.
            client.on('session', (_accept, reject) => reject());
            client.on('tcpip', (_accept, reject) => reject());
            client.on('openssh.streamlocal', (_accept, reject) => reject());

            client.on('error', (error: Error & { level?: string }) => {
                if (error.level === 'client-timeout' || /keepalive/i.test(error.message)) {
                    logger.warn({ runnerId }, '[runners] Runner session silent past the keepalive timeout; closing it');
                    closeCode = RUNNER_SESSION_CLOSE.silent;
                    closeReason = 'Runner session silent past the keepalive timeout';
                    closeTransport(closeCode, closeReason);
                } else {
                    logger.debug({ runnerId, err: error.message }, '[runners] Runner session error');
                }
            });
            client.on('close', () => {
                clearTimeout(handshake);
                closeTransport(closeCode, closeReason);
                if (session) void this.ended(session);
            });
        });
        server.on('error', () => undefined);
        stream.on('error', () => undefined);
        stream.on('close', () => closeTransport(closeCode, closeReason));
        server.injectSocket(stream as never);
    }

    private register(runnerId: string, client: Connection, transport: RunnerSessionTransport): Session {
        let markForwardReady!: () => void;
        const forwardReady = new Promise<void>(resolve => { markForwardReady = resolve; });
        let unregister: () => void = () => undefined;
        const session: Session = {
            id: randomUUID(),
            runnerId,
            client,
            transport,
            forwardReady,
            markForwardReady,
            replaced: false,
            ended: false,
            end: (code, reason) => {
                transport.close(code, reason);
                client.end();
            },
            lifecycle: Promise.resolve(),
        };
        const previous = this.sessions.get(runnerId);
        if (previous) {
            previous.replaced = true;
            previous.end(RUNNER_SESSION_CLOSE.replaced, 'Replaced by a new session of this runner');
        }
        this.sessions.set(runnerId, session);
        // Revocation closes the session at once (reconnects are refused by authentication).
        unregister = registerRunnerConnection(runnerId, reason => session.end(RUNNER_SESSION_CLOSE.refused, reason));
        client.once('close', () => unregister());
        logger.info({ runnerId, sessionId: session.id }, '[runners] Runner session connected');
        void this.serial(session, () => this.announce(session));
        return session;
    }

    /**
     * Runs `step` after every earlier lifecycle step of `session`. Teardown is
     * queued behind announcement, so an ended session never publishes itself
     * after its teardown released it, and teardown sees the announcement's
     * effects to undo.
     */
    private serial(session: Session, step: () => Promise<void>): Promise<void> {
        const next = session.lifecycle.then(step, step);
        session.lifecycle = next.catch(() => undefined);
        return session.lifecycle;
    }

    private record(session: Session): RunnerSessionHolderRecord {
        return { runnerId: session.runnerId, sessionId: session.id, holder: this.holderId, url: this.advertiseUrl, connectedAt: this.now() };
    }

    /** Pushes forward the deadline by which this holder must refresh the runner's session again. */
    private async watch(runnerId: string): Promise<void> {
        try {
            await this.watches.schedule(runnerId, this.now() + RUNNER_SESSION_RECORD_TTL_MS);
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not record the runner session watch');
        }
    }

    private async announce(session: Session): Promise<void> {
        try {
            await this.fences.cancel(session.runnerId);
        } catch (error) {
            logger.warn({ runnerId: session.runnerId, err: String(error) }, '[runners] Could not cancel the pending fence of a reconnected runner');
        }
        // A session that ended meanwhile is not published: its teardown runs next.
        if (session.ended) return;
        try {
            await this.directory.claim(this.record(session), RUNNER_SESSION_RECORD_TTL_MS);
        } catch (error) {
            logger.warn({ runnerId: session.runnerId, err: String(error) }, '[runners] Could not record the runner session holder');
        }
        await this.watch(session.runnerId);
        if (session.ended) return;
        try {
            await this.options.onConnected?.(session.runnerId);
        } catch (error) {
            logger.warn({ runnerId: session.runnerId, err: String(error) }, '[runners] Could not record the runner connection');
        }
    }

    private ended(session: Session): Promise<void> {
        if (session.ended) return session.lifecycle;
        session.ended = true;
        if (this.sessions.get(session.runnerId) === session) this.sessions.delete(session.runnerId);
        return this.serial(session, () => this.teardown(session));
    }

    private async teardown(session: Session): Promise<void> {
        const { runnerId } = session;
        try {
            await this.directory.release(runnerId, session.id);
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not remove the runner session holder record');
        }
        if (session.replaced || this.sessions.has(runnerId)) return;
        let elsewhere = false;
        try {
            elsewhere = Boolean(await this.directory.lookup(runnerId));
        } catch {
            elsewhere = false;
        }
        if (elsewhere) return;
        logger.info({ runnerId, sessionId: session.id }, '[runners] Runner session disconnected');
        try {
            await this.options.onDisconnected?.(runnerId);
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not mark the runner disconnected');
        }
        // Its holders stay for the lease window (the runner keeps its runs that long); then they are fenced.
        try {
            await this.fences.schedule(runnerId, this.now() + this.leaseWindowMs);
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not schedule the fence of a disconnected runner');
        }
        // The fence is owed now; the watch over the live session is not.
        try {
            await this.watches.cancel(runnerId);
        } catch (error) {
            logger.debug({ runnerId, err: String(error) }, '[runners] Could not remove the runner session watch');
        }
    }

    /**
     * Keeps this process's session records alive. A record that is gone is
     * written again only when no other session took it; a session whose record
     * another session holds (a newer one, through another API process) is
     * obsolete and closed, never written back over the newer one. A runner
     * revoked meanwhile has its session closed.
     */
    async refreshRecords(): Promise<void> {
        await Promise.allSettled([...this.sessions.values()].map(session => this.serial(session, () => this.refreshSession(session))));
    }

    private async refreshSession(session: Session): Promise<void> {
        const { runnerId } = session;
        if (session.ended || this.sessions.get(runnerId) !== session) return;
        if (!await this.stillActive(session)) return;
        try {
            let state = await this.directory.refresh(runnerId, session.id, RUNNER_SESSION_RECORD_TTL_MS);
            if (state === 'absent' && !session.ended) {
                // The record expired (Redis restarted, or a refresh was missed): write it again, unless another session did.
                state = await this.directory.claimIfAbsent(this.record(session), RUNNER_SESSION_RECORD_TTL_MS) ? 'refreshed' : 'superseded';
            }
            if (state === 'superseded') {
                if (session.ended) return;
                logger.info({ runnerId, sessionId: session.id }, '[runners] Another session of this runner holds its record; closing this obsolete one');
                session.replaced = true;
                session.end(RUNNER_SESSION_CLOSE.replaced, 'Replaced by a newer session of this runner');
                return;
            }
            if (state === 'refreshed' && !session.ended) await this.watch(runnerId);
        } catch (error) {
            logger.debug({ runnerId, err: String(error) }, '[runners] Could not refresh the runner session holder record');
        }
    }

    /** Whether the runner of `session` may still use it; a revoked runner's session is closed. Unknown counts as active. */
    private async stillActive(session: Session): Promise<boolean> {
        if (!this.options.isActive) return true;
        let active: boolean;
        try {
            active = await this.options.isActive(session.runnerId);
        } catch (error) {
            logger.debug({ runnerId: session.runnerId, err: String(error) }, '[runners] Could not check whether a runner is still active');
            return true;
        }
        if (!active) {
            logger.warn({ runnerId: session.runnerId }, '[runners] Runner revoked; closing its session');
            session.end(RUNNER_SESSION_CLOSE.refused, 'Runner revoked');
        }
        return active;
    }

    /**
     * Marks disconnected the runners whose session holder stopped refreshing
     * them without ending them (its process was killed or crashed), and
     * schedules their fence after the lease window.
     */
    async sweepWatches(): Promise<string[]> {
        const lost: string[] = [];
        let due: string[];
        try {
            due = await this.watches.due(this.now());
        } catch (error) {
            logger.debug({ err: String(error) }, '[runners] Could not read due runner session watches');
            return lost;
        }
        for (const runnerId of due) {
            try {
                if (this.sessions.has(runnerId) || await this.directory.lookup(runnerId)) {
                    // A holder still records the session: keep watching it.
                    await this.watches.schedule(runnerId, this.now() + RUNNER_SESSION_RECORD_TTL_MS);
                    continue;
                }
                logger.warn({ runnerId }, '[runners] The API process holding a runner session stopped without ending it; marking the runner disconnected');
                await this.options.onDisconnected?.(runnerId);
                // The fence is owed before the watch goes, so a failure in between only repeats this.
                await this.fences.schedule(runnerId, this.now() + this.leaseWindowMs);
                await this.watches.complete(runnerId, this.now());
                lost.push(runnerId);
            } catch (error) {
                logger.warn({ runnerId, err: String(error) }, '[runners] Could not recover a lost runner session; retrying');
            }
        }
        return lost;
    }

    /** Fences the holders of runners that stayed disconnected past the lease window. */
    async sweepFences(): Promise<string[]> {
        const fenced: string[] = [];
        let due: string[];
        try {
            due = await this.fences.due(this.now());
        } catch (error) {
            logger.debug({ err: String(error) }, '[runners] Could not read due runner fences');
            return fenced;
        }
        for (const runnerId of due) {
            try {
                if (this.sessions.has(runnerId) || await this.directory.lookup(runnerId)) {
                    await this.fences.cancel(runnerId);
                    continue;
                }
                const count = await (this.options.fenceHolders?.(runnerId) ?? Promise.resolve(0));
                await this.fences.complete(runnerId, this.now());
                fenced.push(runnerId);
                logger.warn({ runnerId, fencedHolders: count }, '[runners] Runner stayed disconnected past the lease window; its holders are fenced');
            } catch (error) {
                logger.warn({ runnerId, err: String(error) }, '[runners] Could not fence a disconnected runner; retrying');
            }
        }
        return fenced;
    }

    /** Opens a protocol connection to a runner whose session this process holds, as a byte stream. */
    async openStream(runnerId: string): Promise<ServerChannel> {
        const session = this.sessions.get(runnerId);
        if (!session) throw new RunnerNotConnectedError(runnerId);
        let timer: NodeJS.Timeout | undefined;
        const ready = await Promise.race([
            session.forwardReady.then(() => true),
            new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), FORWARD_READY_TIMEOUT_MS); timer.unref(); }),
        ]);
        clearTimeout(timer);
        if (!ready) throw new RunnerNotConnectedError(runnerId, 'has not offered its protocol channel');
        if (session.ended) throw new RunnerNotConnectedError(runnerId);
        // A revocation committed through any API process refuses new channels at once, even before its notice arrives.
        if (this.options.isActive && !await this.options.isActive(runnerId)) {
            session.end(RUNNER_SESSION_CLOSE.refused, 'Runner revoked');
            throw new RunnerNotConnectedError(runnerId, 'is revoked');
        }
        if (session.ended) throw new RunnerNotConnectedError(runnerId);
        return new Promise((resolve, reject) => {
            session.client.forwardOut(RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, 'propr-instance', 0, (error, channel) => {
                if (error) reject(new RunnerNotConnectedError(runnerId, `refused a protocol channel: ${error.message}`));
                else resolve(channel);
            });
        });
    }

    /** Opens a protocol connection to a runner whose session this process holds. */
    async openChannel(runnerId: string): Promise<InstanceSideChannel> {
        return createInstanceStreamChannel(await this.openStream(runnerId));
    }

    /** Closes every session: the runners reconnect with backoff (to this process after a restart, or another). */
    async close(reason = 'The instance is stopping'): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.refreshTimer);
        clearInterval(this.fenceTimer);
        const sessions = [...this.sessions.values()];
        for (const session of sessions) session.end(RUNNER_SESSION_CLOSE.serverStopping, reason);
        await Promise.allSettled(sessions.map(session => this.ended(session)));
    }
}

let processHub: RunnerSessionHub | undefined;

/** Makes `hub` the one a worker in this process reaches runners through (set by the API at start). */
export function setProcessRunnerSessionHub(hub: RunnerSessionHub | undefined): void {
    processHub = hub;
}

export function getProcessRunnerSessionHub(): RunnerSessionHub | undefined {
    return processHub;
}
