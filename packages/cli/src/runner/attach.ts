/**
 * The attach endpoint of a supervising runner process: a private local
 * socket (a named pipe on Windows) through which a replacement
 * `propr runner run` for the same state directory hands its instance
 * connection to the process that owns the directory. Only one process may
 * write a state directory, so a replacement started while the earlier
 * process still supervises runs (during the grace window after its channel
 * dropped, say) relays its channel to that process instead of being refused:
 * the instance reconnects, resumes output from its offsets and renews leases
 * exactly as on any reconnect.
 *
 * The endpoint is recorded in the state directory (owner-only, like the rest
 * of it), and a Unix socket lives inside the state directory, or inside a
 * private temporary directory when that path is too long for a socket.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { platform, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isRunnerToInstanceMessage, type RunnerSideChannel } from "@propr/shared";
import { createStreamRunnerChannel } from "./stdioChannel.js";

const ENDPOINT_FILE = "attach.json";
const SOCKET_NAME = "attach.sock";
/** Below the shortest platform limit on a Unix socket path (104 bytes on macOS, including the terminator). */
const MAX_SOCKET_PATH_BYTES = 100;
/** Bytes the relay may hold unsent in either direction; see {@link attachToSupervisor}. */
export const ATTACH_RELAY_BUFFER_BYTES = 16 * 1024 * 1024;

interface EndpointRecord {
  path: string;
}

export interface AttachEndpoint {
  readonly path: string;
  /** Stops accepting connections at once (connections already accepted are left to their channels) and removes the endpoint. */
  close(): void;
}

function socketPath(stateDir: string): { path: string; privateDir?: string } {
  // Absolute, so the recorded endpoint means the same socket to a replacement started from any working directory.
  const directory = resolve(stateDir);
  if (platform() === "win32") {
    const digest = createHash("sha256").update(directory).digest("hex").slice(0, 16);
    return { path: `\\\\?\\pipe\\propr-runner-${digest}-${randomUUID()}` };
  }
  const preferred = join(directory, SOCKET_NAME);
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return { path: preferred };
  // Created owner-only (mode 0700) by mkdtemp: no other user can reach the socket.
  const privateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  return { path: join(privateDir, SOCKET_NAME), privateDir };
}

/**
 * Opens the attach endpoint of the process owning `stateDir` (the caller must own it).
 * Every accepted connection is handed over as a runner-side channel.
 */
export async function openAttachEndpoint(stateDir: string, onChannel: (channel: RunnerSideChannel) => void): Promise<AttachEndpoint> {
  const { path, privateDir } = socketPath(stateDir);
  // A socket left by an owner that died: this process owns the directory now.
  if (!privateDir && platform() !== "win32") rmSync(path, { force: true });
  const server: Server = createServer((socket: Socket) => {
    const channel = createStreamRunnerChannel(socket, socket);
    socket.on("close", () => channel.close("attached connection closed"));
    channel.onClose(() => { if (!socket.destroyed) socket.end(); });
    onChannel(channel);
  });
  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolveListen(); });
    });
  } catch (error) {
    if (privateDir) rmSync(privateDir, { recursive: true, force: true });
    throw error;
  }
  const recordPath = join(stateDir, ENDPOINT_FILE);
  const temporary = `${recordPath}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify({ path } satisfies EndpointRecord), { mode: 0o600 });
  renameSync(temporary, recordPath);
  let closed = false;
  return {
    path,
    close() {
      if (closed) return;
      closed = true;
      server.close();
      try {
        const record = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<EndpointRecord>;
        if (record.path === path) rmSync(recordPath, { force: true });
      } catch { /* already gone */ }
      if (privateDir) rmSync(privateDir, { recursive: true, force: true });
      else if (platform() !== "win32") rmSync(path, { force: true });
    },
  };
}

/** How an attempt to attach to a supervising runner ended. */
export type AttachOutcome =
  /** The supervising process answered; the relay ran until either side closed. */
  | "relayed"
  /** No supervising process answered (none listening, or it closed before saying `hello`). */
  | "unavailable";

/**
 * Relays `channel` (the instance's connection) to the runner process supervising `stateDir`,
 * until either side closes. The supervising process speaks the protocol from its `hello` on;
 * this process only carries messages.
 *
 * The relay holds no more than `bufferBytes` unsent in either direction.
 * Towards the instance it stops reading the supervisor while the channel is
 * backed up, so the supervisor's own bound (forwards pause) takes effect;
 * towards the supervisor, whose reading this process cannot slow the
 * instance for, a backlog past the bound ends the relay with a reason, and
 * the instance reconnects as after any dropped connection.
 */
export function attachToSupervisor(
  stateDir: string,
  channel: RunnerSideChannel,
  bufferBytes = ATTACH_RELAY_BUFFER_BYTES,
): Promise<AttachOutcome> {
  let record: Partial<EndpointRecord> | null = null;
  try { record = JSON.parse(readFileSync(join(stateDir, ENDPOINT_FILE), "utf8")) as Partial<EndpointRecord>; } catch { /* none */ }
  const path = record?.path;
  // Only an absolute path names the supervisor's socket regardless of this process's working directory.
  if (typeof path !== "string" || !isAbsolute(path) || channel.closed) return Promise.resolve("unavailable");
  return new Promise((resolveOutcome) => {
    let answered = false;
    let active = true;
    let overflowed = false;
    let pending = "";
    const decoder = new StringDecoder("utf8");
    const socket = createConnection(path);
    const finish = () => {
      if (!active) return;
      active = false;
      if (!socket.destroyed) socket.destroy();
      // Once the supervising process answered, its going away ends this connection as a runner exiting would.
      if (answered) channel.close("the supervising runner process closed the connection");
      resolveOutcome(answered ? "relayed" : "unavailable");
    };
    socket.on("data", (chunk: Buffer) => {
      if (!active) return;
      pending += decoder.write(chunk);
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
        if (!line) continue;
        let message: unknown;
        try { message = JSON.parse(line); } catch { continue; }
        if (!isRunnerToInstanceMessage(message)) continue;
        answered = true;
        channel.send(message);
      }
      if (channel.whenDrained && (channel.bufferedBytes ?? 0) > bufferBytes && !socket.isPaused()) {
        socket.pause();
        channel.whenDrained(() => { if (active) socket.resume(); });
      }
    });
    socket.on("error", finish);
    socket.on("close", finish);
    // The instance speaks only after `hello`; anything it sends is passed on while the relay lasts.
    channel.onMessage((message) => {
      if (!active || socket.destroyed) return;
      socket.write(`${JSON.stringify(message)}\n`);
      if (socket.writableLength > bufferBytes) {
        overflowed = true;
        channel.close(`the attach relay was ended: more than ${bufferBytes} bytes were waiting for the supervising runner process to read them`);
      }
    });
    channel.onClose(() => {
      if (!active) return;
      // A backlog the supervisor never read is dropped, not delivered after the instance was told the relay ended.
      if (overflowed) { finish(); return; }
      // Half-closed: the supervising process sees the connection end and treats it as a dropped channel.
      socket.end();
    });
  });
}
