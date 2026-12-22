/**
 * The instance side of one remote runner's protocol connection, shared by
 * every run this worker places on that runner.
 *
 * - Handshake: the runner's `hello` is answered with a `welcome` naming, for
 *   every run registered here, the offset this side already holds, so a
 *   reattach replays exactly what was missed, in order.
 * - Events: each run's events go to its listener in spool order. An offset is
 *   acknowledged to the runner only after the listener returned, i.e. after
 *   the run pipeline accepted the chunk; an event the listener throws on is
 *   not acknowledged (the runner keeps it in its spool).
 * - Loss: a dropped channel rejects the requests in flight with a
 *   {@link RemoteRunnerTransportError}, tells every run when the runner was
 *   lost, and reconnects with backoff while runs are registered.
 */
import {
    negotiateRunnerProtocol,
    type InstanceSideChannel,
    type RunnerForwardMessage,
    type RunnerOperation,
    type RunnerReapedRun,
    type RunnerRequestMap,
    type RunnerRunEvent,
    type RunnerRunState,
    type RunnerToInstanceMessage,
} from '@propr/shared';
import logger from '../../../utils/logger.js';
import { startupStep } from '../startupStep.js';

type HelloMessage = Extract<RunnerToInstanceMessage, { type: 'hello' }>;

/** An incompatible peer cannot run work, even if its transport is connected. */
export class RemoteRunnerProtocolError extends Error {
    readonly name = 'RemoteRunnerProtocolError';
}

/** The run's runner connection was lost (and not regained in time), or the runner no longer has the run. */
export class RemoteRunnerTransportError extends Error {
    readonly code = 'RUNNER_TRANSPORT_LOST';
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'RemoteRunnerTransportError';
    }
}

/** What one run registered on the connection is told. */
export interface RunnerRunListener {
    /** Offset after the last event this side holds; events ending at or before it are duplicates. */
    received: number;
    /**
     * One event, in spool order. Must accept it synchronously: the offset is
     * acknowledged once this returns, and not when it throws.
     */
    onEvent(event: RunnerRunEvent, offset: number, end: number): void;
    /** Final removal is sent outside the spool, with no offset advance. */
    onRemoved?(): void;
    /** The connection dropped at `since` (epoch ms). */
    onDisconnected?(since: number, reason: string): void;
    /** A new connection was welcomed; `state` is the runner's record of the run, absent when it has none. */
    onReconnected?(state: RunnerRunState | undefined, disconnectedSince: number | undefined, reaped: RunnerReapedRun | undefined): void;
    /** The runner stopped and removed the run on its own (its lease lapsed). */
    onReaped?(report: RunnerReapedRun): void;
}

/** Receives the forward messages of one forward id. */
export interface RunnerForwardListener {
    onMessage(message: RunnerForwardMessage): void;
    /** The connection carrying the forward dropped: its connections are gone. */
    onChannelLost(): void;
}

export interface RemoteRunnerConnectionOptions {
    runnerId: string;
    /** Opens a new protocol channel to the runner (the transport layer's channel provider). */
    channel: () => Promise<InstanceSideChannel>;
    /** Best-effort history receipt, even for a prior worker's run. Never gates protocol ACK,
     * execution or capacity recovery on the diagnostics store being available. */
    observeReap?: (runnerId: string, report: RunnerReapedRun) => Promise<void>;
    now?: () => number;
    /** How long the runner may take to say hello on a new channel. */
    handshakeTimeoutMs?: number;
    /** First reconnect delay; doubles up to {@link RemoteRunnerConnectionOptions.maxReconnectDelayMs}. */
    reconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
}

export class RemoteRunnerConnection {
    private channel?: InstanceSideChannel;
    private connecting?: Promise<InstanceSideChannel>;
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 1;
    private readonly runs = new Map<string, RunnerRunListener>();
    private readonly forwards = new Map<string, RunnerForwardListener>();
    /** Reaps reported by the runner, by run id (kept so a late registration or recovery still learns of them). */
    private readonly reaped = new Map<string, RunnerReapedRun>();
    private reconnectTimer?: NodeJS.Timeout;
    private reconnectAttempt = 0;
    private closed = false;
    /** When the connection was last lost; cleared by the next welcome. */
    disconnectedSince?: number;
    /** The last `hello` the runner sent. */
    hello?: HelloMessage;

    constructor(private readonly options: RemoteRunnerConnectionOptions) {}

    get runnerId(): string { return this.options.runnerId; }
    get connected(): boolean { return !!this.channel && !this.channel.closed; }
    private now(): number { return (this.options.now ?? Date.now)(); }

    /** The open channel, connecting (and handshaking) first when there is none. */
    ensure(): Promise<InstanceSideChannel> {
        if (this.closed) return Promise.reject(new Error(`The connection to runner ${this.runnerId} is closed`));
        if (this.channel && !this.channel.closed) return Promise.resolve(this.channel);
        return this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    }

    private async open(): Promise<InstanceSideChannel> {
        const channel = await this.options.channel();
        return new Promise<InstanceSideChannel>((resolve, reject) => {
            let welcomed = false;
            let refused = false;
            const timer = setTimeout(() => {
                if (welcomed) return;
                channel.close('handshake timeout');
                reject(new RemoteRunnerTransportError(`Runner ${this.runnerId} did not complete the protocol handshake`));
            }, this.options.handshakeTimeoutMs ?? 15_000);
            timer.unref?.();
            channel.onMessage(message => {
                if (refused) return;
                if (welcomed) { this.receive(channel, message); return; }
                if (message.type !== 'hello') return;
                clearTimeout(timer);
                const negotiation = negotiateRunnerProtocol(message.protocolVersion);
                if (!negotiation.ok) {
                    // Stream channels notify onClose synchronously. Preserve the refusal instead of
                    // turning it into a transient disconnect, and let the peer receive the reason.
                    refused = true;
                    reject(new RemoteRunnerProtocolError(negotiation.message));
                    channel.send({ type: 'refused', message: negotiation.message });
                    queueMicrotask(() => channel.close('refused'));
                    return;
                }
                if (this.closed) { channel.close('closed'); reject(new Error(`The connection to runner ${this.runnerId} is closed`)); return; }
                welcomed = true;
                // Replay resumes at what this side holds, not at the last acknowledged offset.
                const resume = Object.fromEntries([...this.runs].map(([runId, listener]) => [runId, listener.received]));
                channel.send({ type: 'welcome', protocolVersion: negotiation.version, resume });
                const previous = this.channel;
                this.channel = channel;
                if (previous && previous !== channel && !previous.closed) previous.close('superseded');
                this.hello = message;
                // A welcome acknowledges the reaps its hello carried.
                for (const report of message.reaped) this.noteReap(report);
                const since = this.disconnectedSince;
                this.disconnectedSince = undefined;
                this.reconnectAttempt = 0;
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = undefined;
                if (since !== undefined) logger.info({ runner: this.runnerId, disconnectedMs: this.now() - since }, 'Remote runner reconnected');
                for (const [runId, listener] of [...this.runs]) {
                    listener.onReconnected?.(message.runs.find(run => run.runId === runId), since, this.reaped.get(runId));
                }
                resolve(channel);
            });
            channel.onClose(reason => {
                clearTimeout(timer);
                if (!welcomed) {
                    reject(new RemoteRunnerTransportError(`Runner ${this.runnerId} closed the connection before the handshake: ${reason}`));
                    return;
                }
                this.lost(channel, reason);
            });
        });
    }

    private receive(channel: InstanceSideChannel, message: RunnerToInstanceMessage): void {
        if (channel !== this.channel) return;
        switch (message.type) {
            case 'response': {
                const pending = this.pending.get(message.id);
                if (!pending) return;
                this.pending.delete(message.id);
                clearTimeout(pending.timer);
                if (message.ok) pending.resolve(message.result);
                else pending.reject(new Error(message.error));
                return;
            }
            case 'event': {
                const listener = this.runs.get(message.runId);
                // A run this side does not hold stays unacknowledged in the runner's spool.
                if (!listener) return;
                if (listener.onRemoved && message.offset === message.end && message.event.kind === 'lifecycle' && message.event.state === 'removed') {
                    listener.onRemoved();
                    return;
                }
                if (message.end <= listener.received) {
                    channel.send({ type: 'ack', runId: message.runId, offset: listener.received });
                    return;
                }
                if (message.offset > listener.received) {
                    // An earlier event was not accepted: this one is neither delivered nor acknowledged
                    // past it. The channel is dropped so the reattach replays from what this side holds.
                    logger.warn({ runner: this.runnerId, run: message.runId, offset: message.offset, expected: listener.received }, 'Remote runner event does not continue the run stream; reattaching to replay it');
                    this.drop('run stream gap');
                    return;
                }
                try {
                    listener.onEvent(message.event, message.offset, message.end);
                } catch (error) {
                    logger.warn({ runner: this.runnerId, run: message.runId, err: error }, 'Remote run event not accepted; it stays unacknowledged on the runner');
                    return;
                }
                listener.received = message.end;
                // Only now, with the pipeline holding the chunk, may the runner drop it from its spool.
                channel.send({ type: 'ack', runId: message.runId, offset: message.end });
                return;
            }
            case 'run-reaped': {
                this.noteReap(message.report);
                channel.send({ type: 'reaped-ack', runId: message.report.runId, reapedAt: message.report.reapedAt });
                this.runs.get(message.report.runId)?.onReaped?.(message.report);
                return;
            }
            case 'forward':
                this.forwards.get(message.forwardId)?.onMessage(message);
                return;
            case 'hello':
                return;
        }
    }

    private noteReap(report: RunnerReapedRun): void {
        this.reaped.set(report.runId, report);
        void this.options.observeReap?.(this.runnerId, report).catch(() => {
            logger.warn({ runner: this.runnerId }, 'Could not record runner lease-reap evidence');
        });
    }

    private lost(channel: InstanceSideChannel, reason: string): void {
        if (this.channel !== channel) return;
        this.channel = undefined;
        const since = this.disconnectedSince ??= this.now();
        logger.warn({ runner: this.runnerId, reason, runs: this.runs.size }, 'Remote runner connection lost');
        for (const [id, pending] of [...this.pending]) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(new RemoteRunnerTransportError(`The connection to runner ${this.runnerId} was lost: ${reason}`));
        }
        for (const forward of [...this.forwards.values()]) forward.onChannelLost();
        for (const listener of [...this.runs.values()]) listener.onDisconnected?.(since, reason);
        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        if (this.closed || this.reconnectTimer || this.runs.size === 0) return;
        const base = this.options.reconnectDelayMs ?? 1_000;
        const delay = Math.min(this.options.maxReconnectDelayMs ?? 15_000, base * 2 ** Math.min(this.reconnectAttempt, 10));
        this.reconnectAttempt++;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (this.closed || this.connected || this.runs.size === 0) return;
            this.ensure().catch(error => {
                logger.debug({ runner: this.runnerId, err: (error as Error).message }, 'Remote runner reconnect failed; retrying');
                this.scheduleReconnect();
            });
        }, delay);
        this.reconnectTimer.unref?.();
    }

    /** An abort stops an unsent request, or abandons its reply; it does not undo an operation on the runner. */
    async request<Op extends RunnerOperation>(
        request: RunnerRequestMap[Op]['request'],
        { timeoutMs, signal, expectedChannel }: { timeoutMs?: number; signal?: AbortSignal; expectedChannel?: InstanceSideChannel } = {},
    ): Promise<RunnerRequestMap[Op]['result']> {
        // A request relying on this channel's negotiation must never reconnect and send on a different one.
        const channel = expectedChannel ?? await (signal ? startupStep(signal, () => this.ensure()) : this.ensure());
        if (expectedChannel && (channel !== this.channel || channel.closed)) {
            throw new RemoteRunnerTransportError(`Runner ${this.runnerId} connection changed before ${request.op}`);
        }
        const id = this.nextId++;
        const send = () => new Promise<RunnerRequestMap[Op]['result']>((resolve, reject) => {
            const pending: PendingRequest = { resolve: resolve as (value: unknown) => void, reject };
            if (timeoutMs) {
                pending.timer = setTimeout(() => {
                    this.pending.delete(id);
                    reject(new RemoteRunnerTransportError(`Runner ${this.runnerId} did not answer ${request.op} within ${timeoutMs} ms`));
                }, timeoutMs);
                pending.timer.unref?.();
            }
            this.pending.set(id, pending);
            channel.send({ type: 'request', id, request });
        });
        try {
            return await (signal ? startupStep(signal, send) : send());
        } finally {
            // Responses and transport errors normally clear this. An aborted or unsendable request cannot receive one.
            clearTimeout(this.pending.get(id)?.timer);
            this.pending.delete(id);
        }
    }

    /** A matching authenticated remove reply confirms physical absence; errors never do. */
    async confirmRemoval(runId: string): Promise<void> {
        const result = await this.request<'remove'>({ op: 'remove', runId }, { timeoutMs: 60_000 });
        if (typeof result?.removed !== 'boolean') throw new RemoteRunnerProtocolError(`Runner ${this.runnerId} gave no removal confirmation`);
    }

    /** Registers a run before its start request, so none of its events is missed. */
    register(runId: string, listener: RunnerRunListener): void {
        this.runs.set(runId, listener);
        if (!this.connected) this.scheduleReconnect();
    }

    unregister(runId: string): void {
        this.runs.delete(runId);
    }

    /** The reap the runner reported for `runId`, if any. */
    reapedRun(runId: string): RunnerReapedRun | undefined {
        return this.reaped.get(runId);
    }

    addForward(forwardId: string, listener: RunnerForwardListener): void {
        this.forwards.set(forwardId, listener);
    }

    removeForward(forwardId: string): void {
        this.forwards.delete(forwardId);
    }

    /** Sends a forward message on the open channel; lost (and reported to the caller) when there is none. */
    sendForward(message: RunnerForwardMessage): boolean {
        if (!this.channel || this.channel.closed) return false;
        this.channel.send(message);
        return true;
    }

    /** Drops the current channel as if the transport had failed (a test seam, and for a stuck channel). */
    drop(reason = 'dropped'): void {
        this.channel?.close(reason);
    }

    close(): void {
        this.closed = true;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        this.channel?.close('runtime closed');
        this.channel = undefined;
        for (const [id, pending] of [...this.pending]) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(new RemoteRunnerTransportError(`The connection to runner ${this.runnerId} is closed`));
        }
    }
}
