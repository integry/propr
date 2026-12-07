/**
 * `propr runner`: a process that manages Docker on its own machine and
 * executes runs for one instance over a {@link RunnerSideChannel}. It knows
 * nothing about GitHub or agent providers: it receives a rendered run spec and
 * files, and returns streams and files.
 *
 * - Events of a run are spooled to disk ({@link RunSpool}) and sent within a
 *   window of unacknowledged bytes; the instance acknowledges offsets and a
 *   reconnecting instance resumes where it stands, so nothing is lost or sent twice.
 * - Every run holds a lease the instance renews. A lapsed lease makes the
 *   runner stop and remove the run itself and report it. A dropped channel
 *   extends every lease to at least the grace window so the run can be reattached.
 * - Containers carry labels naming the runner, the instance and the run's
 *   admission, so a restarted runner finds its own and reaps those whose
 *   lease lapsed while it was down.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join, posix } from "node:path";
import {
  DEFAULT_RUNNER_GRACE_MS,
  DEFAULT_RUNNER_LEASE_MS,
  DEFAULT_RUNNER_SEND_WINDOW_BYTES,
  DEFAULT_RUNNER_SPOOL_CAP_BYTES,
  DOCKER_CONTAINER_FILE_LIMIT_BYTES,
  RUNNER_CONTAINER_LABELS,
  RUNNER_PROTOCOL_VERSION,
  createTarArchive,
  extractSingleFileFromTar,
  extractTarFiles,
  renderDockerRunArgs,
  type InstanceToRunnerMessage,
  type RunnerCapabilities,
  type RunnerCollectedFile,
  type RunnerForwardMessage,
  type RunnerReapedRun,
  type RunnerRequest,
  type RunnerRequestMap,
  type RunnerRunEvent,
  type RunnerRunSpec,
  type RunnerRunState,
  type RunnerSideChannel,
  type RunnerStream,
  type RunnerToInstanceMessage,
  type RunnerUploadFile,
} from "@propr/shared";
import { normalizeArchitecture, type BackendAttachment, type RunnerExecutionBackend } from "./backend.js";
import { ForwardRelay, forwardSidecarCommand } from "./forwardSidecar.js";
import { RunSpool } from "./spool.js";

export const DEFAULT_RUNNER_SAMPLE_INTERVAL_MS = 15_000;
const DEFAULT_LEASE_CHECK_MS = 1_000;
const REAP_STOP_TIMEOUT_SECONDS = 10;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const RUN_FILE = "run.json";
const REAPED_FILE = "reaped.json";

export interface ProprRunnerOptions {
  runnerId: string;
  /** Hash of the instance this runner serves; labels its containers. */
  instanceHash?: string;
  /** Where spools, leases and pending reports live (created owner-only). */
  stateDir: string;
  backend: RunnerExecutionBackend;
  spoolCapBytes?: number;
  spoolSegmentBytes?: number;
  graceMs?: number;
  sendWindowBytes?: number;
  /** Resource sample interval; `0` turns sampling off. */
  sampleIntervalMs?: number;
  leaseCheckMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/** What survives a runner restart about one run. Never the spec: it carries credentials. */
interface PersistedRun {
  runId: string;
  container: string;
  leaseExpiresAt: number;
  state: "created" | "running" | "exited";
  exitCode: number | null;
  streamOffsets: Record<RunnerStream, number>;
  resultDir?: string;
}

interface ActiveRun extends PersistedRun {
  dir: string;
  spool: RunSpool;
  /** Offset after the last event sent on the current connection. */
  sentOffset: number;
  attachment?: BackendAttachment;
  sampler?: NodeJS.Timeout;
  cpu: { seconds: number; atMs: number } | null;
  forwards: Map<string, ForwardRelay>;
  /** Set while the runner itself stops, reaps or removes the run. */
  ending: boolean;
  exited: Promise<void>;
  markExited: () => void;
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The digest a container label holds for an admission token. */
export function admissionTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The container name of a run: fixed by the runner, never by the instance's spec. */
export function runnerContainerName(runId: string): string {
  return `propr-runner-${runId}`;
}

function validateUploadPath(file: RunnerUploadFile): string {
  if (!file.path.startsWith("/")) throw new Error(`Uploaded file path must be absolute: ${file.path}`);
  const normalized = posix.normalize(file.path);
  if (normalized !== file.path || file.path.split("/").includes("..") || file.path.endsWith("/")) {
    throw new Error(`Uploaded file path is not a normalized file path: ${file.path}`);
  }
  return normalized;
}

/** Why the runner cannot execute a spec as given, or undefined. */
export function unsupportedRunnerSpec(spec: RunnerRunSpec): string | undefined {
  const mode = spec.workspace.mode;
  if (mode !== "clone" && mode !== "none") {
    return `runner runs use the clone workspace transport (or none), not ${mode ?? "an unset"} workspace mode`;
  }
  const bind = spec.mounts.find(mount => mount.type === "bind");
  if (bind) return `runner runs take no host bind mounts (${bind.target}); upload files instead`;
  if (spec.envFiles.length > 0) return "runner runs take no host env files; pass variables with values";
  const inherited = [...spec.env, ...(spec.repoSetup?.env ?? [])].find(variable => variable.value === undefined);
  if (inherited) return `variable ${inherited.name} has no value; a runner never passes its own environment through`;
  if (spec.network.restriction || spec.network.policy?.mode === "restricted") {
    return "the runner cannot confine a run's network to an allowlist; restricted-network runs are refused";
  }
  if (spec.network.mode === "named" || !["bridge", "none"].includes(spec.network.name)) {
    return `the runner reaches the instance through its loopback forward, not a named network (${spec.network.name})`;
  }
  return undefined;
}

/**
 * `docker create` arguments for a spec: rendered by the shared Docker
 * renderer with the runner's container name and labels, without `--rm` (the
 * runner removes runs itself), and with every variable moved into an env
 * file so no credential appears in a process list on the runner host.
 */
export function runnerCreateArgs(spec: RunnerRunSpec, container: string, labels: Record<string, string>, envFile?: string): string[] {
  const rendered = renderDockerRunArgs({
    ...spec,
    name: container,
    labels: { ...spec.labels, ...labels },
    env: envFile ? [] : spec.env,
    envFiles: [],
    ...(spec.repoSetup ? { repoSetup: { ...spec.repoSetup, env: envFile ? [] : spec.repoSetup.env } } : {}),
  });
  if (rendered[0] !== "run") throw new Error("Unexpected Docker rendering");
  const args = rendered.slice(1).filter(arg => arg !== "--rm");
  if (!envFile) return args;
  const image = args.indexOf(spec.profile.image);
  return [...args.slice(0, image), "--env-file", envFile, ...args.slice(image)];
}

/** Env-file content for a spec's variables in their effective order, or null when a value cannot be written to one. */
export function runnerEnvFileContent(spec: RunnerRunSpec): string | null {
  const variables = [...(spec.repoSetup?.env ?? []), ...[...spec.env].sort((a, b) => a.order - b.order)];
  if (variables.some(variable => /[\r\n]/.test(variable.value ?? ""))) return null;
  return variables.map(variable => `${variable.name}=${variable.value ?? ""}\n`).join("");
}

export class RunnerRefusedError extends Error {}

export class ProprRunner {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly backend: RunnerExecutionBackend;
  private readonly now: () => number;
  private readonly runsDir: string;
  private channel?: RunnerSideChannel;
  private welcomed = false;
  private pendingReaped: RunnerReapedRun[] = [];
  private leaseTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly options: ProprRunnerOptions) {
    if (!RUN_ID_PATTERN.test(options.runnerId)) throw new Error(`Invalid runner id: ${options.runnerId}`);
    this.backend = options.backend;
    this.now = options.now ?? Date.now;
    this.runsDir = join(options.stateDir, "runs");
    mkdirSync(this.runsDir, { recursive: true, mode: 0o700 });
    this.pendingReaped = readJson<RunnerReapedRun[]>(join(options.stateDir, REAPED_FILE)) ?? [];
  }

  get runnerId(): string { return this.options.runnerId; }
  get runningCount(): number { return [...this.runs.values()].filter(run => run.state === "running").length; }
  get activeRunIds(): string[] { return [...this.runs.keys()]; }
  /** Reports of runs removed on their own that the instance has not been told about yet. */
  get pendingReapedRuns(): readonly RunnerReapedRun[] { return this.pendingReaped; }

  private get labels(): Record<string, string> {
    return {
      [RUNNER_CONTAINER_LABELS.runner]: this.options.runnerId,
      ...(this.options.instanceHash ? { [RUNNER_CONTAINER_LABELS.instance]: this.options.instanceHash } : {}),
    };
  }

  private log(line: string): void { this.options.log?.(line); }

  /**
   * Finds this runner's containers by label: reaps those whose lease lapsed
   * (or whose lease is unknown) and adopts the rest. Run state left without
   * a container is removed. Starts the lease clock.
   */
  async start(): Promise<void> {
    const containers = await this.backend.list(this.labels);
    const seen = new Set<string>();
    for (const container of containers) {
      const runId = container.labels[RUNNER_CONTAINER_LABELS.run];
      if (!runId || !RUN_ID_PATTERN.test(runId)) continue;
      seen.add(runId);
      const dir = join(this.runsDir, runId);
      const persisted = readJson<PersistedRun>(join(dir, RUN_FILE));
      if (!persisted || persisted.leaseExpiresAt <= this.now()) {
        this.log(`Reaping run ${runId}: its lease lapsed while the runner was down`);
        await this.reapContainer(container.name);
        rmSync(dir, { recursive: true, force: true });
        this.recordReaped({ runId, reason: "lease-expired", leaseExpiredAt: persisted?.leaseExpiresAt ?? 0, reapedAt: this.now(), whileDown: true });
        continue;
      }
      await this.adopt(persisted, dir, container.running, container.exitCode);
    }
    for (const entry of existsSync(this.runsDir) ? readdirSync(this.runsDir) : []) {
      if (!seen.has(entry)) rmSync(join(this.runsDir, entry), { recursive: true, force: true });
    }
    const interval = this.options.leaseCheckMs ?? DEFAULT_LEASE_CHECK_MS;
    this.leaseTimer = setInterval(() => { void this.checkLeases(); }, interval);
    this.leaseTimer.unref?.();
  }

  /**
   * Speaks the protocol over a newly connected channel: sends `hello` and
   * resolves once the instance welcomed it. Rejects with
   * {@link RunnerRefusedError} when the instance refuses the runner.
   */
  connect(channel: RunnerSideChannel): Promise<void> {
    if (this.channel && !this.channel.closed) this.channel.close("replaced by a new connection");
    this.channel = channel;
    this.welcomed = false;
    const reported = [...this.pendingReaped];
    return new Promise((resolve, reject) => {
      let settled = false;
      channel.onMessage((message) => {
        if (this.channel !== channel) return;
        if (message.type === "welcome") {
          this.welcomed = true;
          this.clearReported(reported);
          this.resume(message.resume ?? {});
          if (!settled) { settled = true; resolve(); }
          return;
        }
        if (message.type === "refused") {
          channel.close("refused");
          if (!settled) { settled = true; reject(new RunnerRefusedError(message.message)); }
          return;
        }
        this.handle(message);
      });
      channel.onClose((reason) => {
        if (this.channel === channel) this.disconnected();
        if (!settled) { settled = true; reject(new Error(`Channel closed before the instance welcomed the runner: ${reason}`)); }
      });
      channel.send({
        type: "hello",
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerId: this.options.runnerId,
        ...(this.options.instanceHash ? { instanceHash: this.options.instanceHash } : {}),
        runs: [...this.runs.values()].map(run => this.runState(run)),
        reaped: reported,
      });
    });
  }

  /** Stops the lease clock and detaches from every run, leaving containers and spools for a successor. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.channel?.close("runner shutting down");
    for (const run of this.runs.values()) {
      run.ending = true;
      this.stopSampler(run);
      for (const forward of run.forwards.values()) forward.close();
      run.attachment?.detach();
      run.spool.close();
    }
    this.runs.clear();
  }

  private connected(): boolean {
    return Boolean(this.channel && !this.channel.closed && this.welcomed);
  }

  private send(message: RunnerToInstanceMessage): void {
    if (this.connected()) this.channel!.send(message);
  }

  private disconnected(): void {
    this.welcomed = false;
    const graceUntil = this.now() + (this.options.graceMs ?? DEFAULT_RUNNER_GRACE_MS);
    for (const run of this.runs.values()) {
      for (const forward of run.forwards.values()) forward.close();
      run.forwards.clear();
      if (run.leaseExpiresAt < graceUntil) {
        run.leaseExpiresAt = graceUntil;
        this.persist(run);
      }
    }
  }

  private resume(offsets: Record<string, number>): void {
    for (const run of this.runs.values()) {
      const held = offsets[run.runId];
      if (typeof held === "number" && held > run.spool.ackedOffset) run.spool.ack(held);
      run.sentOffset = run.spool.ackedOffset;
      this.pump(run);
    }
  }

  private handle(message: InstanceToRunnerMessage): void {
    if (message.type === "ack") {
      const run = this.runs.get(message.runId);
      if (!run) return;
      run.spool.ack(Math.min(message.offset, run.sentOffset));
      this.pump(run);
      return;
    }
    if (message.type === "forward") {
      this.forwardFromInstance(message);
      return;
    }
    if (message.type === "request") {
      const { id, request } = message;
      this.dispatch(request).then(
        (result) => this.channel?.send({ type: "response", id, ok: true, result }),
        (error: unknown) => this.channel?.send({ type: "response", id, ok: false, error: errorMessage(error) }),
      );
    }
  }

  private dispatch(request: RunnerRequest): Promise<unknown> {
    switch (request.op) {
      case "capabilities": return this.capabilities(request.image);
      case "prepare-image": return this.prepareImage(request.image);
      case "start": return this.startRun(request);
      case "renew-lease": return Promise.resolve(this.renewLease(request.runId, request.leaseMs));
      case "stop": return this.stopRun(request.runId, request.signal ?? "SIGTERM", request.timeoutMs ?? 10_000);
      case "inspect": return this.inspectRun(request.runId);
      case "collect": return this.collect(request);
      case "remove": return this.removeRun(request.runId);
      case "open-forward": return this.openForward(request.runId, request.forwardId, request.port);
      case "close-forward": return Promise.resolve(this.closeForward(request.runId, request.forwardId));
      default: return Promise.reject(new Error(`Unknown runner operation: ${(request as { op?: unknown }).op}`));
    }
  }

  async capabilities(image?: string): Promise<RunnerCapabilities> {
    const info = await this.backend.info();
    const capabilities: RunnerCapabilities = {
      runnerId: this.options.runnerId,
      os: platform(),
      hostArchitecture: normalizeArchitecture(arch()),
      docker: {
        version: info.version,
        engineOs: info.engineOs,
        engineArchitecture: info.engineArchitecture,
        ...(info.operatingSystem ? { operatingSystem: info.operatingSystem } : {}),
        cpus: info.cpus,
        memoryBytes: info.memoryBytes,
      },
      runningCount: this.runningCount,
      workspaceTransports: ["clone", "none"],
      restrictedNetwork: false,
    };
    if (image) {
      const architecture = await this.backend.imageArchitecture(image);
      capabilities.agentImage = {
        image,
        architecture,
        execution: architecture === null ? "unknown" : architecture === info.engineArchitecture ? "native" : "emulated",
      };
    }
    return capabilities;
  }

  private async prepareImage(image: string): Promise<RunnerRequestMap["prepare-image"]["result"]> {
    if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error(`Images are prepared by digest (name@sha256:...), not ${image}`);
    await this.backend.pullImage(image, line => this.log(`pull ${image}: ${line}`));
    return { image, architecture: await this.backend.imageArchitecture(image) };
  }

  private requireRun(runId: string): ActiveRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    return run;
  }

  private newRun(persisted: PersistedRun, dir: string, spool: RunSpool): ActiveRun {
    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => { markExited = resolve; });
    const run: ActiveRun = {
      ...persisted, dir, spool, sentOffset: spool.ackedOffset, cpu: null, forwards: new Map(), ending: false, exited, markExited,
    };
    if (persisted.state === "exited") markExited();
    return run;
  }

  private spoolOptions() {
    return {
      capBytes: this.options.spoolCapBytes ?? DEFAULT_RUNNER_SPOOL_CAP_BYTES,
      ...(this.options.spoolSegmentBytes ? { segmentBytes: this.options.spoolSegmentBytes } : {}),
    };
  }

  private async startRun(request: RunnerRequestMap["start"]["request"]): Promise<RunnerRequestMap["start"]["result"]> {
    const { runId, spec } = request;
    if (!RUN_ID_PATTERN.test(runId)) throw new Error(`Invalid run id: ${runId}`);
    if (this.runs.has(runId)) throw new Error(`Run ${runId} already exists on this runner`);
    const unsupported = unsupportedRunnerSpec(spec);
    if (unsupported) throw new Error(`Run ${runId} refused: ${unsupported}`);
    const files = request.files.map(file => ({ file, path: validateUploadPath(file) }));
    if (request.stdinBase64 !== undefined && !spec.stdin) throw new Error(`Run ${runId} sends stdin but its spec does not keep stdin open`);

    const dir = join(this.runsDir, runId);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const container = runnerContainerName(runId);
    const leaseMs = request.leaseMs ?? DEFAULT_RUNNER_LEASE_MS;
    const run = this.newRun({
      runId, container, leaseExpiresAt: this.now() + leaseMs, state: "created", exitCode: null,
      streamOffsets: { stdout: 0, stderr: 0 },
      ...(spec.workspace.mode === "clone" && spec.workspace.clone ? { resultDir: spec.workspace.clone.resultDir } : {}),
    }, dir, RunSpool.create(join(dir, "spool"), this.spoolOptions()));
    this.runs.set(runId, run);
    this.persist(run);

    const labels = {
      ...this.labels,
      [RUNNER_CONTAINER_LABELS.run]: runId,
      ...(request.admissionToken ? { [RUNNER_CONTAINER_LABELS.admission]: admissionTokenDigest(request.admissionToken) } : {}),
    };
    try {
      if (await this.backend.imageArchitecture(spec.profile.image) === null) {
        this.emit(run, { kind: "startup", step: "pull", status: "started", detail: spec.profile.image });
        await this.backend.pullImage(spec.profile.image, line => this.emit(run, { kind: "startup", step: "pull", status: "progress", detail: line }));
        this.emit(run, { kind: "startup", step: "pull", status: "completed" });
      }
      this.emit(run, { kind: "startup", step: "create", status: "started" });
      const envContent = runnerEnvFileContent(spec);
      const envFile = envContent === null ? undefined : join(dir, "env");
      if (envFile) writeFileSync(envFile, envContent!, { mode: 0o600 });
      try {
        await this.backend.create(runnerCreateArgs(spec, container, labels, envFile));
      } finally {
        if (envFile) rmSync(envFile, { force: true });
      }
      this.emit(run, { kind: "lifecycle", state: "created" });
      if (files.length > 0) {
        this.emit(run, { kind: "startup", step: "upload", status: "started", detail: `${files.length} file(s)` });
        const mtime = Math.floor(this.now() / 1000);
        await this.backend.copyIn(container, createTarArchive(files.map(({ file, path }) => ({
          path, data: Buffer.from(file.contentBase64, "base64"), mode: file.executable ? 0o555 : 0o444, uid: 0, gid: 0, mtime,
        }))));
        this.emit(run, { kind: "startup", step: "upload", status: "completed" });
      }
      this.emit(run, { kind: "startup", step: "start", status: "started" });
      const stdin = request.stdinBase64 === undefined ? undefined : Buffer.from(request.stdinBase64, "base64");
      run.attachment = await this.backend.start(container, this.outputHandlers(run), stdin);
      run.state = "running";
      this.persist(run);
      this.emit(run, { kind: "lifecycle", state: "started" });
      this.watch(run);
    } catch (error) {
      this.emit(run, { kind: "startup", step: "start", status: "failed", detail: errorMessage(error) });
      run.ending = true;
      run.attachment?.detach();
      this.discard(run);
      await this.backend.remove(container).catch(() => undefined);
      throw error;
    }
    return { runId, container, leaseExpiresAt: run.leaseExpiresAt };
  }

  private outputHandlers(run: ActiveRun) {
    const output = (stream: RunnerStream) => (chunk: Buffer) => {
      if (!this.runs.has(run.runId) || chunk.length === 0) return;
      const streamOffset = run.streamOffsets[stream];
      run.streamOffsets[stream] += chunk.length;
      this.emit(run, { kind: "output", stream, streamOffset, dataBase64: chunk.toString("base64") });
    };
    return { onStdout: output("stdout"), onStderr: output("stderr") };
  }

  /** Follows a started run until it exits: samples resources and records the exit. */
  private watch(run: ActiveRun): void {
    this.startSampler(run);
    void run.attachment!.ended.then(async () => {
      if (run.ending || this.stopped) return;
      const container = await this.backend.inspect(run.container).catch(() => null);
      if (container?.running) {
        // The attachment ended but the run did not (the Docker client died): attach again.
        run.attachment = await this.backend.attach(run.container, this.outputHandlers(run)).catch(() => undefined);
        if (run.attachment) { this.watchAgain(run); return; }
      }
      this.recordExit(run, container?.exitCode ?? null);
    });
  }

  private watchAgain(run: ActiveRun): void {
    this.stopSampler(run);
    this.watch(run);
  }

  private recordExit(run: ActiveRun, exitCode: number | null, reason?: string): void {
    if (run.state === "exited") return;
    this.stopSampler(run);
    for (const forward of run.forwards.values()) forward.close();
    run.forwards.clear();
    run.state = "exited";
    run.exitCode = exitCode;
    if (this.runs.has(run.runId)) {
      this.persist(run);
      this.emit(run, { kind: "lifecycle", state: "exited", exitCode, ...(reason ? { reason } : {}) });
    }
    run.markExited();
  }

  private startSampler(run: ActiveRun): void {
    const interval = this.options.sampleIntervalMs ?? DEFAULT_RUNNER_SAMPLE_INTERVAL_MS;
    if (interval <= 0 || run.sampler) return;
    run.sampler = setInterval(() => { void this.sample(run); }, interval);
    run.sampler.unref?.();
  }

  private stopSampler(run: ActiveRun): void {
    if (run.sampler) clearInterval(run.sampler);
    run.sampler = undefined;
  }

  private async sample(run: ActiveRun): Promise<void> {
    const sample = await this.backend.stats(run.container).catch(() => null);
    if (!sample || run.state !== "running" || !this.runs.has(run.runId)) return;
    let cpuSeconds: number | undefined;
    if (sample.cpuSeconds !== undefined) {
      cpuSeconds = sample.cpuSeconds;
    } else if (sample.cpuPercent !== undefined) {
      // A percentage stands for the interval since the previous sample.
      const previous = run.cpu ?? { seconds: 0, atMs: sample.atMs - (this.options.sampleIntervalMs ?? DEFAULT_RUNNER_SAMPLE_INTERVAL_MS) };
      cpuSeconds = previous.seconds + (sample.cpuPercent / 100) * Math.max(0, sample.atMs - previous.atMs) / 1000;
    }
    if (cpuSeconds !== undefined) run.cpu = { seconds: cpuSeconds, atMs: sample.atMs };
    this.emit(run, {
      kind: "sample", atMs: sample.atMs,
      ...(cpuSeconds !== undefined ? { cpuSeconds: Math.round(cpuSeconds * 1000) / 1000 } : {}),
      ...(sample.memoryBytes !== undefined ? { memoryBytes: sample.memoryBytes } : {}),
    });
  }

  private emit(run: ActiveRun, event: RunnerRunEvent): void {
    if (!this.runs.has(run.runId)) return;
    run.spool.append(event);
    this.pump(run);
  }

  /** Sends spooled events while the unacknowledged window has room. */
  private pump(run: ActiveRun): void {
    if (!this.connected()) return;
    const window = this.options.sendWindowBytes ?? DEFAULT_RUNNER_SEND_WINDOW_BYTES;
    while (this.runs.has(run.runId)) {
      run.sentOffset = Math.max(run.sentOffset, run.spool.ackedOffset);
      const room = window - (run.sentOffset - run.spool.ackedOffset);
      if (room <= 0) return;
      const records = run.spool.readFrom(run.sentOffset, room);
      if (records.length === 0) return;
      for (const record of records) {
        this.channel!.send({ type: "event", runId: run.runId, offset: record.offset, end: record.end, event: record.event });
        run.sentOffset = record.end;
      }
    }
  }

  private renewLease(runId: string, leaseMs?: number): RunnerRequestMap["renew-lease"]["result"] {
    const run = this.requireRun(runId);
    run.leaseExpiresAt = this.now() + (leaseMs ?? DEFAULT_RUNNER_LEASE_MS);
    this.persist(run);
    return { leaseExpiresAt: run.leaseExpiresAt };
  }

  private async stopRun(runId: string, signal: string, timeoutMs: number): Promise<RunnerRequestMap["stop"]["result"]> {
    const run = this.requireRun(runId);
    if (run.state === "created") throw new Error(`Run ${runId} has not started`);
    if (run.state === "running") {
      await this.backend.stop(run.container, signal, timeoutMs / 1000);
      await run.exited;
    }
    return { exitCode: run.exitCode };
  }

  private async inspectRun(runId: string): Promise<RunnerRequestMap["inspect"]["result"]> {
    const run = this.runs.get(runId);
    const container = await this.backend.inspect(run?.container ?? runnerContainerName(runId));
    return {
      runId,
      exists: Boolean(run && container),
      running: container?.running ?? false,
      exitCode: container?.exitCode ?? run?.exitCode ?? null,
      ackedOffset: run?.spool.ackedOffset ?? 0,
      endOffset: run?.spool.endOffset ?? 0,
      leaseExpiresAt: run?.leaseExpiresAt ?? 0,
    };
  }

  private async collect(request: RunnerRequestMap["collect"]["request"]): Promise<RunnerRequestMap["collect"]["result"]> {
    const run = this.requireRun(request.runId);
    const files: RunnerCollectedFile[] = [];
    const directories = request.directories ?? (request.files ? [] : run.resultDir ? [run.resultDir] : []);
    for (const path of request.files ?? []) {
      const archive = await this.backend.copyOut(run.container, path);
      const data = archive ? extractSingleFileFromTar(archive) : null;
      if (data && data.length > DOCKER_CONTAINER_FILE_LIMIT_BYTES) throw new Error(`${path} exceeds the file transfer limit`);
      files.push({ path, contentBase64: data ? Buffer.from(data).toString("base64") : null });
    }
    for (const directory of directories) {
      const archive = await this.backend.copyOut(run.container, directory);
      if (!archive) continue;
      // `docker cp <dir>` archives entries under the directory's own name.
      const parent = posix.dirname(directory.replace(/\/+$/, ""));
      for (const file of extractTarFiles(archive)) {
        files.push({ path: posix.join(parent, file.path), contentBase64: Buffer.from(file.data).toString("base64") });
      }
    }
    return { files };
  }

  private async removeRun(runId: string): Promise<RunnerRequestMap["remove"]["result"]> {
    const run = this.runs.get(runId);
    if (!run) {
      await this.backend.remove(runnerContainerName(runId));
      return { removed: false };
    }
    run.ending = true;
    run.attachment?.detach();
    await this.backend.remove(run.container);
    this.recordExit(run, run.exitCode, "removed");
    // Removal is final: the event is not spooled, since the spool goes with the run.
    const end = run.spool.endOffset;
    this.send({ type: "event", runId, offset: end, end, event: { kind: "lifecycle", state: "removed", exitCode: run.exitCode } });
    this.discard(run);
    return { removed: true };
  }

  private async openForward(runId: string, forwardId: string, port: number): Promise<RunnerRequestMap["open-forward"]["result"]> {
    const run = this.requireRun(runId);
    if (run.state !== "running") throw new Error(`Run ${runId} is not running`);
    if (run.forwards.has(forwardId)) throw new Error(`Forward ${forwardId} is already open`);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid forward port: ${port}`);
    const relay = new ForwardRelay(this.backend.exec(run.container, forwardSidecarCommand(port)), {
      onOpen: connectionId => this.send({ type: "forward", forwardId, connectionId, action: "open" }),
      onData: (connectionId, data) => this.send({ type: "forward", forwardId, connectionId, action: "data", dataBase64: data.toString("base64") }),
      onEnd: connectionId => this.send({ type: "forward", forwardId, connectionId, action: "end" }),
    });
    run.forwards.set(forwardId, relay);
    try {
      return { forwardId, port: await relay.ready };
    } catch (error) {
      run.forwards.delete(forwardId);
      relay.close();
      throw error;
    }
  }

  private closeForward(runId: string, forwardId: string): RunnerRequestMap["close-forward"]["result"] {
    const relay = this.runs.get(runId)?.forwards.get(forwardId);
    if (!relay) return { closed: false };
    relay.close();
    this.runs.get(runId)!.forwards.delete(forwardId);
    return { closed: true };
  }

  private forwardFromInstance(message: RunnerForwardMessage): void {
    for (const run of this.runs.values()) {
      const relay = run.forwards.get(message.forwardId);
      if (!relay) continue;
      if (message.action === "data" && message.dataBase64) relay.write(message.connectionId, Buffer.from(message.dataBase64, "base64"));
      else if (message.action === "end") relay.end(message.connectionId);
      return;
    }
  }

  private async checkLeases(): Promise<void> {
    const now = this.now();
    for (const run of [...this.runs.values()]) {
      if (run.ending || run.leaseExpiresAt > now) continue;
      run.ending = true;
      const leaseExpiredAt = run.leaseExpiresAt;
      this.log(`Run ${run.runId}: lease lapsed; stopping and removing it`);
      run.attachment?.detach();
      await this.reapContainer(run.container);
      this.recordExit(run, run.exitCode, "lease-expired");
      this.discard(run);
      this.recordReaped({ runId: run.runId, reason: "lease-expired", leaseExpiredAt, reapedAt: this.now(), whileDown: false });
    }
  }

  private async reapContainer(container: string): Promise<void> {
    try {
      await this.backend.stop(container, "SIGTERM", REAP_STOP_TIMEOUT_SECONDS);
    } catch (error) {
      this.log(`Stopping ${container} failed: ${errorMessage(error)}`);
    }
    await this.backend.remove(container);
  }

  /** Reports a reaped run at once when connected; otherwise keeps it for the next `hello`. */
  private recordReaped(report: RunnerReapedRun): void {
    if (this.connected()) {
      this.channel!.send({ type: "run-reaped", report });
      return;
    }
    this.pendingReaped.push(report);
    writeJsonAtomic(join(this.options.stateDir, REAPED_FILE), this.pendingReaped);
  }

  private clearReported(reported: RunnerReapedRun[]): void {
    if (reported.length === 0) return;
    this.pendingReaped = this.pendingReaped.filter(report => !reported.includes(report));
    writeJsonAtomic(join(this.options.stateDir, REAPED_FILE), this.pendingReaped);
  }

  /** Removes everything the runner holds for a run: its state, its spool and its forwards. */
  private discard(run: ActiveRun): void {
    this.stopSampler(run);
    for (const forward of run.forwards.values()) forward.close();
    run.forwards.clear();
    this.runs.delete(run.runId);
    run.spool.destroy();
    rmSync(run.dir, { recursive: true, force: true });
  }

  private async adopt(persisted: PersistedRun, dir: string, running: boolean, exitCode: number | null): Promise<void> {
    const run = this.newRun(persisted, dir, RunSpool.open(join(dir, "spool"), this.spoolOptions()));
    this.runs.set(run.runId, run);
    this.log(`Adopting run ${run.runId} (lease until ${new Date(run.leaseExpiresAt).toISOString()})`);
    if (running) {
      this.emit(run, { kind: "startup", step: "reattach", status: "completed", detail: "runner restarted; output produced while it was down is not in this stream" });
      run.state = "running";
      run.attachment = await this.backend.attach(run.container, this.outputHandlers(run));
      this.watch(run);
    } else if (run.state !== "exited") {
      this.recordExit(run, exitCode);
    }
  }

  private persist(run: ActiveRun): void {
    if (!this.runs.has(run.runId)) return;
    const persisted: PersistedRun = {
      runId: run.runId, container: run.container, leaseExpiresAt: run.leaseExpiresAt, state: run.state,
      exitCode: run.exitCode, streamOffsets: run.streamOffsets, ...(run.resultDir ? { resultDir: run.resultDir } : {}),
    };
    writeJsonAtomic(join(run.dir, RUN_FILE), persisted);
  }

  private runState(run: ActiveRun): RunnerRunState {
    return {
      runId: run.runId,
      state: run.state,
      exitCode: run.exitCode,
      ackedOffset: run.spool.ackedOffset,
      endOffset: run.spool.endOffset,
      leaseExpiresAt: run.leaseExpiresAt,
    };
  }
}
