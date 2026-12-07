/**
 * The Docker backend of `propr runner`, driven entirely through the Docker
 * CLI (so Docker Engine on Linux and Docker Desktop on macOS behave the same;
 * `DOCKER_HOST` and contexts are honoured as the CLI honours them).
 */
import { spawn } from "node:child_process";
import { CONTAINER_CGROUP_REPORT_SCRIPT, parseCgroupReport, parseDockerStatsLine, type ComputeUsageSample } from "@propr/shared";
import {
  normalizeArchitecture,
  type BackendAttachment,
  type BackendContainer,
  type BackendEngineInfo,
  type BackendOutputHandlers,
  type BackendProcess,
  type RunnerExecutionBackend,
} from "./backend.js";

const COMMAND_TIMEOUT_MS = 60_000;
const SAMPLE_TIMEOUT_MS = 10_000;
const COPY_LIMIT_BYTES = 512 * 1024 * 1024 + 64 * 1024;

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
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (options.onStdoutLine && pendingLine.trim()) options.onStdoutLine(pendingLine);
    resolve({ code, stdout: Buffer.concat(stdout), stderr });
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end(options.input ? Buffer.from(options.input) : undefined);
});

const notFound = (stderr: string): boolean => /No such (container|object|image)|Could not find the file|no such file/i.test(stderr);

function failure(args: string[], result: DockerCommandResult): Error {
  return new Error(`docker ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
}

function attachProcess(args: string[], handlers: BackendOutputHandlers, stdin?: Uint8Array): BackendAttachment {
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.on("data", (chunk: Buffer) => handlers.onStdout(chunk));
  child.stderr.on("data", (chunk: Buffer) => handlers.onStderr(chunk));
  child.stdin.on("error", () => undefined);
  if (stdin) child.stdin.end(Buffer.from(stdin));
  else child.stdin.end();
  const ended = new Promise<void>((resolve) => {
    child.on("close", () => resolve());
    child.on("error", () => resolve());
  });
  return { ended, detach: () => { child.kill("SIGTERM"); } };
}

interface DockerInspectJson {
  Name?: string;
  State?: { Running?: boolean; ExitCode?: number; Status?: string };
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
  constructor(private readonly docker: DockerCommandRunner = runDockerCommand) {}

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
    const args = ["pull", image];
    const result = await this.docker(args, { timeoutMs: 30 * 60_000, onStdoutLine: onProgress });
    if (result.code !== 0) throw failure(args, result);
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

  async start(container: string, handlers: BackendOutputHandlers, stdin?: Uint8Array): Promise<BackendAttachment> {
    return attachProcess(["start", "--attach", ...(stdin ? ["--interactive"] : []), container], handlers, stdin);
  }

  async attach(container: string, handlers: BackendOutputHandlers): Promise<BackendAttachment> {
    return attachProcess(["attach", "--no-stdin", "--sig-proxy=false", container], handlers);
  }

  async stop(container: string, signal: string, timeoutSeconds: number): Promise<void> {
    // `docker kill --signal` exists on every engine; `docker stop` then forces the exit after the timeout.
    await this.docker(["kill", "--signal", signal, container]);
    const args = ["stop", "--time", String(Math.max(0, Math.ceil(timeoutSeconds))), container];
    const result = await this.docker(args, { timeoutMs: (timeoutSeconds + 30) * 1000 });
    if (result.code !== 0 && !notFound(result.stderr) && !/is not running/i.test(result.stderr)) throw failure(args, result);
  }

  async inspect(container: string): Promise<BackendContainer | null> {
    const args = ["inspect", "--type", "container", "--format", "{{json .}}", container];
    const result = await this.docker(args);
    if (result.code !== 0) {
      if (notFound(result.stderr)) return null;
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
    if (result.code !== 0 && !notFound(result.stderr)) throw failure(args, result);
  }
}
