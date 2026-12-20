/**
 * A Docker lifecycle simulator for `propr runner` tests: containers with
 * labels, files, output and exit codes, all in memory. `exec` of the forward
 * sidecar runs the real sidecar script as a local Node process, so a forward
 * test relays real TCP bytes.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { PassThrough } from "node:stream";
import { createTarArchive, extractTarFiles, type ComputeUsageSample } from "@propr/shared";
import type {
  BackendAttachment,
  BackendContainer,
  BackendEngineInfo,
  BackendImage,
  BackendOutputHandlers,
  BackendProcess,
  BackendStdin,
  RunnerExecutionBackend,
} from "../backend.js";
import { INTERACTIVE_STDIN, RunnerCreateNotSubmittedError } from "../backend.js";

export interface SimulatedFile {
  data: Buffer;
  mode: number;
  uid: number;
  gid: number;
}

export interface SimulatedContainer {
  name: string;
  image: string;
  labels: Record<string, string>;
  env: Record<string, string>;
  /** Host paths the container would bind-mount. */
  binds: string[];
  createArgs: string[];
  /** Arguments after the image. */
  command: string[];
  state: "created" | "running" | "exited";
  exitCode: number | null;
  files: Map<string, SimulatedFile>;
  stdin?: Buffer;
  /** The open stdin of a container started interactively: what `write-stdin` wrote arrives here. */
  input?: PassThrough;
  cpuSeconds: number;
}

interface Attachment {
  handlers: BackendOutputHandlers;
  end: () => void;
}

const VALUE_FLAGS = new Set([
  "--name", "--label", "--env-file", "-e", "--user", "--network", "-w", "--entrypoint", "--memory", "--memory-swap", "--cpus",
  "--pids-limit", "--security-opt", "--cap-add", "--tmpfs", "-v", "--mount", "--platform",
]);

/** A derived image the simulator built. */
export interface SimulatedBuild {
  tag: string;
  dockerfile: string;
  labels: Record<string, string>;
}

export class DockerSimulator implements RunnerExecutionBackend {
  readonly containers = new Map<string, SimulatedContainer>();
  /** Local images and their architectures. */
  readonly images = new Map<string, string>();
  readonly pulls: string[] = [];
  readonly operations: string[] = [];
  engine: BackendEngineInfo = {
    version: "27.3.1", engineOs: "linux", engineArchitecture: "amd64", operatingSystem: "Docker Simulator", cpus: 8, memoryBytes: 16 * 1024 ** 3,
  };
  /** Runs when a container starts: emit output or exit through the simulator. */
  program?: (container: SimulatedContainer, simulator: DockerSimulator) => void;
  /** Architecture a pulled image gets. */
  pulledArchitecture = "amd64";
  /** Awaited before a `create` takes effect (a slow engine). */
  beforeCreate?: () => Promise<void>;
  /** Awaited once a `create` took effect, before it answers; rejecting models a client that failed after the engine created the container. */
  afterCreate?: (container: string) => Promise<void>;
  /** Awaited before an `inspect` answers. */
  beforeInspect?: () => Promise<void>;
  /** Awaited before a `copyOut` reads (a slow engine). */
  beforeCopyOut?: (container: string, path: string) => Promise<void>;
  /** Awaited before a `start` takes effect. */
  beforeStart?: () => Promise<void>;
  /** Awaited before a `list` answers. */
  beforeList?: () => Promise<void>;
  /** When set, `inspect` fails with this error (an unreachable engine). */
  inspectError?: string;
  /** When set, `attach` fails with this error. */
  attachError?: string;
  /** When set, `attach` answers but the client ends at once while the container keeps running (a Docker client that keeps dying). */
  attachEndsAtOnce = false;
  /** How many `attach` calls answered with an attachment. */
  attachCount = 0;
  /** Awaited before a `remove` reaches the engine (a Docker client that has not submitted its request yet). */
  beforeRemove?: (container: string) => Promise<void>;
  /** Awaited once a `remove` took effect, before it answers (a runner that never hears back models a crash after the removal). */
  afterRemove?: (container: string) => Promise<void>;
  /** The next this-many removals fail as an unreachable engine would. */
  failRemovals = 0;
  /** When set, `start` fails with this engine error and the container stays `created`. */
  startError?: string;
  /** When set, `pullImage` fails with this registry error. */
  pullError?: string;
  /** When set, starting an image (`runOnce`) fails with this error: an engine without emulation for its platform. */
  runError?: string;
  /** Images `runOnce` started, with their argv. */
  readonly runs: Array<{ image: string; argv: string[] }> = [];
  /** USER of local images (default `node`). */
  readonly imageUsers = new Map<string, string>();
  /** Labels and creation times of local images. */
  readonly imageMeta = new Map<string, { labels: Record<string, string>; createdAt: number }>();
  readonly builds: SimulatedBuild[] = [];
  readonly removedImages: string[] = [];
  /** Awaited before a `removeImage` takes effect (a slow engine still deleting the image). */
  beforeImageRemove?: (reference: string) => Promise<void>;
  /** When set, `buildImage` fails with this error. */
  buildError?: string;
  private readonly attachments = new Map<string, Set<Attachment>>();
  private readonly execs = new Set<{ kill(): void }>();

  async info(): Promise<BackendEngineInfo> { return { ...this.engine }; }

  async imageArchitecture(image: string): Promise<string | null> { return this.images.get(image) ?? null; }

  async pullImage(image: string, onProgress: (line: string) => void): Promise<void> {
    this.pulls.push(image);
    if (this.pullError) throw new Error(`docker pull failed: ${this.pullError}`);
    onProgress(`${image}: Pulling fs layer`);
    onProgress(`Digest: ${image.split("@")[1] ?? "sha256:simulated"}`);
    this.images.set(image, this.pulledArchitecture);
  }

  async imageUser(image: string): Promise<string | null> {
    if (!this.images.has(image)) return null;
    return this.imageUsers.get(image) ?? "node";
  }

  async runOnce(image: string, argv: readonly string[]): Promise<void> {
    if (!this.images.has(image)) throw new Error(`docker run failed: No such image: ${image}`);
    this.runs.push({ image, argv: [...argv] });
    if (this.runError) throw new Error(`docker run failed: ${this.runError}`);
  }

  async buildImage(tag: string, dockerfile: string, labels: Record<string, string>, onProgress: (line: string) => void): Promise<string> {
    this.builds.push({ tag, dockerfile, labels: { ...labels } });
    onProgress(`building ${tag}`);
    if (this.buildError) throw new Error(`docker build failed: ${this.buildError}`);
    const base = /^FROM (\S+)/.exec(dockerfile)?.[1];
    this.images.set(tag, (base && this.images.get(base)) || this.pulledArchitecture);
    this.imageMeta.set(tag, { labels: { ...labels }, createdAt: Date.now() });
    return `built ${tag}`;
  }

  async listImages(labels: Record<string, string>): Promise<BackendImage[]> {
    return [...this.imageMeta].filter(([reference, meta]) => this.images.has(reference) && Object.entries(labels).every(([key, value]) => meta.labels[key] === value))
      .map(([reference, meta]) => ({ reference, createdAt: meta.createdAt, labels: { ...meta.labels } }));
  }

  async removeImage(reference: string): Promise<void> {
    await this.beforeImageRemove?.(reference);
    if ([...this.containers.values()].some(container => container.image === reference)) return;
    if (this.images.delete(reference)) this.removedImages.push(reference);
    this.imageMeta.delete(reference);
  }

  async create(args: string[]): Promise<void> {
    this.operations.push(`create ${args.join(" ")}`);
    const labels: Record<string, string> = {};
    const env: Record<string, string> = {};
    const binds: string[] = [];
    let name = "";
    let index = 0;
    for (; index < args.length; index++) {
      const arg = args[index];
      if (!arg.startsWith("-")) break;
      if (!VALUE_FLAGS.has(arg)) continue;
      const value = args[++index];
      if (arg === "--name") name = value;
      else if (arg === "--label") { const at = value.indexOf("="); labels[value.slice(0, at)] = value.slice(at + 1); }
      else if (arg === "-e") { const at = value.indexOf("="); env[value.slice(0, at)] = value.slice(at + 1); }
      else if (arg === "--env-file") {
        for (const line of readFileSync(value, "utf8").split("\n")) {
          const at = line.indexOf("=");
          if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
        }
      } else if (arg === "-v" || arg === "--mount") binds.push(value);
    }
    const image = args[index];
    // An in-flight engine request already copied its arguments and env file from the client.
    await this.beforeCreate?.();
    if (!this.images.has(image)) throw new RunnerCreateNotSubmittedError(`docker create failed: No such image: ${image}`);
    if (!name || this.containers.has(name)) throw new RunnerCreateNotSubmittedError(`docker create failed: name ${name} is in use`);
    this.containers.set(name, {
      name, image, labels, env, binds, createArgs: args, command: args.slice(index + 1),
      state: "created", exitCode: null, files: new Map(), cpuSeconds: 0,
    });
    await this.afterCreate?.(name);
  }

  async copyIn(container: string, archive: Uint8Array): Promise<void> {
    const target = this.require(container);
    this.operations.push(`cp - ${container}:/`);
    for (const file of extractTarFiles(archive)) {
      target.files.set(`/${file.path}`, { data: Buffer.from(file.data), mode: file.mode, uid: file.uid, gid: file.gid });
    }
  }

  async start(container: string, handlers: BackendOutputHandlers, stdin?: BackendStdin): Promise<BackendAttachment> {
    await this.beforeStart?.();
    const target = this.require(container);
    if (target.state !== "created") throw new Error(`docker start failed: ${container} already started`);
    if (this.startError) throw new Error(`docker start failed: ${this.startError}`);
    target.state = "running";
    if (stdin === INTERACTIVE_STDIN) target.input = new PassThrough();
    else if (stdin) target.stdin = Buffer.from(stdin);
    const attachment = this.attachTo(container, handlers);
    queueMicrotask(() => this.program?.(target, this));
    return target.input ? { ...attachment, input: target.input } : attachment;
  }

  async attach(container: string, handlers: BackendOutputHandlers): Promise<BackendAttachment> {
    if (this.attachError) throw new Error(`docker attach failed: ${this.attachError}`);
    const target = this.require(container);
    if (target.state !== "running") throw new Error(`docker attach failed: ${container} is not running`);
    this.attachCount++;
    if (this.attachEndsAtOnce) {
      const attachment = this.attachTo(container, handlers);
      queueMicrotask(() => attachment.detach());
      return attachment;
    }
    return this.attachTo(container, handlers);
  }

  /** Output from the simulated process. */
  emit(container: string, stream: "stdout" | "stderr", data: string | Buffer): void {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (const attachment of this.attachments.get(container) ?? []) {
      if (stream === "stdout") attachment.handlers.onStdout(chunk);
      else attachment.handlers.onStderr(chunk);
    }
  }

  /** Every client attachment to a container ends while the container keeps running (the Docker client died). */
  dropAttachments(container: string): void {
    this.endAttachments(container);
  }

  /** The simulated process exits. */
  exit(container: string, code: number): void {
    const target = this.containers.get(container);
    if (!target || target.state !== "running") return;
    target.state = "exited";
    target.exitCode = code;
    this.endAttachments(container);
  }

  /** Writes a file inside the container (as the agent would). */
  writeFile(container: string, path: string, data: string | Buffer, mode = 0o644): void {
    this.require(container).files.set(path, { data: Buffer.isBuffer(data) ? data : Buffer.from(data), mode, uid: 1000, gid: 1000 });
  }

  async stop(container: string, signal: string): Promise<void> {
    this.operations.push(`stop ${signal} ${container}`);
    const target = this.containers.get(container);
    if (target?.state === "running") this.exit(container, signal === "SIGKILL" ? 137 : 143);
  }

  async inspect(container: string): Promise<BackendContainer | null> {
    await this.beforeInspect?.();
    if (this.inspectError) throw new Error(`docker inspect failed: ${this.inspectError}`);
    const target = this.containers.get(container);
    if (!target) return null;
    return {
      name: target.name, labels: { ...target.labels }, running: target.state === "running", exitCode: target.exitCode, started: target.state !== "created",
    };
  }

  async stats(container: string): Promise<ComputeUsageSample | null> {
    const target = this.containers.get(container);
    if (target?.state !== "running") return null;
    target.cpuSeconds += 0.5;
    return { atMs: Date.now(), cpuSeconds: target.cpuSeconds, memoryBytes: 128 * 1024 * 1024 };
  }

  async copyOut(container: string, path: string): Promise<Uint8Array | null> {
    await this.beforeCopyOut?.(container, path);
    const target = this.containers.get(container);
    if (!target) return null;
    const file = target.files.get(path);
    if (file) return createTarArchive([{ path: posix.basename(path), data: file.data, mode: file.mode, uid: file.uid, gid: file.gid }]);
    const prefix = `${path.replace(/\/+$/, "")}/`;
    const entries = [...target.files.entries()].filter(([filePath]) => filePath.startsWith(prefix));
    if (entries.length === 0) return null;
    const base = posix.basename(prefix);
    return createTarArchive(entries.map(([filePath, entry]) => ({
      path: `${base}/${filePath.slice(prefix.length)}`, data: entry.data, mode: entry.mode, uid: entry.uid, gid: entry.gid,
    })));
  }

  exec(container: string, argv: string[]): BackendProcess {
    const target = this.containers.get(container);
    if (target?.state === "running" && argv[0] === "node" && argv[1] === "-e") {
      // Inside the run's network namespace this would be the container's loopback; here it is the host's.
      const child = spawn(process.execPath, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
      const exited = new Promise<number | null>(resolve => child.on("close", code => resolve(code)));
      const handle = { kill: () => { child.kill("SIGTERM"); } };
      this.execs.add(handle);
      void exited.then(() => this.execs.delete(handle));
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill: handle.kill };
    }
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stderr.end(`exec failed in ${container}\n`);
    stdout.end();
    return { stdin: new PassThrough(), stdout, stderr, exited: Promise.resolve(127), kill: () => undefined };
  }

  async list(labels: Record<string, string>): Promise<BackendContainer[]> {
    await this.beforeList?.();
    return [...this.containers.values()]
      .filter(container => Object.entries(labels).every(([key, value]) => container.labels[key] === value))
      .map(container => ({ name: container.name, labels: { ...container.labels }, running: container.state === "running", exitCode: container.exitCode }));
  }

  async remove(container: string): Promise<void> {
    await this.beforeRemove?.(container);
    if (this.failRemovals > 0) {
      this.failRemovals--;
      this.operations.push(`rm-failed ${container}`);
      throw new Error("docker rm failed: Cannot connect to the Docker daemon");
    }
    this.operations.push(`rm ${container}`);
    const target = this.containers.get(container);
    if (target?.state === "running") { target.state = "exited"; target.exitCode = 137; }
    this.endAttachments(container);
    this.containers.delete(container);
    await this.afterRemove?.(container);
  }

  /** Stops every sidecar process the simulator started. */
  dispose(): void {
    for (const exec of this.execs) exec.kill();
  }

  private require(container: string): SimulatedContainer {
    const target = this.containers.get(container);
    if (!target) throw new Error(`No such container: ${container}`);
    return target;
  }

  private attachTo(container: string, handlers: BackendOutputHandlers): BackendAttachment {
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    const attachment: Attachment = { handlers, end };
    const set = this.attachments.get(container) ?? new Set();
    set.add(attachment);
    this.attachments.set(container, set);
    return { ended, detach: () => { set.delete(attachment); end(); } };
  }

  private endAttachments(container: string): void {
    for (const attachment of this.attachments.get(container) ?? []) attachment.end();
    this.attachments.delete(container);
  }
}
