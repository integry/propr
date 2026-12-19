import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { constants, promises as fs } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import {
  createTarArchive, DOCKER_CONTAINER_FILE_LIMIT_BYTES, extractTarFiles, parseCgroupReport, renderAgentEntrypoint,
  type RunnerRunSpec, type TarFileEntry,
} from "@propr/shared";
import {
  INTERACTIVE_STDIN, RunnerCreateNotSubmittedError, normalizeArchitecture, type BackendAttachment, type BackendContainer, type BackendOutputHandlers,
  type BackendProcess, type BackendStdin, type RunnerExecutionBackend,
} from "./backend.js";

const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const nodeEnv = { PATH, HOME: "/home/node", USER: "node", LOGNAME: "node" };

export function requireEphemeralLauncher(): void {
  if (process.platform !== "linux" || process.getuid?.() !== 0) {
    throw new Error("--ephemeral must start as root in the Linux agent image (set the job user to 0)");
  }
}

function asNode(argv: string[]) {
  return process.getuid?.() === 0 ? ["/usr/local/bin/su-exec", "node", ...argv] : argv;
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

// Walk relative to open directory descriptors. An agent replacing a parent
// with a symlink during collection must never redirect a privileged read.
async function archiveLocal(path: string) {
  if (!path.startsWith("/") || normalize(path) !== path || path === "/") throw new Error("Expected an absolute result path");
  const files: TarFileEntry[] = [];
  let remaining = DOCKER_CONTAINER_FILE_LIMIT_BYTES;
  async function visit(parent: string, [name, ...rest]: string[], relative: string): Promise<void> {
    const file = await fs.open(join(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const dir = `/proc/self/fd/${file.fd}`;
      if (rest.length) return await visit(dir, rest, relative);
      if (stat.isDirectory()) {
        for (const child of await fs.readdir(dir)) await visit(dir, [child], join(relative, child));
      } else if (stat.isFile()) {
        remaining -= stat.size;
        if (remaining < 0) throw new Error(`${path} exceeds the file transfer limit`);
        files.push({ path: relative, mode: stat.mode, data: await file.readFile() });
      }
    } finally { await file.close(); }
  }
  try { await visit("/", path.slice(1).split("/"), basename(path)); }
  catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
  return createTarArchive(files);
}

/** One provider-owned Linux sandbox. Only the trusted clone transport starts
 * as root. Its setup and agent launchers switch to node after token removal. */
export class ProcessRunnerBackend implements RunnerExecutionBackend {
  private state?: BackendContainer;
  private spec?: RunnerRunSpec;
  private child?: ChildProcessWithoutNullStreams;
  private ended?: Promise<void>;
  constructor(readonly serviceEnforcesAllowlist = false) {}

  async info() {
    return { version: "direct", engineOs: process.platform, engineArchitecture: normalizeArchitecture(process.arch),
      cpus: availableParallelism(), memoryBytes: totalmem() };
  }
  async imageArchitecture() { return normalizeArchitecture(process.arch); }
  async imageUser() { return "node"; }
  async listImages() { return []; }
  async removeImage() {}
  async pullImage(): Promise<never> { throw new Error("Ephemeral runners use the current image"); }
  async buildImage(): Promise<never> { throw new Error("Ephemeral runners install runtime packages at start"); }
  async runOnce(): Promise<never> { throw new Error("Ephemeral runners cannot probe another image"); }
  async create(): Promise<never> { throw new Error("Expected a direct process spec"); }
  async attach(): Promise<never> { throw new Error("A disposable process cannot be adopted"); }

  async createProcess(name: string, labels: Record<string, string>, spec: RunnerRunSpec) {
    if (this.spec) throw new RunnerCreateNotSubmittedError("Ephemeral runner already used");
    if (spec.network.mode === "none" || spec.network.name === "none") throw new RunnerCreateNotSubmittedError("A direct process cannot disable networking");
    this.spec = spec;
    this.state = { name, labels, running: false, exitCode: null };
  }

  async copyIn(_name: string, archive: Uint8Array) {
    for (const file of extractTarFiles(archive)) {
      const path = join("/", file.path);
      const parent = dirname(path);
      await fs.mkdir(parent, { recursive: true, mode: 0o755 });
      if (await fs.realpath(parent) !== parent) throw new Error(`Upload traverses a symlink: ${path}`);
      await fs.writeFile(path, file.data, { flag: "wx", mode: file.mode });
    }
  }

  async start(name: string, handlers: BackendOutputHandlers, stdin?: BackendStdin): Promise<BackendAttachment> {
    const spec = this.spec;
    const state = this.state;
    if (!spec || !state || state.name !== name || this.child) throw new Error("No pending direct process");
    const { entrypoint, wrapperArgs } = renderAgentEntrypoint(spec);
    const clone = spec.workspace.mode === "clone";
    const command = [entrypoint ?? "/home/node/agent-entrypoint.sh", ...wrapperArgs, ...spec.args];
    const [program, ...args] = clone ? command : asNode(command);
    // Never inherit the service environment (in particular the join token).
    const env: NodeJS.ProcessEnv = {
      ...nodeEnv, NODE_OPTIONS: "--max-old-space-size=8192", AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      UV_TOOL_DIR: "/opt/uv/tools", UV_TOOL_BIN_DIR: "/usr/local/bin", UV_PYTHON_INSTALL_DIR: "/opt/uv/python",
    };
    for (const variable of [...(spec.repoSetup?.env ?? []), ...[...spec.env].sort((a, b) => a.order - b.order)]) {
      if (variable.name.startsWith("PROPR_RUNNER_") || (!clone && variable.name === "PROPR_WORKSPACE_GIT_TOKEN")) continue;
      env[variable.name] = variable.value;
    }
    const child = spawn(program, args, { env, cwd: spec.workdir, detached: true, stdio: "pipe" });
    this.child = child;
    child.stdout.on("data", handlers.onStdout);
    child.stderr.on("data", handlers.onStderr);
    child.stdin.on("error", () => {}); // The provider may close stdin early.
    const interactive = stdin === INTERACTIVE_STDIN;
    if (!interactive) child.stdin.end(stdin);
    const ended = new Promise<void>(resolve => {
      let drainTimer: NodeJS.Timeout | undefined;
      child.once("exit", code => {
        state.running = false;
        state.exitCode = code;
        // The launcher owns the run. Stop its group, then drain buffered
        // output even if a descendant in another session retains a pipe.
        signalGroup(child.pid!, "SIGKILL");
        drainTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          resolve();
        }, 250);
      });
      child.once("close", () => {
        clearTimeout(drainTimer);
        resolve();
      });
    });
    this.ended = ended;
    await once(child, "spawn");
    state.running = state.started = true;
    return { ended, detach() {}, ...(interactive ? { input: child.stdin } : {}) };
  }

  async stop(_name: string, signal: string, timeoutSeconds: number) {
    const pid = this.liveGroup();
    if (!pid || !this.ended) return this.ended;
    if (signal === "SIGKILL") {
      this.forceStop(pid);
      return this.ended;
    }
    signalGroup(pid, signal as NodeJS.Signals);
    const timer = setTimeout(() => {
      if (this.liveGroup() === pid) this.forceStop(pid);
    }, timeoutSeconds * 1000);
    try { await this.ended; } finally { clearTimeout(timer); }
  }

  // After exit the group has already been killed and its ID can be reused.
  private liveGroup() {
    const child = this.child;
    return child && child.exitCode === null && child.signalCode === null ? child.pid : undefined;
  }

  private forceStop(pid: number) {
    signalGroup(pid, "SIGKILL");
    // A daemonized descendant can retain a pipe outside the group. It must
    // not keep the launcher (and therefore the sandbox) alive after fencing.
    this.child?.stdin.destroy();
    this.child?.stdout.destroy();
    this.child?.stderr.destroy();
  }

  async remove(name: string) {
    if (this.state?.name !== name) return;
    const pid = this.liveGroup();
    if (pid) this.forceStop(pid);
    await this.ended;
    this.state = undefined;
  }
  async inspect(name: string) { return this.state?.name === name ? { ...this.state } : null; }
  async list() { return this.state ? [{ ...this.state }] : []; }
  async copyOut(_name: string, path: string) { return archiveLocal(path); }

  async stats() {
    const read = (file: string) => fs.readFile(`/sys/fs/cgroup/${file}`, "utf8").catch(() => "");
    const [cpu, memory] = await Promise.all([read("cpu.stat"), read("memory.current")]);
    return parseCgroupReport(`${cpu}\nmemory.current ${memory}`, Date.now());
  }

  exec(_name: string, argv: string[]): BackendProcess {
    const [program, ...args] = asNode(argv);
    const child = spawn(program, args, { env: nodeEnv, cwd: "/", stdio: "pipe" });
    const exited = new Promise<number | null>(resolve => {
      child.once("error", () => resolve(null));
      child.once("close", resolve);
    });
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill: () => { child.kill("SIGKILL"); } };
  }
}
