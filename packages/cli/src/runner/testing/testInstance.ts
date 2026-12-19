/**
 * The instance side of the runner protocol, as tests drive it: negotiates the
 * protocol version, sends requests, receives and acknowledges events, and
 * checks that every run's event stream is contiguous (an event that does not
 * start where the previous one ended is a loss or a duplicate).
 */
import {
  SUPPORTED_RUNNER_PROTOCOL_VERSIONS,
  negotiateRunnerProtocol,
  type InstanceSideChannel,
  type RunnerForwardMessage,
  type RunnerOperation,
  type RunnerReapedRun,
  type RunnerRequestMap,
  type RunnerRunEvent,
  type RunnerToInstanceMessage,
} from "@propr/shared";

type HelloMessage = Extract<RunnerToInstanceMessage, { type: "hello" }>;
type EventMessage = Extract<RunnerToInstanceMessage, { type: "event" }>;

export interface TestInstanceOptions {
  /** Acknowledge every event as it arrives (default true). */
  autoAck?: boolean;
  supportedVersions?: readonly number[];
  /** Offsets this instance already holds from an earlier connection. */
  resume?: Record<string, number>;
  /** Omit the `resume` offsets from `welcome`, as an instance that lost its unacknowledged events would. */
  replayFromAck?: boolean;
  /** Acknowledge `run-reaped` reports (default true). */
  ackReaped?: boolean;
}

export class TestInstance {
  readonly hello: Promise<HelloMessage>;
  readonly events = new Map<string, EventMessage[]>();
  /** Offset after the last event received, per run. */
  readonly received = new Map<string, number>();
  readonly violations: string[] = [];
  readonly reaped: RunnerReapedRun[] = [];
  readonly forwards: RunnerForwardMessage[] = [];
  refusal?: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly waiters = new Set<() => void>();

  constructor(readonly channel: InstanceSideChannel, private readonly options: TestInstanceOptions = {}) {
    for (const [runId, offset] of Object.entries(options.resume ?? {})) this.received.set(runId, offset);
    let resolveHello!: (message: HelloMessage) => void;
    this.hello = new Promise(resolve => { resolveHello = resolve; });
    channel.onMessage((message) => {
      this.receive(message, resolveHello);
      for (const waiter of [...this.waiters]) waiter();
    });
  }

  private receive(message: RunnerToInstanceMessage, resolveHello: (message: HelloMessage) => void): void {
    switch (message.type) {
      case "hello": {
        const negotiation = negotiateRunnerProtocol(message.protocolVersion, this.options.supportedVersions ?? SUPPORTED_RUNNER_PROTOCOL_VERSIONS);
        this.reaped.push(...message.reaped);
        if (!negotiation.ok) {
          this.refusal = negotiation.message;
          this.channel.send({ type: "refused", message: negotiation.message });
        } else {
          const resume = Object.fromEntries(this.received);
          this.channel.send({ type: "welcome", protocolVersion: negotiation.version, ...(this.options.replayFromAck ? {} : { resume }) });
        }
        resolveHello(message);
        return;
      }
      case "response": {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.ok) pending?.resolve(message.result);
        else pending?.reject(new Error(message.error));
        return;
      }
      case "event": {
        const expected = this.received.get(message.runId) ?? 0;
        if (message.offset !== expected) {
          this.violations.push(`${message.runId}: event at ${message.offset}, expected ${expected}`);
        }
        this.received.set(message.runId, Math.max(expected, message.end));
        const list = this.events.get(message.runId) ?? [];
        list.push(message);
        this.events.set(message.runId, list);
        if (this.options.autoAck !== false && message.end > message.offset) this.ack(message.runId, message.end);
        return;
      }
      case "run-reaped":
        this.reaped.push(message.report);
        if (this.options.ackReaped !== false) {
          this.channel.send({ type: "reaped-ack", runId: message.report.runId, reapedAt: message.report.reapedAt });
        }
        return;
      case "forward":
        this.forwards.push(message);
        return;
    }
  }

  request<Op extends RunnerOperation>(request: RunnerRequestMap[Op]["request"]): Promise<RunnerRequestMap[Op]["result"]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.channel.send({ type: "request", id, request });
    });
  }

  ack(runId: string, offset: number): void {
    this.channel.send({ type: "ack", runId, offset });
  }

  /** Forgets everything received past `offset`, as an instance that crashed before persisting it. */
  rewind(runId: string, offset: number): void {
    this.received.set(runId, offset);
    const list = this.events.get(runId) ?? [];
    this.events.set(runId, list.filter(event => event.end <= offset));
  }

  runEvents(runId: string): RunnerRunEvent[] {
    return (this.events.get(runId) ?? []).map(message => message.event);
  }

  output(runId: string, stream: "stdout" | "stderr" = "stdout"): string {
    return Buffer.concat(this.runEvents(runId)
      .flatMap(event => event.kind === "output" && event.stream === stream ? [Buffer.from(event.dataBase64, "base64")] : []))
      .toString("utf8");
  }

  /** Resolves once `predicate` holds, re-checked after every message. */
  waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(check); reject(new Error(`Timed out waiting for ${label}`)); }, timeoutMs);
      const check = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve();
      };
      this.waiters.add(check);
    });
  }
}

/** Polls `predicate` until it holds (for state that changes without a message). */
export async function eventually(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
