import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream';
import WebSocket, { WebSocketServer, createWebSocketStream } from 'ws';
import {
  RUNNER_CONNECT_PATH,
  RUNNER_SESSION_SUBPROTOCOL,
  parseRunnerInternalPath,
  type RunnerChannelKind,
} from '@propr/shared';
import { RUNNER_LOGIN_UNSUPPORTED_STATUS, RUNNER_PROBE_UNSUPPORTED_STATUS, RunnerNotConnectedError, verifyRunnerChannelRequest, type RunnerSessionHub } from '@propr/core';

/**
 * The runner WebSocket endpoints, separate from the dashboard's Socket.IO
 * service and with their own authentication:
 *
 *   - `RUNNER_CONNECT_PATH`: a runner's dial-out session. The socket's bytes
 *     carry SSH; the runner session hub authenticates the runner by its
 *     enrolled key. No session cookie or API token is involved.
 *   - `/api/internal/runners/:id/channel`: a worker in another process opens a
 *     protocol connection to a runner whose session this process holds. The
 *     request is signed with `SYSTEM_TASK_SECRET`; the socket is spliced to a
 *     new channel on the runner's session.
 *   - `/api/internal/runners/:id/probe`: the same, spliced to a probe channel
 *     (answers `probe-image` only, beside the protocol connection, which it
 *     never replaces). Refused with HTTP 501 when the runner offers none.
 *   - `/api/internal/runners/:id/login`: the same authentication, but only
 *     interactive logins on a separate, non-replacing channel.
 *
 * Upgrades are handled on the HTTP server directly, never through the Express
 * pipeline, so runner sessions and their keepalives are not idle-shutdown
 * activity: a connected idle runner does not keep the control plane awake.
 */

export interface RunnerSocketOptions {
  hub: RunnerSessionHub;
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Largest WebSocket message accepted (SSH packets are far smaller). */
  maxPayloadBytes?: number;
}

function refuseUpgrade(socket: Duplex, status: number, message: string): void {
  const body = JSON.stringify({ error: message });
  const text = { 401: 'Unauthorized', 409: 'Conflict', 501: 'Not Implemented' }[status] ?? 'Bad Request';
  socket.end(`HTTP/1.1 ${status} ${text}\r\n`
    + 'Content-Type: application/json\r\nConnection: close\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

function requestPath(request: IncomingMessage): string {
  try {
    return new URL(request.url ?? '/', 'http://runner.invalid').pathname;
  } catch {
    return '';
  }
}

/** Handles runner upgrades on `server`; other upgrades (Socket.IO) are left to their own listeners. */
export function attachRunnerSockets(server: HttpServer, options: RunnerSocketOptions): { close(): void } {
  const environment = options.environment ?? process.env;
  const now = options.now ?? Date.now;
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: options.maxPayloadBytes ?? 4 * 1024 * 1024,
    handleProtocols: protocols => protocols.has(RUNNER_SESSION_SUBPROTOCOL) ? RUNNER_SESSION_SUBPROTOCOL : false,
  });

  const acceptRunner = (socket: WebSocket) => {
    const stream = createWebSocketStream(socket);
    // ws only ends the stream's readable side when the WebSocket closes; it emits
    // 'close' once something destroys it. Without this the SSH session, and every
    // protocol channel a worker holds on it, outlives a runner that went away:
    // after the runner process restarts, requests on the old channel are never
    // answered (runs hang, the runner's capacity is never read).
    socket.once('close', () => stream.destroy());
    options.hub.acceptSocket(stream, {
      close: (code, reason) => {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason.slice(0, 120));
      },
    });
  };

  const spliceChannel = async (socket: WebSocket, runnerId: string, kind: RunnerChannelKind) => {
    const stream = createWebSocketStream(socket);
    stream.on('error', () => undefined);
    try {
      const channel = await options.hub.openStream(runnerId, kind);
      channel.on('error', () => undefined);
      pipeline(stream, channel, () => undefined);
      pipeline(channel, stream, () => undefined);
    } catch (error) {
      socket.close(error instanceof RunnerNotConnectedError ? 4404 : 1011, error instanceof Error ? error.message.slice(0, 120) : 'Runner channel failed');
    }
  };

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = requestPath(request);
    if (path === RUNNER_CONNECT_PATH) {
      wss.handleUpgrade(request, socket, head, acceptRunner);
      return;
    }
    const internal = parseRunnerInternalPath(path);
    if (internal === null) return;
    const { runnerId, kind } = internal;
    if (!verifyRunnerChannelRequest(runnerId, request.headers, environment, now())) {
      refuseUpgrade(socket, 401, 'Runner channel requests must be signed with the system secret');
      return;
    }
    if (!options.hub.hasSession(runnerId)) {
      refuseUpgrade(socket, 409, `This API process holds no session of runner ${runnerId}`);
      return;
    }
    if (kind === 'login') {
      void options.hub.offersLoginChannel(runnerId).then((offered) => {
        if (socket.destroyed) return;
        if (!offered) refuseUpgrade(socket, RUNNER_LOGIN_UNSUPPORTED_STATUS, `Runner ${runnerId} does not offer a dedicated login channel`);
        else wss.handleUpgrade(request, socket, head, ws => void spliceChannel(ws, runnerId, kind));
      });
      return;
    }
    if (kind === 'probe') {
      void options.hub.offersProbeChannel(runnerId).then((offered) => {
        if (socket.destroyed) return;
        if (!offered) refuseUpgrade(socket, RUNNER_PROBE_UNSUPPORTED_STATUS, `Runner ${runnerId} does not offer a probe channel`);
        else wss.handleUpgrade(request, socket, head, ws => void spliceChannel(ws, runnerId, kind));
      });
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => void spliceChannel(ws, runnerId, kind));
  };

  server.on('upgrade', onUpgrade);
  return {
    close() {
      server.off('upgrade', onUpgrade);
      wss.close();
    },
  };
}
