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
 * Bytes from the instance one connection may hold unwritten inside the run (its
 * agent not reading them); past it the connection is ended with a reason. The
 * instance has no way to be told to slow down, so a bound is all there is.
 */
export const FORWARD_CONNECTION_BUFFER_BYTES = 8 * 1024 * 1024;
/** Bytes from the instance the runner may hold unwritten to a sidecar; past it the whole forward is ended. */
export const FORWARD_SIDECAR_BUFFER_BYTES = 16 * 1024 * 1024;
/**
 * Connections the sidecar holds unannounced while its output is backed up;
 * past it a new connection is refused (closed at once), so connection churn
 * cannot grow the frames waiting on a runner that stopped reading.
 */
export const FORWARD_WAITING_CONNECTIONS = 64;

/**
 * The sidecar, run as `node -e <script> <port> [connection buffer bytes]`
 * inside the run (ProPR agent images ship Node). Port 0 picks a free port;
 * the first frame reports it.
 */
export const FORWARD_SIDECAR_SCRIPT = `"use strict";
const net = require("net");
const port = Number(process.argv[1] || 0);
const connectionLimit = Number(process.argv[2]) || ${FORWARD_CONNECTION_BUFFER_BYTES};
const sockets = new Map();
let next = 1;
// Bytes towards the instance go out only as fast as the runner reads them:
// while stdout is backed up every socket is paused, so the agent's writes
// meet TCP backpressure instead of growing this process's memory. New
// connections are not announced meanwhile either: a bounded few wait (paused,
// without frames) until stdout drains, and any more are refused, so the
// frames still owed while blocked are at most an end and a close per socket.
let stdoutBlocked = false;
const waiting = [];
function send(type, id, payload) {
  const header = Buffer.alloc(${HEADER_BYTES});
  header[0] = type;
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(payload ? payload.length : 0, 5);
  if (process.stdout.write(payload ? Buffer.concat([header, payload]) : header) || stdoutBlocked) return;
  stdoutBlocked = true;
  for (const entry of sockets.values()) entry.socket.pause();
  process.stdout.once("drain", () => {
    stdoutBlocked = false;
    for (const entry of sockets.values()) entry.socket.resume();
    while (waiting.length > 0 && !stdoutBlocked) {
      const socket = waiting.shift();
      if (!socket.destroyed) admit(socket);
    }
  });
}
// Each direction finishes on its own: the agent's FIN becomes an end frame
// while the instance can still answer, and an end frame from the instance
// half-closes the socket while the agent can still write. A connection is
// retired only once the socket closes, which a close frame reports (with
// the reason when this process ended it or its socket failed).
function finishLocal(entry) {
  if (entry.localEnded) return;
  entry.localEnded = true;
  send(${FORWARD_FRAME.end}, entry.id);
}
function admit(socket) {
  const entry = { id: next++, socket, localEnded: false, reason: "" };
  sockets.set(entry.id, entry);
  // Announcing it may itself back stdout up, which pauses every socket, this one included.
  send(${FORWARD_FRAME.open}, entry.id);
  socket.on("data", (data) => send(${FORWARD_FRAME.data}, entry.id, data));
  socket.on("end", () => finishLocal(entry));
  // A socket that failed (a reset, say) did not end normally, even after the agent's FIN: its
  // error is the reason its close frame carries, so the instance stops sending.
  socket.on("error", (error) => {
    if (!entry.reason) entry.reason = "the forwarded connection was ended: its socket failed (" + (error && (error.code || error.message) || "error") + ")";
  });
  socket.on("close", () => {
    if (sockets.get(entry.id) !== entry) return;
    sockets.delete(entry.id);
    // A connection this process ended, or whose socket failed, goes out as one close frame carrying the reason, which ends it for the instance.
    if (!entry.reason) finishLocal(entry);
    send(${FORWARD_FRAME.close}, entry.id, entry.reason ? Buffer.from(entry.reason) : undefined);
  });
  if (stdoutBlocked) socket.pause();
  else socket.resume();
}
const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
  socket.on("error", () => socket.destroy());
  if (!stdoutBlocked) return admit(socket);
  if (waiting.length >= ${FORWARD_WAITING_CONNECTIONS}) return void socket.destroy();
  waiting.push(socket);
  // One that goes away before it was announced leaves no trace on the instance.
  socket.once("close", () => {
    const index = waiting.indexOf(socket);
    if (index >= 0) waiting.splice(index, 1);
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
    if (type === ${FORWARD_FRAME.data}) {
      if (entry.socket.destroyed) continue;
      entry.socket.write(payload);
      // Stdin is shared by every connection, so it is never paused for one; a connection whose agent stops reading is ended instead.
      if (entry.socket.writableLength > connectionLimit) {
        entry.reason = "the forwarded connection was ended: more than " + connectionLimit + " bytes from the instance were waiting for the agent to read them";
        entry.socket.destroy();
      }
    } else if (type === ${FORWARD_FRAME.end}) entry.socket.end();
  }
});
process.stdin.on("end", () => process.exit(0));
`;

export function forwardSidecarCommand(port: number, connectionBufferBytes = FORWARD_CONNECTION_BUFFER_BYTES): string[] {
  return ["node", "-e", FORWARD_SIDECAR_SCRIPT, String(port), String(connectionBufferBytes)];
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
  /**
   * The run's side of a connection finished sending; `reason` says why when it was ended
   * abnormally. A connection whose run side already ended normally (a half-close) is reported
   * once more, with the reason, when it is then ended abnormally: the instance must stop sending.
   */
  onEnd(connection: number, reason?: string): void;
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
  private readonly open = new Map<number, { localEnded: boolean; remoteEnded: boolean; aborted?: boolean }>();

  private failure: string | undefined;

  constructor(
    private readonly sidecar: BackendProcess,
    private readonly handlers: ForwardRelayHandlers,
    private readonly sidecarBufferBytes = FORWARD_SIDECAR_BUFFER_BYTES,
  ) {
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    let stderr = "";
    sidecar.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    sidecar.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    void sidecar.exited.then((code) => {
      const exit = `exited (${code ?? "signal"})${stderr.trim() ? `: ${stderr.trim()}` : ""}`;
      this.rejectReady(new Error(`Forward sidecar ${exit}`));
      // A sidecar that exits without the runner closing it ends every connection abnormally, including one
      // the run already half-closed: the instance must stop sending on it.
      if (!this.closed) this.failure ??= `the forward was ended: its sidecar ${exit}`;
      this.shutdown();
    });
  }

  /** Bytes from the instance to a connection inside the run. */
  write(connection: number, data: Uint8Array): void {
    const state = this.open.get(connection);
    if (this.closed || !state || state.remoteEnded) return;
    this.sidecar.stdin.write(encodeForwardFrame(FORWARD_FRAME.data, connection, data));
    // The instance cannot be told to slow down, so what the sidecar has not taken yet is bounded instead.
    if (this.sidecar.stdin.writableLength > this.sidecarBufferBytes) {
      this.fail(`the forward was ended: more than ${this.sidecarBufferBytes} bytes from the instance were waiting for the run to take them`);
    }
  }

  /**
   * Stops (and resumes) reading what the run sends, while the instance's
   * channel is backed up: the sidecar then stops reading its connections, so
   * the agent's writes meet TCP backpressure instead of growing a buffer.
   */
  pause(): void { if (!this.closed) this.sidecar.stdout.pause(); }
  resume(): void { if (!this.closed) this.sidecar.stdout.resume(); }

  /** Ends the forward and every connection on it, reporting `reason` for each. */
  private fail(reason: string): void {
    if (this.closed) return;
    this.failure = reason;
    this.close();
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
    // A connection the run already half-closed is still told when the whole forward failed.
    for (const [connection, state] of this.open) {
      if (!state.localEnded || (this.failure && !state.aborted)) this.handlers.onEnd(connection, this.failure);
    }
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
      else if (type === FORWARD_FRAME.close) { this.endLocal(connection, payload.length ? payload.toString("utf8") : undefined); this.open.delete(connection); }
    }
  }

  /**
   * The run's side of a connection finished sending, reported to the instance once; an abnormal
   * end (with its reason) is reported even after a normal one, once.
   */
  private endLocal(connection: number, reason?: string): void {
    const state = this.open.get(connection);
    if (!state) return;
    if (state.localEnded && (!reason || state.aborted)) return;
    state.localEnded = true;
    if (reason) state.aborted = true;
    this.handlers.onEnd(connection, reason);
  }
}
