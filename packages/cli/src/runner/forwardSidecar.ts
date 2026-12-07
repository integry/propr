/**
 * The loopback forward of a run: a sidecar process started inside the run's
 * network namespace with `docker exec` listens on `127.0.0.1:<port>` there
 * and multiplexes every accepted connection over its stdin and stdout. The
 * runner relays those frames to the instance over the channel. Nothing
 * assumes the container can reach the host's loopback, so it works on Docker
 * Desktop as on Docker Engine.
 *
 * Frame: `type` (1 byte), `connection` (uint32 BE), `length` (uint32 BE), payload.
 */
import type { BackendProcess } from "./backend.js";

/**
 * `end` finishes one direction of a connection (a TCP FIN); `close`, sent only
 * by the sidecar, retires a connection whose socket closed in both directions.
 */
export const FORWARD_FRAME = { listening: 0, open: 1, data: 2, end: 3, close: 4 } as const;
const HEADER_BYTES = 9;

/**
 * The sidecar, run as `node -e <script> <port>` inside the run (ProPR agent
 * images ship Node). Port 0 picks a free port; the first frame reports it.
 */
export const FORWARD_SIDECAR_SCRIPT = `"use strict";
const net = require("net");
const port = Number(process.argv[1] || 0);
const sockets = new Map();
let next = 1;
function send(type, id, payload) {
  const header = Buffer.alloc(${HEADER_BYTES});
  header[0] = type;
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(payload ? payload.length : 0, 5);
  process.stdout.write(payload ? Buffer.concat([header, payload]) : header);
}
// Each direction finishes on its own: the agent's FIN becomes an end frame
// while the instance can still answer, and an end frame from the instance
// half-closes the socket while the agent can still write. A connection is
// retired only once the socket closes, which a close frame reports.
function finishLocal(entry) {
  if (entry.localEnded) return;
  entry.localEnded = true;
  send(${FORWARD_FRAME.end}, entry.id);
}
const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  const entry = { id: next++, socket, localEnded: false };
  sockets.set(entry.id, entry);
  send(${FORWARD_FRAME.open}, entry.id);
  socket.on("data", (data) => send(${FORWARD_FRAME.data}, entry.id, data));
  socket.on("end", () => finishLocal(entry));
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    if (sockets.get(entry.id) !== entry) return;
    sockets.delete(entry.id);
    finishLocal(entry);
    send(${FORWARD_FRAME.close}, entry.id);
  });
});
server.on("error", (error) => { process.stderr.write(String(error && error.message || error) + "\\n"); process.exit(2); });
server.listen(port, "127.0.0.1", () => send(${FORWARD_FRAME.listening}, 0, Buffer.from(String(server.address().port))));
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= ${HEADER_BYTES}) {
    const length = pending.readUInt32BE(5);
    if (pending.length < ${HEADER_BYTES} + length) break;
    const type = pending[0];
    const id = pending.readUInt32BE(1);
    const payload = pending.subarray(${HEADER_BYTES}, ${HEADER_BYTES} + length);
    pending = pending.subarray(${HEADER_BYTES} + length);
    const entry = sockets.get(id);
    if (!entry) continue;
    if (type === ${FORWARD_FRAME.data}) entry.socket.write(payload);
    else if (type === ${FORWARD_FRAME.end}) entry.socket.end();
  }
});
process.stdin.on("end", () => process.exit(0));
`;

export function forwardSidecarCommand(port: number): string[] {
  return ["node", "-e", FORWARD_SIDECAR_SCRIPT, String(port)];
}

export function encodeForwardFrame(type: number, connection: number, payload?: Uint8Array): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = type;
  header.writeUInt32BE(connection, 1);
  header.writeUInt32BE(payload?.length ?? 0, 5);
  return payload?.length ? Buffer.concat([header, Buffer.from(payload)]) : header;
}

export interface ForwardRelayHandlers {
  onOpen(connection: number): void;
  onData(connection: number, data: Buffer): void;
  onEnd(connection: number): void;
}

/** The runner's end of one sidecar: frames in, frames out. */
export class ForwardRelay {
  readonly ready: Promise<number>;
  private pending = Buffer.alloc(0);
  private closed = false;
  private resolveReady!: (port: number) => void;
  private rejectReady!: (error: Error) => void;
  /**
   * Connections the sidecar still holds, with whether each direction ended:
   * `local` from the run to the instance, `remote` from the instance to the run.
   */
  private readonly open = new Map<number, { localEnded: boolean; remoteEnded: boolean }>();

  constructor(private readonly sidecar: BackendProcess, private readonly handlers: ForwardRelayHandlers) {
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    let stderr = "";
    sidecar.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    sidecar.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    void sidecar.exited.then((code) => {
      this.rejectReady(new Error(`Forward sidecar exited (${code ?? "signal"})${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
      this.shutdown();
    });
  }

  /** Bytes from the instance to a connection inside the run. */
  write(connection: number, data: Uint8Array): void {
    const state = this.open.get(connection);
    if (this.closed || !state || state.remoteEnded) return;
    this.sidecar.stdin.write(encodeForwardFrame(FORWARD_FRAME.data, connection, data));
  }

  /**
   * The instance finished sending on a connection. Bytes from the run keep
   * flowing until the run's side ends too.
   */
  end(connection: number): void {
    const state = this.open.get(connection);
    if (this.closed || !state || state.remoteEnded) return;
    state.remoteEnded = true;
    this.sidecar.stdin.write(encodeForwardFrame(FORWARD_FRAME.end, connection));
  }

  close(): void {
    if (this.closed) return;
    this.sidecar.stdin.end();
    this.sidecar.kill();
    this.shutdown();
  }

  private shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [connection, state] of this.open) if (!state.localEnded) this.handlers.onEnd(connection);
    this.open.clear();
  }

  private receive(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= HEADER_BYTES) {
      const length = this.pending.readUInt32BE(5);
      if (this.pending.length < HEADER_BYTES + length) return;
      const type = this.pending[0];
      const connection = this.pending.readUInt32BE(1);
      const payload = Buffer.from(this.pending.subarray(HEADER_BYTES, HEADER_BYTES + length));
      this.pending = this.pending.subarray(HEADER_BYTES + length);
      if (type === FORWARD_FRAME.listening) this.resolveReady(Number(payload.toString("utf8")));
      else if (this.closed) continue;
      else if (type === FORWARD_FRAME.open) { this.open.set(connection, { localEnded: false, remoteEnded: false }); this.handlers.onOpen(connection); }
      else if (type === FORWARD_FRAME.data) { if (this.open.get(connection)?.localEnded === false) this.handlers.onData(connection, payload); }
      else if (type === FORWARD_FRAME.end) this.endLocal(connection);
      else if (type === FORWARD_FRAME.close) { this.endLocal(connection); this.open.delete(connection); }
    }
  }

  /** The run's side of a connection finished sending; reported to the instance once. */
  private endLocal(connection: number): void {
    const state = this.open.get(connection);
    if (!state || state.localEnded) return;
    state.localEnded = true;
    this.handlers.onEnd(connection);
  }
}
