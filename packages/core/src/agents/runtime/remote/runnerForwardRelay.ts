/**
 * The worker end of a run's loopback forward on a remote runner: each
 * connection the agent opens on the forward listener inside the run arrives
 * as forward messages on the runner connection and is relayed here to the
 * internal ProPR API over plain TCP (the target is checked by
 * `runnerMcpForwardTarget`: plain http on an internal address).
 */
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import type { RunnerForwardMessage } from '@propr/shared';
import logger from '../../../utils/logger.js';
import type { RemoteRunnerConnection } from './runnerConnection.js';
import { RUNNER_MCP_FORWARD_PORT, type RunnerMcpForwardTarget } from './runnerMcpForwardConfig.js';

export interface RunnerForwardRelayOptions {
    connection: RemoteRunnerConnection;
    runId: string;
    target: RunnerMcpForwardTarget;
    /** Test seam: opens the worker's connection to the target. */
    connectTarget?: (target: RunnerMcpForwardTarget) => net.Socket;
}

export class RunnerForwardRelay {
    readonly forwardId = `mcp-${randomUUID()}`;
    private readonly sockets = new Map<number, net.Socket>();
    private open = false;
    /** Connections relayed so far (for diagnostics and tests). */
    connections = 0;

    constructor(private readonly options: RunnerForwardRelayOptions) {}

    /** Opens the forward listener inside the run (again after a reconnect: a dropped channel closes it on the runner). */
    async start(): Promise<number> {
        const { connection, runId } = this.options;
        connection.addForward(this.forwardId, {
            onMessage: message => this.receive(message),
            onChannelLost: () => this.dropConnections(),
        });
        this.open = true;
        try {
            const result = await connection.request<'open-forward'>({ op: 'open-forward', runId, forwardId: this.forwardId, port: RUNNER_MCP_FORWARD_PORT }, { timeoutMs: 60_000 });
            return result.port;
        } catch (error) {
            connection.removeForward(this.forwardId);
            this.open = false;
            throw error;
        }
    }

    private receive(message: RunnerForwardMessage): void {
        if (!this.open) return;
        const { connectionId } = message;
        if (message.action === 'open') {
            const socket = (this.options.connectTarget ?? (target => net.connect({ host: target.host, port: target.port })))(this.options.target);
            this.connections++;
            this.sockets.set(connectionId, socket);
            socket.on('data', (data: Buffer) => {
                this.options.connection.sendForward({ type: 'forward', forwardId: this.forwardId, connectionId, action: 'data', dataBase64: data.toString('base64') });
            });
            socket.on('end', () => {
                this.options.connection.sendForward({ type: 'forward', forwardId: this.forwardId, connectionId, action: 'end' });
            });
            socket.on('error', (error: Error) => {
                logger.debug({ run: this.options.runId, connectionId, err: error.message }, 'Runner forward upstream connection failed');
                if (this.sockets.get(connectionId) === socket) this.sockets.delete(connectionId);
                this.options.connection.sendForward({ type: 'forward', forwardId: this.forwardId, connectionId, action: 'end', reason: error.message });
            });
            socket.on('close', () => { if (this.sockets.get(connectionId) === socket) this.sockets.delete(connectionId); });
            return;
        }
        const socket = this.sockets.get(connectionId);
        if (!socket) return;
        if (message.action === 'data' && message.dataBase64) socket.write(Buffer.from(message.dataBase64, 'base64'));
        else if (message.action === 'end') {
            if (message.reason) socket.destroy();
            else socket.end();
        }
    }

    private dropConnections(): void {
        for (const socket of this.sockets.values()) socket.destroy();
        this.sockets.clear();
    }

    async close(): Promise<void> {
        if (!this.open) return;
        this.open = false;
        this.dropConnections();
        this.options.connection.removeForward(this.forwardId);
        if (this.options.connection.connected) {
            await this.options.connection.request<'close-forward'>({ op: 'close-forward', runId: this.options.runId, forwardId: this.forwardId }, { timeoutMs: 10_000 }).catch(() => {});
        }
    }
}
