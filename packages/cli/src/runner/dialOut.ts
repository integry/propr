/**
 * The runner side of the dial-out transport. The runner connects out to the
 * instance over a WebSocket and holds the connection; nothing listens on the
 * runner host. Inside the WebSocket it runs an SSH client: the instance proves
 * it holds the host key pinned at enrolment, and the runner authenticates with
 * its enrolled key as user = its runner id. It then asks for a remote forward
 * of a virtual address, so every protocol connection the instance opens to it
 * arrives as a channel inside this session.
 *
 * The connection is kept up: keepalives go both ways, and a dropped, silent or
 * stopped session is reconnected with exponential backoff. A jump of the wall
 * clock (the machine slept) drops the old session, which the sleep killed in
 * all likelihood, and reconnects at once.
 */
import type { Duplex } from "node:stream";
import ssh2 from "ssh2";
import WebSocket, { createWebSocketStream } from "ws";
import {
  DEFAULT_RUNNER_KEEPALIVE_COUNT_MAX,
  DEFAULT_RUNNER_KEEPALIVE_INTERVAL_MS,
  RUNNER_CONNECT_PATH,
  RUNNER_SESSION_CLOSE,
  RUNNER_SESSION_FORWARD_HOST,
  RUNNER_SESSION_FORWARD_PORT,
  RUNNER_SESSION_PROBE_PORT,
  RUNNER_SESSION_LOGIN_PORT,
  RUNNER_SESSION_SUBPROTOCOL,
} from "@propr/shared";

const { Client } = ssh2;

export type DialOutState = "connecting" | "connected" | "waiting" | "refused" | "stopped";

export interface DialOutStatus {
  state: DialOutState;
  since: number;
  /** Consecutive attempts that did not establish a session. */
  failures: number;
  /** When the next attempt starts, while waiting. */
  nextAttemptAt?: number;
  lastError?: string;
}

/** The instance refused this runner (wrong key, unknown, revoked) or proved to be another instance. */
export class DialOutRefusedError extends Error {}

export interface DialOutOptions {
  instanceUrl: string;
  runnerId: string;
  /** The runner's private key in OpenSSH format. */
  privateKey: string;
  /** The SSH blob of the instance host key pinned at enrolment. */
  hostKeyBlob: Buffer;
  /** Receives each protocol connection the instance opens. */
  onChannel: (stream: Duplex) => void;
  /** Receives each probe channel the instance opens (answers `probe-image` only, beside the protocol connection); none are offered without it. */
  onProbeChannel?: (stream: Duplex) => void;
  onLoginChannel?: (stream: Duplex) => void;
  log: (line: string) => void;
  onStatus?: (status: DialOutStatus) => void;
  keepaliveIntervalMs?: number;
  keepaliveCountMax?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** A session that lasted this long resets the backoff. */
  stableSessionMs?: number;
  /** How often the wall clock is checked for a jump (sleep). */
  clockTickMs?: number;
  /** A tick this much later than expected counts as the machine having slept. */
  clockJumpMs?: number;
  /** Deadline for the WebSocket and SSH handshakes. */
  handshakeTimeoutMs?: number;
  now?: () => number;
  random?: () => number;
}

interface AttemptOutcome {
  established: boolean;
  startedAt: number;
  error?: string;
  refused?: string;
}

/** The WebSocket URL of the runner endpoint for an instance base URL. */
export function runnerConnectUrl(instanceUrl: string): string {
  const url = new URL(RUNNER_CONNECT_PATH, `${instanceUrl.replace(/\/+$/, "")}/`);
  const base = new URL(instanceUrl);
  // Keep a path prefix the instance is served under (for example behind a proxy).
  if (base.pathname !== "/" && base.pathname !== "") url.pathname = `${base.pathname.replace(/\/+$/, "")}${RUNNER_CONNECT_PATH}`;
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** Full jitter backoff: a random delay up to `min(max, initial * 2^failures)`, at least a quarter of it. */
export function backoffDelay(failures: number, initialMs: number, maxMs: number, random: () => number = Math.random): number {
  const ceiling = Math.min(maxMs, initialMs * 2 ** Math.max(0, failures - 1));
  return Math.round(ceiling * (0.25 + 0.75 * random()));
}

export class DialOutConnector {
  private stopped = false;
  private failures = 0;
  private current?: { socket: WebSocket; client?: InstanceType<typeof Client> };
  private wake?: () => void;
  private clockTimer?: NodeJS.Timeout;
  private lastTick = 0;
  private statusValue: DialOutStatus;

  constructor(private readonly options: DialOutOptions) {
    this.statusValue = { state: "connecting", since: this.now(), failures: 0 };
  }

  private now(): number { return (this.options.now ?? Date.now)(); }

  get status(): DialOutStatus { return { ...this.statusValue }; }

  private setStatus(state: DialOutState, extra: Partial<DialOutStatus> = {}): void {
    const since = state === this.statusValue.state ? this.statusValue.since : this.now();
    this.statusValue = { state, since, failures: this.failures, ...extra };
    this.options.onStatus?.(this.status);
  }

  /**
   * Connects and keeps reconnecting until {@link stop}. Rejects with
   * {@link DialOutRefusedError} when the instance refuses the runner.
   */
  async run(): Promise<void> {
    this.startClockWatch();
    try {
      const initial = this.options.initialBackoffMs ?? 1_000;
      const max = this.options.maxBackoffMs ?? 60_000;
      const stable = this.options.stableSessionMs ?? 60_000;
      while (!this.stopped) {
        this.setStatus("connecting", this.statusValue.lastError ? { lastError: this.statusValue.lastError } : {});
        const outcome = await this.attempt();
        if (this.stopped) break;
        if (outcome.refused) {
          this.setStatus("refused", { lastError: outcome.refused });
          throw new DialOutRefusedError(outcome.refused);
        }
        if (outcome.established && this.now() - outcome.startedAt >= stable) this.failures = 0;
        this.failures++;
        const delay = backoffDelay(this.failures, initial, max, this.options.random);
        this.options.log(`Session ${outcome.established ? "ended" : "failed"}${outcome.error ? `: ${outcome.error}` : ""}; reconnecting in ${Math.round(delay / 100) / 10}s`);
        this.setStatus("waiting", { nextAttemptAt: this.now() + delay, ...(outcome.error ? { lastError: outcome.error } : {}) });
        await this.pause(delay);
      }
    } finally {
      if (this.clockTimer) clearInterval(this.clockTimer);
      if (this.statusValue.state !== "refused") this.setStatus("stopped");
    }
  }

  /** Ends the session and the reconnect loop. */
  stop(): void {
    this.stopped = true;
    this.current?.client?.end();
    this.current?.socket.close(1000, "runner stopping");
    this.wake?.();
  }

  /** Drops the current session (if any) and reconnects without waiting out the backoff. */
  reconnectNow(reason: string): void {
    this.options.log(`Reconnecting at once: ${reason}`);
    this.failures = 0;
    if (this.current) this.current.socket.terminate();
    this.wake?.();
  }

  private pause(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); resolve(); }
      this.wake = () => { this.wake = undefined; done(); };
    });
  }

  private startClockWatch(): void {
    const tick = this.options.clockTickMs ?? 5_000;
    const jump = this.options.clockJumpMs ?? 20_000;
    this.lastTick = this.now();
    this.clockTimer = setInterval(() => {
      const current = this.now();
      const late = current - this.lastTick - tick;
      this.lastTick = current;
      if (late >= jump) this.reconnectNow(`the clock jumped ${Math.round(late / 1000)}s (the machine slept)`);
    }, tick);
    this.clockTimer.unref();
  }

  private attempt(): Promise<AttemptOutcome> {
    const startedAt = this.now();
    const handshakeTimeout = this.options.handshakeTimeoutMs ?? 20_000;
    return new Promise(resolve => {
      let settled = false;
      let established = false;
      let error: string | undefined;
      let refused: string | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.current = undefined;
        resolve({ established, startedAt, ...(error ? { error } : {}), ...(refused ? { refused } : {}) });
      };
      const socket = new WebSocket(runnerConnectUrl(this.options.instanceUrl), RUNNER_SESSION_SUBPROTOCOL, {
        handshakeTimeout,
        perMessageDeflate: false,
      });
      this.current = { socket };
      socket.on("unexpected-response", (_request, response) => {
        error = `the instance answered HTTP ${response.statusCode} instead of opening the runner session`;
        socket.terminate();
      });
      socket.on("error", (cause: Error) => { error ??= cause.message; });
      socket.on("close", (code: number, reason: Buffer) => {
        const text = reason.toString();
        if (code === RUNNER_SESSION_CLOSE.refused) refused = text || "The instance refused this runner";
        else if (code !== 1000 && code !== 1005 && code !== 1006) error ??= `closed by the instance (${code}${text ? ` ${text}` : ""})`;
        finish();
      });
      socket.on("open", () => {
        const stream = createWebSocketStream(socket);
        stream.on("error", () => undefined);
        const client = new Client();
        this.current = { socket, client };
        client.on("ready", () => {
          // Asked for before the protocol forward, so the instance knows whether it is offered once that is ready.
          // An instance that predates probe channels refuses it; the session goes on without.
          if (this.options.onLoginChannel) client.forwardIn(RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_LOGIN_PORT, () => undefined);
          if (this.options.onProbeChannel) client.forwardIn(RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_PROBE_PORT, () => undefined);
          client.forwardIn(RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, (forwardError) => {
            if (forwardError) {
              error = `the instance refused the protocol forward: ${forwardError.message}`;
              client.end();
              return;
            }
            established = true;
            this.options.log(`Connected to ${this.options.instanceUrl} as runner ${this.options.runnerId}`);
            this.setStatus("connected");
          });
        });
        client.on("tcp connection", (info, accept, reject) => {
          if (info.destIP === RUNNER_SESSION_FORWARD_HOST && info.destPort === RUNNER_SESSION_LOGIN_PORT && this.options.onLoginChannel) {
            this.options.onLoginChannel(accept());
            return;
          }
          if (info.destIP === RUNNER_SESSION_FORWARD_HOST && info.destPort === RUNNER_SESSION_PROBE_PORT && this.options.onProbeChannel) {
            this.options.onProbeChannel(accept());
            return;
          }
          if (info.destIP !== RUNNER_SESSION_FORWARD_HOST || info.destPort !== RUNNER_SESSION_FORWARD_PORT) {
            reject();
            return;
          }
          this.options.onChannel(accept());
        });
        client.on("error", (cause: Error & { level?: string }) => {
          if (cause.level === "client-authentication" || /authentication methods failed/i.test(cause.message)) {
            refused = "The instance refused this runner's key (unknown runner, another key, or revoked)";
          } else if (/host denied|verification failed/i.test(cause.message)) {
            refused = "The instance did not present the host key pinned at enrolment; refusing to connect. Join again only if the instance was reinstalled.";
          } else {
            error ??= cause.message;
          }
          socket.terminate();
        });
        client.on("close", () => {
          if (socket.readyState === WebSocket.OPEN) socket.close(1000, "session closed");
        });
        client.connect({
          sock: stream as never,
          username: this.options.runnerId,
          privateKey: this.options.privateKey,
          hostVerifier: (key: Buffer) => Buffer.compare(key, this.options.hostKeyBlob) === 0,
          algorithms: { serverHostKey: ["ssh-ed25519"] },
          keepaliveInterval: this.options.keepaliveIntervalMs ?? DEFAULT_RUNNER_KEEPALIVE_INTERVAL_MS,
          keepaliveCountMax: this.options.keepaliveCountMax ?? DEFAULT_RUNNER_KEEPALIVE_COUNT_MAX,
          readyTimeout: handshakeTimeout,
        });
      });
    });
  }
}
