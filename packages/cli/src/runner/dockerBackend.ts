/**
 * The Docker backend of `propr runner`, driven entirely through the Docker
 * CLI (so Docker Engine on Linux and Docker Desktop on macOS behave the same;
 * `DOCKER_HOST` and contexts are honoured as the CLI honours them).
 */
import { spawn } from "node:child_process";
import { CONTAINER_CGROUP_REPORT_SCRIPT, RUNNER_AGENT_IMAGE_PLATFORM, parseCgroupReport, parseDockerStatsLine, type ComputeUsageSample } from "@propr/shared";
import {
  INTERACTIVE_STDIN, RunnerCreateNotSubmittedError,
  normalizeArchitecture,
  type BackendAttachment,
  type BackendContainer,
  type BackendEngineInfo,
  type BackendImage,
  type BackendOutputHandlers,
  type BackendProcess,
  type BackendStdin,
  type RunnerExecutionBackend,
} from "./backend.js";

const COMMAND_TIMEOUT_MS = 60_000;
const SAMPLE_TIMEOUT_MS = 10_000;
const COPY_LIMIT_BYTES = 512 * 1024 * 1024 + 64 * 1024;
const START_CONFIRM_TIMEOUT_MS = 60_000;
const START_POLL_MS = 100;
const CLIENT_STDERR_TAIL_BYTES = 4 * 1024;

export interface DockerCommandResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface DockerCommandOptions {
  input?: Uint8Array;
  timeoutMs?: number;
  onStdoutLine?: (line: string) => void;
}

/** Runs one `docker` command; injectable so the backend's parsing is testable without Docker. */
export type DockerCommandRunner = (args: string[], options?: DockerCommandOptions) => Promise<DockerCommandResult>;

export const runDockerCommand: DockerCommandRunner = (args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let stderr = "";
  let pendingLine = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? COMMAND_TIMEOUT_MS);
  child.stdout.on("data", (chunk: Buffer) => {
    if (options.onStdoutLine) {
      const lines = (pendingLine + chunk.toString("utf8")).split(/\r?\n/);
      pendingLine = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) options.onStdoutLine(line);
    }
    stdoutBytes += chunk.length;
    if (stdoutBytes > COPY_LIMIT_BYTES) { child.kill("SIGKILL"); return; }
    stdout.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8"); });
  child.on("error", (error) => {
    clearTimeout(timer);
    reject(args[0] === "create" && child.pid === undefined
      ? new RunnerCreateNotSubmittedError(error.message, { cause: error }) : error);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (options.onStdoutLine && pendingLine.trim()) options.onStdoutLine(pendingLine);
    resolve({ code, stdout: Buffer.concat(stdout), stderr });
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end(options.input ? Buffer.from(options.input) : undefined);
});

const notFound = (stderr: string): boolean => /No such (container|object|image)|Could not find the file|no such file/i.test(stderr);

/** Accept only the engine's complete not-found diagnostic for this container, not transport stderr. */
function containerMissing(result: DockerCommandResult, container: string): boolean {
  if (result.code !== 1) return false;
  const message = result.stderr.trim().replace(/^Error(?: response from daemon)?: /, "");
  return message === `No such container: ${container}` || message === `No such object: ${container}`;
}

function failure(args: string[], result: DockerCommandResult): Error {
  if ((args[0] === "ps" || args[0] === "inspect") && dockerDaemonUnavailable(result)) return new DockerDaemonUnavailableError();
  return new Error(`docker ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
}

/** A known unavailable daemon during discovery, not a bad Docker command or configuration. */
export class DockerDaemonUnavailableError extends Error {
  constructor() {
    super("Docker is not reachable. Start Docker Desktop or the Docker service on this machine.");
    this.name = "DockerDaemonUnavailableError";
  }
}

function dockerDaemonUnavailable(result: DockerCommandResult): boolean {
  if (result.code === null || /permission denied|access denied/i.test(result.stderr)) return false;
  return /^[ \t]*(?:Error(?: response from daemon)?: )?Cannot connect to the Docker daemon\b/im.test(result.stderr)
    || /\berror during connect:[^\r\n]*\bdial (?:unix|tcp)\b[^\r\n]*\bconnect: (?:connection refused|no such file or directory)\b/i.test(result.stderr);
}

/** An attachment through a Docker client process, which keeps how that client ended. */
export interface DockerClientAttachment extends BackendAttachment {
  /** The client's exit status once it ended: its code, its spawn error, and the tail of its stderr. */
  readonly outcome: Promise<{ code: number | null; error?: string; stderrTail: string }>;
}

/** Spawns an attached Docker client (`docker start --attach`, `docker attach`); injectable for tests. */
export type DockerAttachSpawner = (args: string[], handlers: BackendOutputHandlers, stdin?: BackendStdin) => DockerClientAttachment;

/**
 * An attachment spawner running `command` (the Docker CLI unless a test substitutes it).
 *
 * Detaching ends the local client with SIGKILL. An attached `docker start` proxies every signal
 * it can catch to the container (it has no `--sig-proxy=false`), so a SIGTERM to the client would
 * reach the container's main process and end the run a detach must leave for a successor to adopt.
 * SIGKILL cannot be caught, so nothing is forwarded: the client's connection simply closes.
 */
export function dockerAttachmentSpawner(command = "docker"): DockerAttachSpawner {
  return (args, handlers, stdin) => spawnAttachedClient(command, args, handlers, stdin);
}

function spawnAttachedClient(command: string, args: string[], handlers: BackendOutputHandlers, stdin?: BackendStdin): DockerClientAttachment {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  const interactive = stdin === INTERACTIVE_STDIN;
  let stderrTail = "";
  child.stdout.on("data", (chunk: Buffer) => handlers.onStdout(chunk));
  child.stderr.on("data", (chunk: Buffer) => {
    // A login's transcript is for the session owner, not a generic startup error.
    if (!interactive) stderrTail = (stderrTail + chunk.toString("utf8")).slice(-CLIENT_STDERR_TAIL_BYTES);
    handlers.onStderr(chunk);
  });
  child.stdin.on("error", () => undefined);
  if (!interactive) child.stdin.end(stdin === undefined ? undefined : Buffer.from(stdin));
  const outcome = new Promise<{ code: number | null; error?: string; stderrTail: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, stderrTail }));
    child.on("error", (error) => resolve({ code: null, error: error.message, stderrTail }));
  });
  return { ended: outcome.then(() => undefined), outcome, detach: () => { child.kill("SIGKILL"); }, ...(interactive ? { input: child.stdin } : {}) };
}

export const spawnDockerAttachment: DockerAttachSpawner = dockerAttachmentSpawner();

interface DockerInspectJson {
  Name?: string;
  State?: { Running?: boolean; ExitCode?: number; Status?: string; Error?: string };
  Config?: { Labels?: Record<string, string> | null };
}

export function parseDockerInspect(json: string): BackendContainer | null {
  const parsed = JSON.parse(json) as DockerInspectJson | DockerInspectJson[];
  const value = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!value) return null;
  const running = value.State?.Running === true;
  const exited = !running && value.State?.Status !== "created";
  return {
    name: (value.Name ?? "").replace(/^\//, ""),
    labels: value.Config?.Labels ?? {},
    running,
    exitCode: exited && typeof value.State?.ExitCode === "number" ? value.State.ExitCode : null,
    // A container whose start failed (say, its entrypoint does not exist) stays `created`, with the error recorded.
    started: running || (value.State?.Status !== undefined && value.State.Status !== "created"),
    ...(value.State?.Error ? { error: value.State.Error } : {}),
  };
}

interface DockerInfoJson {
  ServerVersion?: string;
  OSType?: string;
  Architecture?: string;
  OperatingSystem?: string;
  NCPU?: number;
  MemTotal?: number;
}

export function parseDockerInfo(json: string): BackendEngineInfo {
  const info = JSON.parse(json) as DockerInfoJson;
  if (!info.ServerVersion) throw new Error("docker info did not report a server version (is the Docker engine running?)");
  return {
    version: info.ServerVersion,
    engineOs: info.OSType ?? "linux",
    engineArchitecture: normalizeArchitecture(info.Architecture ?? ""),
    ...(info.OperatingSystem ? { operatingSystem: info.OperatingSystem } : {}),
    cpus: info.NCPU ?? 0,
    memoryBytes: info.MemTotal ?? 0,
  };
}

export class DockerRunnerBackend implements RunnerExecutionBackend {
  constructor(
    private readonly docker: DockerCommandRunner = runDockerCommand,
    private readonly spawnAttached: DockerAttachSpawner = spawnDockerAttachment,
    private readonly startPollMs = START_POLL_MS,
  ) {}

  async info(): Promise<BackendEngineInfo> {
    const args = ["info", "--format", "{{json .}}"];
    const result = await this.docker(args);
    if (result.code !== 0) throw failure(args, result);
    return parseDockerInfo(result.stdout.toString("utf8"));
  }

  async imageArchitecture(image: string): Promise<string | null> {
    const args = ["image", "inspect", "--format", "{{.Architecture}}", image];
    const result = await this.docker(args);
    if (result.code !== 0) {
      if (notFound(result.stderr)) return null;
      throw failure(args, result);
    }
    const architecture = result.stdout.toString("utf8").trim();
    return architecture ? normalizeArchitecture(architecture) : null;
  }

  async pullImage(image: string, onProgress: (line: string) => void): Promise<void> {
    const args = ["pull", "--platform", RUNNER_AGENT_IMAGE_PLATFORM, image];
    const result = await this.docker(args, { timeoutMs: 30 * 60_000, onStdoutLine: onProgress });
    if (result.code !== 0) throw failure(args, result);
  }

  async imageUser(image: string): Promise<string | null> {
    const args = ["image", "inspect", "--format", "{{json .Config.User}}", image];
    const result = await this.docker(args);
    if (result.code !== 0) {
      if (notFound(result.stderr)) return null;
      throw failure(args, result);
    }
    try {
      const user = JSON.parse(result.stdout.toString("utf8").trim() || '""') as unknown;
      return typeof user === "string" ? user : "";
    } catch {
      return "";
    }
  }

  async runOnce(image: string, argv: readonly string[], socketMount?: string): Promise<void> {
    const [entrypoint, ...rest] = argv;
    if (!entrypoint) throw new Error("A probe needs a command");
    const args = ["run", "--rm", "--pull", "never", "--platform", RUNNER_AGENT_IMAGE_PLATFORM, "--network", "none", ...(socketMount ? ["-v", socketMount] : []), "--entrypoint", entrypoint, image, ...rest];
    const result = await this.docker(args, { timeoutMs: 120_000 });
    if (result.code !== 0) throw failure(args, result);
  }

  async buildImage(tag: string, dockerfile: string, labels: Record<string, string>, onProgress: (line: string) => void): Promise<string> {
    const args = ["build", "--pull=false", "--platform", RUNNER_AGENT_IMAGE_PLATFORM,
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]), "-t", tag, "-"];
    const result = await this.docker(args, { input: Buffer.from(dockerfile, "utf8"), timeoutMs: 30 * 60_000, onStdoutLine: onProgress });
    const log = `${result.stdout.toString("utf8")}\n${result.stderr}`.trim();
    if (result.code !== 0) throw new Error(`docker build failed: ${log.split("\n").slice(-20).join("\n") || `exit ${result.code}`}`);
    return log;
  }

  async listImages(labels: Record<string, string>): Promise<BackendImage[]> {
    const args = ["image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}}",
      ...Object.entries(labels).flatMap(([key, value]) => ["--filter", `label=${key}=${value}`])];
    const result = await this.docker(args);
    if (result.code !== 0) throw failure(args, result);
    const references = [...new Set(result.stdout.toString("utf8").split("\n").map(line => line.trim()).filter(line => line && !line.endsWith(":<none>")))];
    const images: BackendImage[] = [];
    for (const reference of references) {
      const inspected = await this.docker(["image", "inspect", "--format", "{{json .Created}}\t{{json .Config.Labels}}", reference]);
      if (inspected.code !== 0) continue;
      const [created = '""', encodedLabels = "null"] = inspected.stdout.toString("utf8").trim().split("\t");
      let createdAt = 0;
      let imageLabels: Record<string, string> = {};
      try { createdAt = Date.parse(JSON.parse(created) as string) || 0; } catch { createdAt = 0; }
      try { imageLabels = (JSON.parse(encodedLabels) as Record<string, string> | null) ?? {}; } catch { imageLabels = {}; }
      images.push({ reference, createdAt, labels: imageLabels });
    }
    return images;
  }

  async removeImage(reference: string): Promise<void> {
    const args = ["image", "rm", reference];
    const result = await this.docker(args);
    if (result.code !== 0 && !notFound(result.stderr) && !/being used by|is using its referenced image|conflict/i.test(result.stderr)) throw failure(args, result);
  }

  async create(args: string[]): Promise<void> {
    const full = ["create", ...args];
    const result = await this.docker(full);
    if (result.code !== 0) throw failure(full, result);
  }

  async copyIn(container: string, archive: Uint8Array): Promise<void> {
    // Without `--archive` Docker creates the entries owned by the container's root, with the archive's modes.
    const args = ["cp", "-", `${container}:/`];
    const result = await this.docker(args, { input: archive });
    if (result.code !== 0) throw failure(args, result);
  }

  /**
   * Starts the container attached, and resolves only once the engine shows
   * it started: `docker start --attach` exits with the container's own
   * status, so its exit code alone cannot tell a failed start from a run
   * that started and exited at once. A container still `created` after the
   * client ended (or carrying the engine's start error) did not start: that
   * rejects with the engine's error or the client's stderr.
   */
  async start(container: string, handlers: BackendOutputHandlers, stdin?: BackendStdin): Promise<BackendAttachment> {
    const attachment = this.spawnAttached(["start", "--attach", ...(stdin ? ["--interactive"] : []), container], handlers, stdin);
    let clientEnded = false;
    void attachment.ended.then(() => { clientEnded = true; });
    const deadline = Date.now() + START_CONFIRM_TIMEOUT_MS;
    for (;;) {
      await Promise.race([attachment.ended, new Promise(resolve => setTimeout(resolve, this.startPollMs))]);
      const ended = clientEnded;
      // An inspection that failed outright says nothing yet; a missing container means it is gone.
      const state = await this.inspect(container).catch(() => undefined);
      if (state?.started) return attachment;
      if (state?.error || ended || state === null) {
        attachment.detach();
        const outcome = ended ? await attachment.outcome : null;
        const reason = state?.error || outcome?.error || outcome?.stderrTail.trim()
          || (state ? `exit ${outcome?.code ?? "unknown"}` : "the container no longer exists");
        throw new Error(`docker start failed: ${reason}`);
      }
      if (Date.now() > deadline) {
        attachment.detach();
        throw new Error(`docker start failed: ${container} did not start within ${START_CONFIRM_TIMEOUT_MS / 1000}s`);
      }
    }
  }

  async attach(container: string, handlers: BackendOutputHandlers): Promise<BackendAttachment> {
    return this.spawnAttached(["attach", "--no-stdin", "--sig-proxy=false", container], handlers);
  }

  /**
   * Delivers `signal` once, gives the container `timeoutSeconds` to exit,
   * and only then forces it with SIGKILL. `docker stop` is not used: it would
   * send the container's own stop signal (SIGTERM by default) at once, cutting
   * short the cleanup the requested signal started. `docker kill --signal` and
   * `docker wait` exist on every engine.
   */
  async stop(container: string, signal: string, timeoutSeconds: number): Promise<void> {
    const gone = (result: DockerCommandResult): boolean => notFound(result.stderr) || /is not running/i.test(result.stderr);
    const signalArgs = ["kill", "--signal", signal, container];
    const signalled = await this.docker(signalArgs);
    if (signalled.code !== 0) {
      if (gone(signalled)) return;
      // The signal was not delivered (an unknown signal, an unreachable daemon): no grace started, so nothing is forced.
      throw failure(signalArgs, signalled);
    }
    const graceMs = Math.max(0, timeoutSeconds) * 1000;
    const deadline = Date.now() + graceMs;
    // `docker wait` ends when the container has exited; the command timeout kills the client (code null) when it has not.
    // A wait that fails early (a dropped connection, say) proves nothing about the container, so it is retried
    // until the grace period has passed: SIGKILL never arrives before the requested timeout.
    for (let remaining = graceMs; remaining > 0; remaining = deadline - Date.now()) {
      const waited = await this.docker(["wait", container], { timeoutMs: remaining });
      if (waited.code === 0 || (waited.code !== null && gone(waited))) return;
      const left = deadline - Date.now();
      if (left > 0) await new Promise(resolve => setTimeout(resolve, Math.min(left, this.startPollMs)));
    }
    const args = ["kill", container];
    const forced = await this.docker(args);
    if (forced.code !== 0 && !gone(forced)) throw failure(args, forced);
  }

  async inspect(container: string): Promise<BackendContainer | null> {
    const args = ["inspect", "--type", "container", "--format", "{{json .}}", container];
    const result = await this.docker(args);
    if (result.code !== 0) {
      if (containerMissing(result, container)) return null;
      throw failure(args, result);
    }
    return parseDockerInspect(result.stdout.toString("utf8"));
  }

  async stats(container: string): Promise<ComputeUsageSample | null> {
    // The container's own cgroup, read inside it; `docker stats` when that is unavailable.
    const cgroup = await this.docker(["exec", container, "sh", "-c", CONTAINER_CGROUP_REPORT_SCRIPT], { timeoutMs: SAMPLE_TIMEOUT_MS });
    const sample = cgroup.code === 0 ? parseCgroupReport(cgroup.stdout.toString("utf8"), Date.now()) : null;
    if (sample) return sample;
    const stats = await this.docker(["stats", "--no-stream", "--format", "{{.CPUPerc}}\t{{.MemUsage}}", container], { timeoutMs: SAMPLE_TIMEOUT_MS });
    return stats.code === 0 ? parseDockerStatsLine(stats.stdout.toString("utf8"), Date.now()) : null;
  }

  async copyOut(container: string, path: string): Promise<Uint8Array | null> {
    const args = ["cp", `${container}:${path}`, "-"];
    const result = await this.docker(args);
    if (result.code !== 0) {
      if (notFound(result.stderr)) return null;
      throw failure(args, result);
    }
    return result.stdout;
  }

  exec(container: string, argv: string[]): BackendProcess {
    const child = spawn("docker", ["exec", "--interactive", container, ...argv], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code));
      child.on("error", () => resolve(null));
    });
    child.stdin.on("error", () => undefined);
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill: () => { child.kill("SIGTERM"); } };
  }

  async list(labels: Record<string, string>): Promise<BackendContainer[]> {
    const args = ["ps", "--all", "--no-trunc", "--format", "{{.Names}}",
      ...Object.entries(labels).flatMap(([key, value]) => ["--filter", `label=${key}=${value}`])];
    const result = await this.docker(args);
    if (result.code !== 0) throw failure(args, result);
    const names = result.stdout.toString("utf8").split("\n").map(line => line.trim()).filter(Boolean);
    const containers: BackendContainer[] = [];
    for (const name of names) {
      const container = await this.inspect(name);
      if (container) containers.push(container);
    }
    return containers;
  }

  async remove(container: string): Promise<void> {
    const args = ["rm", "--force", "--volumes", container];
    const result = await this.docker(args);
    if (result.code !== 0 && !containerMissing(result, container)) throw failure(args, result);
  }
}
