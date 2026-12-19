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
import { openRunEgress, removeRunEgressRoot, type RunEgressState } from "./egress.js";
import { EGRESS_BRIDGE_PRELUDE } from "@propr/shared/dist/egressBridge.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch, hostname, platform } from "node:os";
import { join, posix, resolve } from "node:path";
import {
  DEFAULT_RUNNER_GRACE_MS,
  DEFAULT_RUNNER_LEASE_MS,
  DEFAULT_RUNNER_SEND_WINDOW_BYTES,
  DEFAULT_RUNNER_SPOOL_CAP_BYTES,
  DOCKER_CONTAINER_FILE_LIMIT_BYTES,
  RUNNER_AGENT_IMAGE_PLATFORM,
  RUNNER_CONTAINER_LABELS,
  RUNNER_PROTOCOL_VERSION,
  agentImagePullRefusal,
  createTarArchive,
  extractSingleFileFromTar,
  extractTarFiles,
  renderDockerResourceArgs,
  renderDockerRunArgs,
  isDigestImageReference,
  isIsolatedRunnerLogin,
  isRunnerRuntimeImage,
  runnerImageExecution,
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
import { INTERACTIVE_STDIN, RunnerCreateNotSubmittedError, normalizeArchitecture, type BackendAttachment, type BackendContainer, type RunnerExecutionBackend } from "./backend.js";
import { ForwardRelay, forwardSidecarCommand } from "./forwardSidecar.js";
import { RunSpool, type RunEventBuffer } from "./spool.js";
import { TransientRunSpool } from "./transientSpool.js";
import { RunnerRuntimeImages, ensureAgentImage, probeAgentImage } from "./runtimeImages.js";

export const DEFAULT_RUNNER_SAMPLE_INTERVAL_MS = 15_000;
const DEFAULT_LEASE_CHECK_MS = 1_000;
/** One `write-stdin` carries keystrokes or a pasted code, never a file. */
const MAX_STDIN_WRITE_BYTES = 64 * 1024;
const REAP_STOP_TIMEOUT_SECONDS = 10;
/** Bytes the channel may hold unsent before forwards stop reading what their runs send (resumed once it drains). */
export const FORWARD_CHANNEL_BUFFER_BYTES = 1024 * 1024;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const RUN_FILE = "run.json";
const REAPED_FILE = "reaped.json";
const ORPHANS_FILE = "orphans.json";
const REAPING_FILE = "reaping.json";
const UNCONFIRMED_FILE = "unconfirmed.json";
const IDENTITY_FILE = "identity.json";
const OWNER_FILE = "owner.lock";


/** The dedicated connection must not accept task specs, repository transport, or uploaded files. */
function isLoginStart(request: RunnerRequestMap["start"]["request"]): boolean {
  const { spec, runId } = request;
  return isIsolatedRunnerLogin(runId) && spec.name === runId && request.interactiveStdin === true && request.files.length === 0
    && request.stdinBase64 === undefined && request.admissionToken === undefined
    && spec.stdin && spec.user === "node" && spec.workdir === "/home/node" && spec.workspace.mode === "none"
    && !spec.workspace.clone && !spec.repoSetup && !spec.env.length && !spec.mounts.length && !spec.envFiles.length
    && spec.security.noNewPrivileges === true && spec.security.capAdd.length === 0;
}

function isLoginCollect(request: RunnerRequestMap["collect"]["request"]): boolean {
  return !request.directories?.length && !!request.files?.length && request.files.every(path =>
    path.startsWith("/home/node/") && posix.normalize(path) === path && !/[\0\r\n]/.test(path));
}

interface LoginChannel {
  channel: RunnerSideChannel;
  welcomed: boolean;
  /** A reconnect resumes only runs the authenticated instance says it already holds. */
  runs: Set<string>;
}

export interface ProprRunnerOptions {
  /** Successful socket probe at enrolment. Absent on older runners. */
  restrictedNetwork?: boolean;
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
  /** Bytes the channel may hold unsent before forwards pause; {@link FORWARD_CHANNEL_BUFFER_BYTES} by default. */
  forwardChannelBufferBytes?: number;
  /** Bytes from the instance a forward may hold for its run before it is ended; see {@link ForwardRelay}. */
  forwardSidecarBufferBytes?: number;
  /** Resource sample interval; `0` turns sampling off. */
  sampleIntervalMs?: number;
  leaseCheckMs?: number;
  /** How long a derived runtime package image no run used is kept (7 days by default). */
  runtimeImageRetentionMs?: number;
  /** How often unused derived images are pruned; `0` turns the timer off (default hourly). */
  runtimeImagePruneMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * A reap the runner committed to, persisted before the container's removal starts and dropped
 * only once the reap's report is durable: a runner that crashes in between still reports it.
 */
interface ReapObligation {
  runId: string;
  container: string;
  leaseExpiredAt: number;
  whileDown: boolean;
}

/** What survives a runner restart about one run. Never the spec: it carries credentials. */
interface PersistedRun {
  runId: string;
  container: string;
  leaseExpiresAt: number;
  state: "created" | "running" | "exited";
  exitCode: number | null;
  streamOffsets: Record<RunnerStream, number>;
  /** An interactive session is never adopted after its stdin and transient transcript are gone. */
  interactiveStdin?: true;
  resultDir?: string;
  /** The image the run's container was created from (a derived runtime image is kept while a run uses it). */
  image?: string;
  /** A restricted run's proxy directory (the container's bind source) and policy: a restarted runner serves it again. */
  egressProxy?: RunEgressState;
}

interface ActiveRun extends PersistedRun {
  dir: string;
  spool: RunEventBuffer;
  /** Offset after the last event sent on the current connection. */
  sentOffset: number;
  attachment?: BackendAttachment;
  sampler?: NodeJS.Timeout;
  cpu: { seconds: number; atMs: number } | null;
  forwards: Map<string, ForwardRelay>;
  egress?: Awaited<ReturnType<typeof openRunEgress>>;
  /** Set while the runner itself stops, reaps or removes the run (cleared again when removal fails). */
  ending: boolean;
  /**
   * The runner committed to removing the run: the lease check retries the
   * removal until it succeeds, and the lease can no longer be renewed.
   * `leaseExpiredAt` is set when the removal is reported as a reap.
   */
  doomed?: { leaseExpiredAt?: number };
  /** Set once the runner dropped the run's state; it is never active again. */
  discarded: boolean;
  /**
   * Whether the container under the run's name is known to be this run's: its own `create`
   * succeeded, or it was adopted by its labels. Until then the name may be held by a container
   * that is someone else's, so nothing reaches the engine by that name on the run's behalf: a
   * removal or a lapsed lease only cancels the start, whose own cleanup removes whatever it creates.
   */
  containerOwned: boolean;
  /**
   * Its start was cancelled and gave up: the start's own cleanup owns its container (if it
   * created one), so a teardown that fails afterwards retires the run instead of resuming it.
   */
  startAbandoned?: boolean;
  /**
   * The attachment ended and nobody established why yet: it ended while the run was being torn
   * down, or the engine could not be inspected or reattached. The lease check looks again.
   */
  endedUnobserved?: boolean;
  /** An inspection of the run's ended attachment is in flight. */
  observing?: boolean;
  /** The engine could not be inspected or reattached since the attachment ended: reported once, until it recovers. */
  attachmentLost?: boolean;
  /**
   * The current attachment came from attaching again (after a lost attachment, or on adoption).
   * If it ends while the container still runs, the next attempt waits for the lease check, so a
   * Docker client that keeps failing is retried once per lease-check interval, not in a loop.
   */
  reattached?: BackendAttachment;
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

export interface RunnerIdentity {
  runnerId: string;
  instanceHash?: string;
}

/** A short key naming a runner identity (runner id and instance), safe in a file or container name. */
export function runnerIdentityKey(identity: RunnerIdentity): string {
  return createHash("sha256").update(`${identity.runnerId}\0${identity.instanceHash ?? ""}`).digest("hex").slice(0, 12);
}

/**
 * The container name of a run: fixed by the runner, never by the instance's
 * spec, and namespaced by the runner's identity (runner id and instance), so
 * two runners sharing a Docker engine never contend for the same name.
 */
export function runnerContainerName(identity: RunnerIdentity, runId: string): string {
  return `propr-runner-${runnerIdentityKey(identity)}-${runId}`;
}

/**
 * Claims a state directory for a runner identity: a directory another
 * identity (another runner id, or the same id serving another instance)
 * claimed is refused, since a runner deletes run state it has no container for.
 */
function claimStateDir(stateDir: string, identity: RunnerIdentity, write: boolean): void {
  const path = join(stateDir, IDENTITY_FILE);
  const wanted = { runnerId: identity.runnerId, instanceHash: identity.instanceHash ?? null };
  if (existsSync(path)) {
    const claimed = readJson<{ runnerId?: unknown; instanceHash?: unknown }>(path);
    if (!claimed || claimed.runnerId !== wanted.runnerId || (claimed.instanceHash ?? null) !== wanted.instanceHash) {
      const owner = claimed ? `runner ${String(claimed.runnerId)}${claimed.instanceHash ? ` serving instance ${String(claimed.instanceHash)}` : ""}` : "an unreadable identity";
      throw new Error(`State directory ${stateDir} belongs to ${owner}; use a separate --state-dir for each runner and instance`);
    }
    return;
  }
  if (write) writeJsonAtomic(path, wanted);
}

/** A state directory owned by another live runner process on this host (which may accept an attached connection). */
export class StateDirInUseError extends Error {}

/** What the ownership lock of a state directory records about its owner. */
interface StateDirOwner {
  pid: number;
  host: string;
  token: string;
  since: number;
}

/** State directories (resolved) this process owns, with the token of each ownership. */
const ownedStateDirs = new Map<string, string>();

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the owner a lock names is gone, so the lock can be broken; undefined when this host cannot tell. */
function ownerGone(stateDir: string, owner: Partial<StateDirOwner> | null): boolean | undefined {
  if (!owner || typeof owner.pid !== "number" || typeof owner.token !== "string") return true;
  if (owner.host !== hostname()) return undefined;
  if (owner.pid === process.pid) return ownedStateDirs.get(resolve(stateDir)) !== owner.token;
  return !processAlive(owner.pid);
}

/** Reads a file whole, or null when it is not there. */
function readRaw(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The key naming one lock (or claim) file's content: its token, or a digest of an unreadable content. */
function lockKey(raw: string): string {
  let token: unknown;
  try { token = (JSON.parse(raw) as Partial<StateDirOwner>)?.token; } catch { /* an unreadable lock */ }
  return typeof token === "string" && /^[A-Za-z0-9-]{1,64}$/.test(token) ? token : `x${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

/** Whether a process that claimed a takeover is gone; undefined when this host cannot tell. */
function claimantGone(claimant: Partial<StateDirOwner> | null): boolean | undefined {
  if (!claimant || typeof claimant.pid !== "number") return true;
  if (claimant.host !== hostname()) return undefined;
  // A claim is taken and given up within one synchronous call: one of this process's own is a leftover.
  if (claimant.pid === process.pid) return true;
  return !processAlive(claimant.pid);
}

/** Points in a stale-lock takeover a test can interleave another contender at. */
export type StateDirTakeoverStep = "judged-stale" | "claimed";

/**
 * Replaces a lock judged stale with this process's own (`lockFile`, linked into place).
 *
 * Only the holder of the takeover claim for a lock's key (`<lock>.break.<key>`, created
 * exclusively) may remove that lock, and it removes it only after reading it again under the
 * claim: a lock whose key changed since it was judged stale was taken by a live owner and is never
 * touched. A claim left by a contender that died mid-takeover is superseded by a claim on that
 * contender's own key, which inherits its authority. Returns whether this process now owns the
 * lock; false means the lock changed hands and the caller looks at it again.
 */
function takeOverStaleLock(path: string, staleKey: string, lockFile: string, onStep?: (step: StateDirTakeoverStep) => void): boolean {
  // The keys this takeover may remove: the stale lock's, and those of dead contenders whose claim it inherits.
  const authority = [staleKey];
  for (let depth = 0; depth < 8; depth++) {
    const claim = `${path}.break.${authority[authority.length - 1]}`;
    try {
      linkSync(lockFile, claim);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const raw = readRaw(claim);
      if (raw === null) return false;
      const claimant = (() => { try { return JSON.parse(raw) as Partial<StateDirOwner>; } catch { return null; } })();
      const gone = claimantGone(claimant);
      if (gone === false) throw new Error(`runner process ${String(claimant?.pid)} is taking it over`);
      if (gone === undefined) throw new Error(`runner process ${String(claimant?.pid)} on host ${String(claimant?.host)} is taking it over; if that process is gone, remove ${claim}`);
      authority.push(lockKey(raw));
      continue;
    }
    try {
      onStep?.("claimed");
      const current = readRaw(path);
      if (current !== null) {
        // Taken since it was judged stale (by a live owner, which no claim covers): left alone.
        if (!authority.includes(lockKey(current))) return false;
        rmSync(path, { force: true });
      }
      try {
        linkSync(lockFile, path);
        return true;
      } catch (error) {
        // A starter that found the path empty owns it now.
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    } finally {
      rmSync(claim, { force: true });
    }
  }
  throw new Error("too many abandoned takeovers");
}

/**
 * Takes exclusive ownership of a state directory: a second live process (of any identity) is
 * refused, since two writers would share leases and spools. The lock names the owning process;
 * one left by a process that died is broken, so a restarted runner recovers on its own.
 * `onStep` lets a test interleave contenders.
 */
export function acquireStateDir(stateDir: string, onStep?: (step: StateDirTakeoverStep) => void): string {
  const path = join(stateDir, OWNER_FILE);
  const token = randomUUID();
  const record: StateDirOwner = { pid: process.pid, host: hostname(), token, since: Date.now() };
  // Written whole under a private name, then linked into place: no reader ever sees a partial lock.
  const temporary = `${path}.${token}.tmp`;
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(temporary, path);
        ownedStateDirs.set(resolve(stateDir), token);
        return token;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const raw = readRaw(path);
      if (raw === null) continue;
      const owner = (() => { try { return JSON.parse(raw) as Partial<StateDirOwner>; } catch { return null; } })();
      const gone = ownerGone(stateDir, owner);
      if (gone === false) {
        throw new StateDirInUseError(`State directory ${stateDir} is in use by runner process ${String(owner?.pid)}; only one runner process may use it at a time`);
      }
      if (gone === undefined) {
        throw new Error(`State directory ${stateDir} is in use by runner process ${String(owner?.pid)} on host ${String(owner?.host)};`
          + ` if that process is gone, remove ${path}`);
      }
      onStep?.("judged-stale");
      let taken: boolean;
      try {
        taken = takeOverStaleLock(path, lockKey(raw), temporary, onStep);
      } catch (error) {
        throw new Error(`State directory ${stateDir} is in use: ${errorMessage(error)}`);
      }
      if (taken) {
        ownedStateDirs.set(resolve(stateDir), token);
        return token;
      }
    }
    throw new Error(`State directory ${stateDir} is in use by another runner process`);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Gives up ownership of a state directory, unless it has passed to someone else. */
export function releaseStateDir(stateDir: string, token: string): void {
  const key = resolve(stateDir);
  if (ownedStateDirs.get(key) === token) ownedStateDirs.delete(key);
  const path = join(stateDir, OWNER_FILE);
  if (readJson<Partial<StateDirOwner>>(path)?.token === token) rmSync(path, { force: true });
}

/**
 * A variable whose name an env file cannot carry as one `NAME=value` line: an empty name, or one
 * holding `=`, a line separator or NUL. A name with a line break would split its entry into a bare
 * `NAME` line, which Docker resolves from the runner host's own environment. Returned quoted, so
 * a refusal never reproduces the raw name.
 */
function invalidVariableName(spec: RunnerRunSpec): string | undefined {
  const invalid = [...spec.env, ...(spec.repoSetup?.env ?? [])].find(variable => variable.name === "" || /[=\r\n\0]/.test(variable.name));
  return invalid ? JSON.stringify(invalid.name) : undefined;
}

/** A variable whose value an env file cannot carry (Docker env files hold one variable per line). */
function multilineVariable(spec: RunnerRunSpec): string | undefined {
  return [...spec.env, ...(spec.repoSetup?.env ?? [])].find(variable => /[\r\n\0]/.test(variable.value ?? ""))?.name;
}

function validateUploadPath(file: RunnerUploadFile): string {
  if (!file.path.startsWith("/")) throw new Error(`Uploaded file path must be absolute: ${file.path}`);
  const normalized = posix.normalize(file.path);
  if (normalized !== file.path || file.path.split("/").includes("..") || file.path.endsWith("/")) {
    throw new Error(`Uploaded file path is not a normalized file path: ${file.path}`);
  }
  return normalized;
}

/**
 * The tmpfs mount an upload would land beneath, if any. Uploads are copied into the stopped
 * container before it starts, so a tmpfs mounted at start over their directory would hide them.
 */
export function uploadShadowingMount(spec: RunnerRunSpec, path: string): string | undefined {
  for (const mount of spec.mounts) {
    if (mount.type !== "tmpfs") continue;
    const target = posix.normalize(mount.target).replace(/\/+$/, "") || "/";
    if (target === "/" || path === target || path.startsWith(`${target}/`)) return mount.target;
  }
  return undefined;
}

/** Why the runner cannot execute a spec as given, or undefined. */
export function unsupportedRunnerSpec(spec: RunnerRunSpec, restrictedNetwork = false, serviceEnforcesAllowlist = false): string | undefined {
  const mode = spec.workspace.mode;
  if (mode !== "clone" && mode !== "none") {
    return `runner runs use the clone workspace transport (or none), not ${mode ?? "an unset"} workspace mode`;
  }
  const bind = spec.mounts.find(mount => mount.type === "bind");
  if (bind) return `runner runs take no host bind mounts (${bind.target}); upload files instead`;
  if (spec.envFiles.length > 0) return "runner runs take no host env files; pass variables with values";
  const badName = invalidVariableName(spec);
  if (badName) return `variable name ${badName} is empty or holds "=", a line break or NUL; an env file holds one NAME=value line per variable`;
  const inherited = [...spec.env, ...(spec.repoSetup?.env ?? [])].find(variable => variable.value === undefined);
  if (inherited) return `variable ${inherited.name} has no value; a runner never passes its own environment through`;
  const multiline = multilineVariable(spec);
  if (multiline) {
    return `variable ${multiline} has a multi-line value; a runner passes variables only through an env file, which holds one line per variable (upload the value as a file instead)`;
  }
  const policy = spec.network.policy;
  if (policy !== undefined && policy?.mode !== "restricted" && policy?.mode !== "open") return "invalid network policy";
  // The runner's own proxy needs the clone transport for its bridge; a service enforcing the allowlist confines any run.
  const proxied = restrictedNetwork && !!spec.workspace.clone && mode === "clone";
  if (!serviceEnforcesAllowlist && (spec.network.restriction || (policy?.mode === "restricted" && !proxied))) {
    return "the runner cannot confine a run's network to an allowlist; restricted-network runs are refused";
  }
  if (spec.network.mode === "named" || !["bridge", "none"].includes(spec.network.name)) {
    return `the runner reaches the instance through its loopback forward, not a named network (${spec.network.name})`;
  }
  return undefined;
}

const RESERVED_LABEL_KEYS: ReadonlySet<string> = new Set(Object.values(RUNNER_CONTAINER_LABELS));

/**
 * A spec's own labels without any key the runner reserves for ownership
 * (runner, instance, run, admission). Only the runner sets those: a caller's
 * value would survive wherever the runner sets none (a runner without an
 * instance, a run without an admission token) and leave a container the
 * runner then fails to recognise as its own after a restart.
 */
function callerLabels(labels: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(labels ?? {}).filter(([key]) => !RESERVED_LABEL_KEYS.has(key)));
}

/**
 * `docker create` arguments for a spec: rendered by the shared Docker
 * renderer with the runner's container name and labels, without the
 * renderer's `--rm` (the runner removes runs itself), and with every variable
 * moved into an env file so no credential appears in a process list on the
 * runner host. There is no argv fallback for variables.
 */
export function runnerCreateArgs(spec: RunnerRunSpec, container: string, labels: Record<string, string>, envFile: string, socketMount?: string, interactive = false): string[] {
  if (spec.network.policy?.mode === "restricted") {
    const clone = spec.workspace.clone;
    if (!socketMount || !clone) throw new Error("Missing restricted network proxy");
    spec = {
      ...spec, network: { mode: "none", name: "none" },
      workspace: { ...spec.workspace, clone: { ...clone, script: `${EGRESS_BRIDGE_PRELUDE}\n${clone.script}` } },
    };
  }
  const renderable = {
    ...spec,
    name: container,
    labels: { ...callerLabels(spec.labels), ...labels },
    env: [],
    envFiles: [],
    ...(spec.repoSetup ? { repoSetup: { ...spec.repoSetup, env: [] } } : {}),
  };
  const rendered = renderDockerRunArgs(renderable);
  if (rendered[0] !== "run") throw new Error("Unexpected Docker rendering");
  // Docker options end at the image; the container's command follows it and is never touched. A
  // sentinel image (which no argument can equal) finds that boundary, whatever the command holds.
  const sentinel = "\0propr-runner-image\0";
  const imageAt = renderDockerRunArgs({ ...renderable, profile: { ...spec.profile, image: sentinel } }).indexOf(sentinel);
  if (imageAt < 1 || rendered[imageAt] !== spec.profile.image) throw new Error("Unexpected Docker rendering: image not found");
  const options = rendered.slice(1, imageAt);
  // The renderer places `--rm` right after `--pull`, the resource options and the repo-setup variables (none here).
  const rmAt = (spec.pull ? 1 : 0) + (spec.resources ? renderDockerResourceArgs(spec.resources).length : 0);
  if (spec.workspace.mode !== "clone") {
    if (options[rmAt] !== "--rm") throw new Error("Unexpected Docker rendering: --rm not where the renderer puts it");
    options.splice(rmAt, 1);
  }
  // The agent image exists for linux/amd64 only: an arm64 engine runs it under emulation, never another manifest.
  return ["--platform", RUNNER_AGENT_IMAGE_PLATFORM, ...(interactive ? ["--log-driver=none"] : []), ...options, ...(socketMount ? ["-v", socketMount] : []), "--env-file", envFile, ...rendered.slice(imageAt)];
}

/** Env-file content for a spec's variables in their effective order; refuses a name or value an env file cannot carry. */
export function runnerEnvFileContent(spec: RunnerRunSpec): string {
  const badName = invalidVariableName(spec);
  if (badName) throw new Error(`Variable name ${badName} cannot be carried by an env file`);
  const multiline = multilineVariable(spec);
  if (multiline) throw new Error(`Variable ${multiline} has a multi-line value an env file cannot carry`);
  const variables = [...(spec.repoSetup?.env ?? []), ...[...spec.env].sort((a, b) => a.order - b.order)];
  return variables.map(variable => `${variable.name}=${variable.value ?? ""}\n`).join("");
}

export class RunnerRefusedError extends Error {}

/** A start whose run was removed or reaped while it was starting. */
export class RunCancelledError extends Error {}

export class ProprRunner {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly backend: RunnerExecutionBackend;
  private readonly now: () => number;
  private readonly runsDir: string;
  private channel?: RunnerSideChannel;
  private welcomed = false;
  private login?: LoginChannel;
  /** The channel whose backed-up buffer has every forward paused until it drains. */
  private forwardsPausedFor?: RunnerSideChannel;
  private pendingReaped: RunnerReapedRun[] = [];
  private leaseTimer?: NodeJS.Timeout;
  private pruneTimer?: NodeJS.Timeout;
  /** Derived runtime package images this runner builds and prunes. */
  readonly runtimeImages: RunnerRuntimeImages;
  /** Agent image probes in flight, by image. */
  private readonly probing = new Map<string, Promise<RunnerRequestMap["probe-image"]["result"]>>();
  private stopped = false;
  /**
   * Containers this runner created and dropped, whose removal has not succeeded yet: the lease
   * check retries them, they are persisted so a restarted runner removes them, and their run id
   * stays reserved until they are gone.
   */
  private readonly orphans = new Set<string>();
  /**
   * Run ids whose start is still settling (including the cleanup of a cancelled start). The id
   * stays reserved until then, even once its run was removed, so a late cleanup can never reach a
   * replacement run's container, which carries the same name.
   */
  private readonly settling = new Set<string>();
  /**
   * Name-based Docker operations that can destroy a container (stop, removal) still outstanding,
   * chained per container name: one runs only after the previous settled, and the name stays
   * reserved (no run may start under it) until every one of them settled.
   */
  private readonly nameOperations = new Map<string, Promise<void>>();
  /** Reads of a tracked run's container (collection, inspection) outstanding, by container name; the name stays reserved meanwhile. */
  private readonly readers = new Map<string, number>();
  /**
   * Containers found at startup that the runner could not take over and must reap: those whose
   * lease lapsed while it was down (whose removal failed, so far) and those it could not adopt
   * (reaped once their lease lapses). The lease check retries them; their run ids stay reserved,
   * and a reap is reported only once its removal succeeded.
   */
  private readonly pendingReapEntries = new Map<string, { runId: string; dir: string; leaseExpiresAt: number; whileDown: boolean }>();
  /** Reaps committed to (by container) whose report is not durable yet; persisted in {@link REAPING_FILE}. */
  private readonly reapObligations = new Map<string, ReapObligation>();
  /**
   * Outstanding creates (by name and run id). A failed or vanished client can leave a Docker
   * operation in flight; for that case, an empty inspection cannot unset the obligation.
   * Each is reconciled by its labels, and its run id stays reserved while cleanup is owed.
   */
  private readonly unconfirmed = new Map<string, string>();
  /** An engine create may still complete, including when its client failed or disappeared. */
  private readonly unansweredCreates = new Set<string>();
  /** This process's ownership of the state directory. */
  private ownership?: string;

  constructor(private readonly options: ProprRunnerOptions) {
    if (!RUN_ID_PATTERN.test(options.runnerId)) throw new Error(`Invalid runner id: ${options.runnerId}`);
    this.backend = options.backend;
    this.now = options.now ?? Date.now;
    this.runsDir = join(options.stateDir, "runs");
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    this.runtimeImages = new RunnerRuntimeImages({
      backend: options.backend, stateDir: options.stateDir, now: this.now, log: line => this.log(line),
      ...(options.runtimeImageRetentionMs !== undefined ? { retentionMs: options.runtimeImageRetentionMs } : {}),
    });
    const identity = { runnerId: options.runnerId, ...(options.instanceHash ? { instanceHash: options.instanceHash } : {}) };
    // Another identity's directory is refused as such; then the directory is owned before anything in it is read or written.
    claimStateDir(options.stateDir, identity, false);
    this.ownership = acquireStateDir(options.stateDir);
    try {
      claimStateDir(options.stateDir, identity, true);
      mkdirSync(this.runsDir, { recursive: true, mode: 0o700 });
      this.pendingReaped = readJson<RunnerReapedRun[]>(join(options.stateDir, REAPED_FILE)) ?? [];
      for (const container of readJson<string[]>(join(options.stateDir, ORPHANS_FILE)) ?? []) this.orphans.add(container);
      for (const entry of readJson<Array<{ container: string; runId: string; awaitingReply?: true }>>(join(options.stateDir, UNCONFIRMED_FILE)) ?? []) {
        if (entry && typeof entry.container === "string" && typeof entry.runId === "string" && RUN_ID_PATTERN.test(entry.runId)) {
          if (entry.container !== this.containerName(entry.runId)) continue;
          this.unconfirmed.set(entry.container, entry.runId);
          if (entry.awaitingReply === true) this.unansweredCreates.add(entry.container);
        }
      }
      for (const obligation of readJson<ReapObligation[]>(join(options.stateDir, REAPING_FILE)) ?? []) {
        if (obligation && typeof obligation.container === "string" && typeof obligation.runId === "string" && RUN_ID_PATTERN.test(obligation.runId)) {
          this.reapObligations.set(obligation.container, obligation);
        }
      }
    } catch (error) {
      this.releaseOwnership();
      throw error;
    }
  }

  private releaseOwnership(): void {
    if (this.ownership) releaseStateDir(this.options.stateDir, this.ownership);
    this.ownership = undefined;
  }

  private consumed = false;
  get ephemeralComplete(): boolean { return this.consumed && !this.hasOutstandingWork; }

  get runnerId(): string { return this.options.runnerId; }
  get runningCount(): number { return [...this.runs.values()].filter(run => run.state === "running").length; }
  get activeRunIds(): string[] { return [...this.runs.keys()]; }
  /** Containers dropped by the runner whose removal it still owes (retried by the lease check). */
  get pendingCleanups(): string[] { return [...this.orphans]; }
  /** Containers found at startup whose reap is still owed (retried by the lease check). */
  get pendingReaps(): string[] { return [...this.pendingReapEntries.keys()]; }
  /** Containers a failed `create` may have left behind, not reconciled yet (retried by the lease check). */
  get pendingReconciliations(): string[] { return [...this.unconfirmed.keys()]; }
  /** Whether the runner still has runs, starts settling, removals, reaps or reconciliations owed, or container operations outstanding: its process must not exit yet. */
  get hasOutstandingWork(): boolean {
    return this.runs.size > 0 || this.settling.size > 0 || this.orphans.size > 0 || this.pendingReapEntries.size > 0 || this.nameOperations.size > 0
      || this.unconfirmed.size > 0;
  }
  /** Whether a channel is attached (handshaking or connected) and not closed. */
  get connectionOpen(): boolean { return Boolean(this.channel && !this.channel.closed); }
  /** Reports of runs removed on their own that the instance has not been told about yet. */
  get pendingReapedRuns(): readonly RunnerReapedRun[] { return this.pendingReaped; }

  /** Restricted runs are confined by this runner's allowlist proxy, or by the service hosting a disposable runner. */
  private get enforcesRestrictedNetwork(): boolean {
    return this.options.restrictedNetwork === true || this.backend.serviceEnforcesAllowlist === true;
  }

  private get labels(): Record<string, string> {
    return {
      [RUNNER_CONTAINER_LABELS.runner]: this.options.runnerId,
      ...(this.options.instanceHash ? { [RUNNER_CONTAINER_LABELS.instance]: this.options.instanceHash } : {}),
    };
  }

  private log(line: string): void { this.options.log?.(line); }

  /** This runner's (namespaced) container name for a run. */
  containerName(runId: string): string {
    return runnerContainerName({ runnerId: this.options.runnerId, ...(this.options.instanceHash ? { instanceHash: this.options.instanceHash } : {}) }, runId);
  }

  /** Whether a container is this runner's container for `runId`: its labels name this runner, this instance and the run. */
  private owns(container: BackendContainer | null, runId: string): container is BackendContainer {
    if (!container) return false;
    const labels = container.labels;
    if (labels[RUNNER_CONTAINER_LABELS.runner] !== this.options.runnerId) return false;
    if ((labels[RUNNER_CONTAINER_LABELS.instance] ?? undefined) !== (this.options.instanceHash || undefined)) return false;
    return labels[RUNNER_CONTAINER_LABELS.run] === runId;
  }

  /** Whether `run` is still the run registered under its id, and not being torn down or doomed. */
  private live(run: ActiveRun): boolean {
    return this.runs.get(run.runId) === run && !run.ending && !run.doomed;
  }

  private active(run: ActiveRun): boolean {
    return this.runs.get(run.runId) === run;
  }

  /**
   * Finds this runner's containers by label: reaps those whose lease lapsed
   * (or whose lease is unknown) and adopts the rest. Run state left without
   * a container is removed. Starts the lease clock.
   */
  async start(): Promise<void> {
    // Without the engine's list there is nothing to supervise yet: the failure is the caller's.
    const containers = await this.backend.list(this.labels);
    const seen = new Set<string>();
    for (const container of containers) {
      const runId = container.labels[RUNNER_CONTAINER_LABELS.run];
      // Another runner's container (say, one serving another instance under the same runner id) is never touched.
      if (!runId || !RUN_ID_PATTERN.test(runId) || !this.owns(container, runId)) continue;
      const committed = this.reapObligations.get(container.name);
      // A reap committed to outranks an owed plain removal of the same container (a start whose lease
      // lapsed mid-startup leaves both): the removal goes on as the reap, so its report is not lost.
      if ((this.orphans.has(container.name) || this.unconfirmed.get(container.name) === runId) && !(committed && committed.runId === runId)) {
        // A container an earlier process dropped and still owed a removal (or left behind by a create
        // that failed, confirmed as this runner's by the labels checked above): removed, never reported as a reap.
        await this.removeOrRetry(container.name);
        this.clearUnconfirmed(container.name);
        continue;
      }
      seen.add(runId);
      const dir = join(this.runsDir, runId);
      const persisted = readJson<PersistedRun>(join(dir, RUN_FILE));
      if (committed && committed.runId === runId) {
        // An earlier process committed to reaping the run (whatever its lease says since): the reap goes on.
        this.log(`Reaping run ${runId}: an earlier runner process was reaping it`);
        this.pendingReapEntries.set(container.name, { runId, dir, leaseExpiresAt: committed.leaseExpiredAt, whileDown: committed.whileDown });
        await this.reapPending(container.name);
        this.clearUnconfirmed(container.name);
        continue;
      }
      if (!persisted || persisted.leaseExpiresAt <= this.now()) {
        this.log(`Reaping run ${runId}: its lease lapsed while the runner was down`);
        // A failed reap stays owed: the lease check retries it, and recovery goes on with the other containers.
        this.pendingReapEntries.set(container.name, { runId, dir, leaseExpiresAt: persisted?.leaseExpiresAt ?? 0, whileDown: true });
        await this.reapPending(container.name);
        continue;
      }
      if (persisted.interactiveStdin) {
        // After a runner restart there is no stdin attachment or transcript to resume. Never reopen a disk spool.
        await this.removeOrRetry(container.name);
        this.removeRunDir(dir);
        continue;
      }
      try {
        await this.adopt(persisted, dir, container.running, container.exitCode);
      } catch (error) {
        // A run the runner cannot take over still has its lease enforced: it is reaped once the lease lapses.
        this.log(`Adopting run ${runId} failed: ${errorMessage(error)}; it is reaped when its lease lapses`);
        const partial = this.runs.get(runId);
        if (partial) {
          partial.attachment?.detach();
          partial.spool.close();
          void this.closeEgress(partial, true);
          this.runs.delete(runId);
        }
        this.pendingReapEntries.set(container.name, { runId, dir, leaseExpiresAt: persisted.leaseExpiresAt, whileDown: false });
      }
    }
    // A reap committed to whose container is gone was carried out before a crash: its report is
    // made durable before the obligation and the run's state go.
    const present = new Set(containers.map(container => container.name));
    for (const [container, obligation] of [...this.reapObligations]) {
      if (present.has(container) || this.pendingReapEntries.has(container) || this.unansweredCreates.has(container)) continue;
      this.completeReap(obligation);
    }
    for (const entry of existsSync(this.runsDir) ? readdirSync(this.runsDir) : []) {
      if (!seen.has(entry)) this.removeRunDir(join(this.runsDir, entry));
    }
    // An owed removal whose container is gone is settled.
    for (const orphan of [...this.orphans]) if (!present.has(orphan)) this.orphans.delete(orphan);
    this.saveOrphans();
    // A listing settles completed creates, but an absent name does not settle a request
    // that outlived its issuing process and whose reply was never observed.
    for (const container of [...this.unconfirmed.keys()]) {
      if (!this.unansweredCreates.has(container)) this.clearUnconfirmed(container);
    }
    const interval = this.options.leaseCheckMs ?? DEFAULT_LEASE_CHECK_MS;
    this.leaseTimer = setInterval(() => {
      this.checkLeases().catch((error: unknown) => this.log(`Lease check failed: ${errorMessage(error)}`));
    }, interval);
    this.leaseTimer.unref?.();
    const pruneEvery = this.options.runtimeImagePruneMs ?? 60 * 60_000;
    if (pruneEvery > 0) {
      this.pruneTimer = setInterval(() => { void this.pruneRuntimeImages(); }, pruneEvery);
      this.pruneTimer.unref?.();
    }
  }

  /** Removes derived runtime package images no run used within the retention period (never one a tracked run uses). */
  async pruneRuntimeImages(): Promise<string[]> {
    const inUse = new Set<string>();
    for (const run of this.runs.values()) if (run.image) inUse.add(run.image);
    return this.runtimeImages.prune(inUse).catch((error: unknown) => {
      this.log(`Runtime image prune failed: ${errorMessage(error)}`);
      return [];
    });
  }

  /**
   * Speaks the protocol over a newly connected channel: sends `hello` and
   * resolves once the instance welcomed it. Rejects with
   * {@link RunnerRefusedError} when the instance refuses the runner.
   */
  connect(channel: RunnerSideChannel): Promise<void> {
    return this.connectScoped(channel);
  }

  /** One independent connection for private login runs, without replacing an active login owner or worker. */
  connectLogin(channel: RunnerSideChannel): Promise<void> {
    if (channel.closed) return Promise.reject(new Error("Login channel closed before the runner connected"));
    if (this.backend.createProcess || (this.login && !this.login.channel.closed)) {
      channel.close("The runner already has a login connection or is a single-run ephemeral runner");
      return Promise.reject(new Error("Runner is busy with another login connection; try again once it completes"));
    }
    const login = { channel, welcomed: false, runs: new Set<string>() };
    this.login = login;
    return this.connectScoped(channel, login);
  }

  private connectScoped(channel: RunnerSideChannel, login?: LoginChannel): Promise<void> {
    // A closed channel never delivers a close notification again: the handshake would never settle.
    if (channel.closed) return Promise.reject(new Error("Channel closed before the runner connected"));
    const scoped = (runId: string) => isIsolatedRunnerLogin(runId) === !!login;
    const owner = () => login ? this.login === login : this.channel === channel;
    if (!login) {
      if (this.channel && !this.channel.closed) this.channel.close("replaced by a new connection");
      this.channel = channel;
      this.welcomed = false;
    }
    const reported = this.pendingReaped.filter(report => scoped(report.runId));
    return new Promise((resolve, reject) => {
      let settled = false;
      channel.onMessage((message) => {
        if (!owner() || channel.closed) return;
        if (message.type === "welcome") {
          if (settled) return;
          const resume = message.resume ?? {};
          if (login) {
            login.welcomed = true;
            for (const id of this.runs.keys()) if (scoped(id) && Object.hasOwn(resume, id)) login.runs.add(id);
          } else this.welcomed = true;
          this.clearReported(reported);
          this.resume(resume, login);
          settled = true;
          resolve();
          return;
        }
        if (message.type === "refused") {
          if (!settled) { settled = true; reject(new RunnerRefusedError(message.message)); }
          channel.close("refused");
          return;
        }
        if (settled) this.handle(message, channel, login);
      });
      channel.onClose((reason) => {
        if (owner()) this.disconnected(login);
        if (!settled) { settled = true; reject(new Error(`Channel closed before the instance welcomed the runner: ${reason}`)); }
      });
      channel.send({
        type: "hello",
        ...(this.backend.createProcess ? { ephemeral: true } : {}),
        restrictedNetwork: this.enforcesRestrictedNetwork,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerId: this.options.runnerId,
        ...(this.options.instanceHash ? { instanceHash: this.options.instanceHash } : {}),
        runs: [...this.runs.values()].filter(run => scoped(run.runId)).map(run => this.runState(run)),
        reaped: reported,
      });
    });
  }

  /**
   * Serves a probe channel: answers `probe-image` requests (shared with a probe of the same image
   * in flight) and refuses any other operation. It sends no `hello` and never replaces the
   * protocol connection, so the instance can probe the runner while a worker drives its runs.
   */
  serveProbe(channel: RunnerSideChannel): void {
    channel.onMessage((message) => {
      if (message.type !== "request") return;
      const { id, request } = message;
      const answer = request.op === "probe-image"
        ? this.probeImage(request.image)
        : Promise.reject(new Error(`A probe channel answers probe-image only, not ${(request as { op?: unknown }).op}`));
      answer.then(
        (result) => { if (!channel.closed) channel.send({ type: "response", id, ok: true, result }); },
        (error: unknown) => { if (!channel.closed) channel.send({ type: "response", id, ok: false, error: errorMessage(error) }); },
      );
    });
  }

  /** The run probe of `image`; concurrent probes of one image (a run's and the connection test's) share one. */
  private probeImage(image: string): Promise<RunnerRequestMap["probe-image"]["result"]> {
    const pending = this.probing.get(image);
    if (pending) return pending;
    const probe = probeAgentImage(this.backend, image, { onProgress: line => this.log(`pull ${image}: ${line}`) })
      .finally(() => this.probing.delete(image));
    this.probing.set(image, probe);
    return probe;
  }

  /** Stops the lease clock and detaches from every run, leaving containers and spools for a successor. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    const closing: Promise<void>[] = [];
    this.channel?.close("runner shutting down");
    this.login?.channel.close("runner shutting down");
    for (const run of this.runs.values()) {
      run.ending = true;
      this.stopSampler(run);
      for (const forward of run.forwards.values()) forward.close();
      run.attachment?.detach();
      run.spool.close();
      if (this.backend.createProcess) await this.backend.remove(run.container);
      else if (run.egress && run.state !== "exited") {
        // The container outlives this process: its bind source stays for the successor, with the counts so far.
        this.persist(run);
        closing.push(this.closeEgress(run, true));
      }
    }
    this.runs.clear();
    await Promise.all(closing);
    this.releaseOwnership();
  }

  private connected(): boolean {
    return Boolean(this.channel && !this.channel.closed && this.welcomed);
  }

  private runChannel(runId: string): RunnerSideChannel | undefined {
    if (!isIsolatedRunnerLogin(runId)) return this.connected() ? this.channel : undefined;
    const login = this.login;
    return login?.welcomed && !login.channel.closed && login.runs.has(runId) ? login.channel : undefined;
  }

  private send(message: RunnerToInstanceMessage): void {
    if (this.connected()) this.channel!.send(message);
  }

  private disconnected(login?: LoginChannel): void {
    if (login) this.login = undefined;
    else {
      this.welcomed = false;
      this.forwardsPausedFor = undefined;
    }
    const graceUntil = this.now() + (this.options.graceMs ?? DEFAULT_RUNNER_GRACE_MS);
    for (const run of this.runs.values()) {
      if (isIsolatedRunnerLogin(run.runId) !== !!login || (login && !login.runs.has(run.runId))) continue;
      for (const forward of run.forwards.values()) forward.close();
      run.forwards.clear();
      if (run.leaseExpiresAt < graceUntil) {
        run.leaseExpiresAt = graceUntil;
        this.persist(run);
      }
    }
  }

  private resume(offsets: Record<string, number>, login?: LoginChannel): void {
    for (const run of this.runs.values()) {
      if (isIsolatedRunnerLogin(run.runId) !== !!login || (login && !login.runs.has(run.runId))) continue;
      const held = offsets[run.runId];
      if (typeof held === "number" && held > run.spool.ackedOffset) run.spool.ack(held);
      run.sentOffset = run.spool.ackedOffset;
      this.pump(run);
    }
  }

  private handle(message: InstanceToRunnerMessage, channel: RunnerSideChannel, login?: LoginChannel): void {
    const scoped = (runId: string) => isIsolatedRunnerLogin(runId) === !!login;
    if (message.type === "ack") {
      if (!scoped(message.runId) || (login && !login.runs.has(message.runId))) return;
      const run = this.runs.get(message.runId);
      if (!run) return;
      run.spool.ack(Math.min(message.offset, run.sentOffset));
      this.pump(run);
      return;
    }
    if (message.type === "forward") {
      if (!login) this.forwardFromInstance(message);
      return;
    }
    if (message.type === "reaped-ack") {
      if (scoped(message.runId)) this.acknowledgeReaped(message.runId, message.reapedAt);
      return;
    }
    if (message.type === "request") {
      const { id, request } = message;
      // A response belongs to the connection that asked, even if finishing after a reconnect.
      new Promise<unknown>((resolve) => {
        if ("runId" in request && !scoped(request.runId)) throw new Error("Run belongs to a different runner channel");
        if (login) {
          switch (request.op) {
          case "capabilities": break;
          case "start":
            if (!isLoginStart(request) || (this.runs.has(request.runId) && !login.runs.has(request.runId))) throw new Error("Login channel requires a private interactive login spec");
            login.runs.add(request.runId);
            break;
          case "remove":
            // A cleanup retry can confirm absence of its run after reconnecting.
            if (!this.runs.has(request.runId)) break;
            if (!login.runs.has(request.runId)) throw new Error("Login connection does not hold this run");
            break;
          case "renew-lease": case "write-stdin": case "stop": case "collect":
            if (!login.runs.has(request.runId) || (request.op === "collect" && !isLoginCollect(request))) throw new Error("Login connection does not hold this run or file");
            break;
          default: throw new Error("Operation not available on the login channel");
          }
        }
        resolve(this.dispatch(request));
      }).then(
        (result) => { if (!channel.closed) channel.send({ type: "response", id, ok: true, result }); },
        (error: unknown) => { if (!channel.closed) channel.send({ type: "response", id, ok: false, error: errorMessage(error) }); },
      ).finally(() => {
        // Failed starts and completed removals cannot accumulate channel ownership entries.
        if (login && (request.op === "start" || request.op === "remove") && !this.runs.has(request.runId)) login.runs.delete(request.runId);
      }).catch(() => undefined);
    }
  }

  private dispatch(request: RunnerRequest): Promise<unknown> {
    switch (request.op) {
      case "capabilities": return this.capabilities(request.image);
      case "prepare-image": return this.prepareImage(request.image);
      case "probe-image": return this.probeImage(request.image);
      case "build-runtime-image": return this.runtimeImages.build(request, line => this.log(`build ${request.packagesDigest}: ${line}`));
      case "start":
        if (this.backend.createProcess) {
          if (this.consumed) return Promise.reject(new Error("Ephemeral runner already consumed its one run"));
          this.consumed = true;
        }
        return this.startRun(request);
      case "renew-lease": return Promise.resolve(this.renewLease(request.runId, request.leaseMs));
      case "write-stdin": return this.writeStdin(request);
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
      restrictedNetwork: this.enforcesRestrictedNetwork,
      ...(this.backend.createProcess ? { limit: 1 as const } : {}),
      interactiveStdin: true,
      transientInteractiveOutput: true,
    };
    if (image) {
      // The agent image is pulled, run and built for linux/amd64 only: before it is present that platform decides.
      const architecture = await this.backend.imageArchitecture(image);
      capabilities.agentImage = { image, architecture, execution: runnerImageExecution(info.engineArchitecture, architecture) };
    }
    return capabilities;
  }

  private async prepareImage(image: string): Promise<RunnerRequestMap["prepare-image"]["result"]> {
    if (!isDigestImageReference(image)) throw new Error(`Images are prepared by digest (name@sha256:...), not ${image}`);
    const architecture = await ensureAgentImage(this.backend, image, line => this.log(`pull ${image}: ${line}`));
    return { image, architecture, user: await this.backend.imageUser(image) };
  }

  private requireRun(runId: string): ActiveRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    return run;
  }

  private newRun(persisted: PersistedRun, dir: string, spool: RunEventBuffer, containerOwned: boolean): ActiveRun {
    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => { markExited = resolve; });
    const run: ActiveRun = {
      ...persisted, dir, spool, sentOffset: spool.ackedOffset, cpu: null, forwards: new Map(), ending: false, discarded: false, containerOwned, exited, markExited,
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
    const name = this.containerName(runId);
    if (this.settling.has(runId) || this.orphans.has(name) || this.pendingReapEntries.has(name) || this.nameOperations.has(name)
      || this.reapObligations.has(name) || this.readers.has(name) || this.unconfirmed.has(name)) {
      throw new Error(`Run ${runId} is still being cleaned up on this runner; retry the start later`);
    }
    const unsupported = unsupportedRunnerSpec(spec, this.options.restrictedNetwork === true, this.backend.serviceEnforcesAllowlist === true);
    if (unsupported) throw new Error(`Run ${runId} refused: ${unsupported}`);
    const files = request.files.map(file => ({ file, path: validateUploadPath(file) }));
    for (const { path } of files) {
      const mount = uploadShadowingMount(spec, path);
      if (mount !== undefined) {
        throw new Error(`Run ${runId} refused: uploaded file ${path} is beneath the tmpfs mount at ${mount}, which would hide it once the run starts; upload it outside every tmpfs mount`);
      }
    }
    if (request.stdinBase64 !== undefined && !spec.stdin) throw new Error(`Run ${runId} sends stdin but its spec does not keep stdin open`);
    if (request.interactiveStdin && !spec.stdin) throw new Error(`Run ${runId} asks for an interactive stdin but its spec does not keep stdin open`);
    if (request.interactiveStdin && request.stdinBase64 !== undefined) throw new Error(`Run ${runId} sends stdin and asks for an interactive stdin; choose one`);

    const dir = join(this.runsDir, runId);
    this.removeRunDir(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const container = this.containerName(runId);
    this.settling.add(runId);
    try {
      return await this.startRegistered(request, files, dir, container);
    } finally {
      this.settling.delete(runId);
    }
  }

  private async startRegistered(
    request: RunnerRequestMap["start"]["request"], files: Array<{ file: RunnerUploadFile; path: string }>, dir: string, container: string,
  ): Promise<RunnerRequestMap["start"]["result"]> {
    const { runId, spec } = request;
    const leaseMs = request.leaseMs ?? DEFAULT_RUNNER_LEASE_MS;
    const run = this.newRun({
      runId, container, leaseExpiresAt: this.now() + leaseMs, state: "created", exitCode: null,
      streamOffsets: { stdout: 0, stderr: 0 }, image: spec.profile.image,
      ...(request.interactiveStdin ? { interactiveStdin: true } : {}),
      ...(spec.workspace.mode === "clone" && spec.workspace.clone ? { resultDir: spec.workspace.clone.resultDir } : {}),
    }, dir, request.interactiveStdin ? new TransientRunSpool() : RunSpool.create(join(dir, "spool"), this.spoolOptions()), false);
    this.runs.set(runId, run);
    this.persist(run);

    const labels = {
      ...this.labels,
      [RUNNER_CONTAINER_LABELS.run]: runId,
      ...(request.admissionToken ? { [RUNNER_CONTAINER_LABELS.admission]: admissionTokenDigest(request.admissionToken) } : {}),
    };
    // `run.containerOwned` is set once this start's own `create` succeeded: only then is the
    // container this start's (or anyone's acting for the run) to stop, remove or read.
    // A `create` that failed may still have created it: that is reconciled by label before the start settles.
    let createFailed = false;
    // A `remove` request or a lapsed lease may tear the run down while startup awaits the backend;
    // after every await, startup stops unless the run is still the live one it registered.
    const proceed = () => {
      if (!this.live(run)) throw new RunCancelledError(`Run ${runId} was removed while it was starting`);
    };
    // Pruning leaves the run's image alone until its container exists (the engine then refuses to remove it).
    let releaseImage = () => {};
    try {
      const image = await this.runtimeImages.beginStart(spec.profile.image);
      releaseImage = image.release;
      if (!image.present) {
        proceed();
        // A derived runtime package image exists only on this runner: it is never pulled from a registry.
        if (isRunnerRuntimeImage(spec.profile.image)) {
          throw new Error(`Runtime package image ${spec.profile.image} is not present on the runner; the next run's preparation builds it again`);
        }
        // `pull: 'never'` runs only an image already present: a missing one fails the start, unpulled.
        if (spec.pull === "never") throw new Error(`Image ${spec.profile.image} is not present on the runner and the run's pull policy is never`);
        this.emit(run, { kind: "startup", step: "pull", status: "started", detail: spec.profile.image });
        try {
          await this.backend.pullImage(spec.profile.image, line => this.emit(run, { kind: "startup", step: "pull", status: "progress", detail: line }));
        } catch (error) {
          throw new Error(agentImagePullRefusal(spec.profile.image, errorMessage(error)));
        }
        this.emit(run, { kind: "startup", step: "pull", status: "completed" });
      }
      proceed();
      this.runtimeImages.touch(spec.profile.image);
      this.emit(run, { kind: "startup", step: "create", status: "started" });
      // A disposable process has its allowlist enforced by the service hosting it, not by a proxy socket.
      if (spec.network.policy?.mode === "restricted" && !this.backend.createProcess) {
        run.egress = await openRunEgress(spec.network.policy);
        run.egressProxy = { root: run.egress.root, policy: spec.network.policy };
        this.persist(run);
        proceed();
      }
      const envFile = join(dir, "env");
      try {
        if (!this.backend.createProcess) writeFileSync(envFile, runnerEnvFileContent(spec), { mode: 0o600 });
        const args = this.backend.createProcess ? undefined : runnerCreateArgs(spec, container, labels, envFile, run.egress?.mount, run.interactiveStdin);
        this.reserveCreate(container, runId);
        try {
          if (args) await this.backend.create(args);
          else await this.backend.createProcess!(container, labels, spec);
        } catch (error) {
          createFailed = true;
          // Completion of the local Docker client alone does not settle a request on the engine.
          if (error instanceof RunnerCreateNotSubmittedError) {
            this.unansweredCreates.delete(container);
            this.saveUnconfirmed();
          }
          throw error;
        }
        run.containerOwned = true;
        // From here until it is removed the container is owed a removal, even across a crash.
        this.addOrphan(container);
        this.clearUnconfirmed(container);
      } finally {
        rmSync(envFile, { force: true });
        releaseImage();
      }
      proceed();
      this.emit(run, { kind: "lifecycle", state: "created" });
      if (files.length > 0) {
        this.emit(run, { kind: "startup", step: "upload", status: "started", detail: `${files.length} file(s)` });
        const mtime = Math.floor(this.now() / 1000);
        await this.backend.copyIn(container, createTarArchive(files.map(({ file, path }) => ({
          path, data: Buffer.from(file.contentBase64, "base64"), mode: file.executable ? 0o555 : 0o444, uid: 0, gid: 0, mtime,
        }))));
        proceed();
        this.emit(run, { kind: "startup", step: "upload", status: "completed" });
      }
      this.emit(run, { kind: "startup", step: "start", status: "started" });
      const stdin = request.interactiveStdin ? INTERACTIVE_STDIN : request.stdinBase64 === undefined ? undefined : Buffer.from(request.stdinBase64, "base64");
      run.attachment = await this.backend.start(container, this.outputHandlers(run), stdin);
      proceed();
      run.state = "running";
      this.persist(run);
      this.emit(run, { kind: "lifecycle", state: "started" });
      this.watch(run);
      // The run is tracked now: its own state carries the container.
      this.orphans.delete(container);
      this.saveOrphans();
    } catch (error) {
      releaseImage();
      run.attachment?.detach();
      await this.closeEgress(run);
      const cancelled = !this.live(run);
      if (!cancelled) {
        this.emit(run, { kind: "startup", step: "start", status: "failed", detail: errorMessage(error) });
        run.ending = true;
        this.discard(run);
      } else {
        // Whoever cancelled it is still tearing it down; should that fail, the run is retired then
        // (see resumeAfterFailedTeardown), since it will never start.
        run.startAbandoned = true;
      }
      // Only a container this start created is removed. Whoever cancelled the start before then
      // touched nothing under the name. A failed create is ambiguous (the engine may have created
      // the container although its client failed, or the name may be someone else's): the labels
      // of whatever holds the name decide, and an undecided name stays owed a reconciliation.
      // The run id stays reserved until this settles, so the name cannot belong to a replacement yet.
      if (run.containerOwned) await this.removeOrRetry(container);
      else if (createFailed) await this.reconcileCreate(container, runId);
      throw cancelled ? new RunCancelledError(`Run ${runId} was removed while it was starting`) : error;
    }
    return { runId, container, leaseExpiresAt: run.leaseExpiresAt };
  }

  private outputHandlers(run: ActiveRun) {
    const output = (stream: RunnerStream) => (chunk: Buffer) => {
      if (!this.active(run) || chunk.length === 0) return;
      const streamOffset = run.streamOffsets[stream];
      run.streamOffsets[stream] += chunk.length;
      this.emit(run, { kind: "output", stream, streamOffset, dataBase64: chunk.toString("base64") });
    };
    return { onStdout: output("stdout"), onStderr: output("stderr") };
  }

  /** Follows a started run until it exits: samples resources and records the exit. */
  private watch(run: ActiveRun): void {
    this.startSampler(run);
    const attachment = run.attachment!;
    void attachment.ended.then(() => this.attachmentEnded(run, attachment));
  }

  private async attachmentEnded(run: ActiveRun, attachment: BackendAttachment): Promise<void> {
    if (run.attachment !== attachment || this.stopped || !this.active(run)) return;
    if (run.ending) {
      // Being torn down: if that fails, the run's exit is looked at again.
      run.endedUnobserved = true;
      return;
    }
    // A reattached client that ended while the container runs failed: retrying it at once could spawn clients in a loop.
    await this.observeEnd(run, { deferReattach: run.reattached === attachment });
  }

  /**
   * Establishes why a run's attachment ended. Only the engine's word that
   * the container stopped, or that it is gone, records an exit: when the
   * engine cannot be inspected or reattached the run stays running and
   * unobserved, and the lease check looks again (a lapsed lease reaps it).
   */
  private async observeEnd(run: ActiveRun, { deferReattach = false }: { deferReattach?: boolean } = {}): Promise<void> {
    if (run.observing) return;
    run.observing = true;
    run.endedUnobserved = false;
    const unobserved = (what: string, error: unknown) => {
      this.log(`Run ${run.runId}: ${what} failed: ${errorMessage(error)}; retrying`);
      if (!run.attachmentLost) {
        run.attachmentLost = true;
        this.emit(run, { kind: "startup", step: "reattach", status: "progress", detail: `lost the engine attachment (${errorMessage(error)}); retrying` });
      }
      run.endedUnobserved = true;
    };
    // Whether the run is no longer this observation's to settle; a teardown in progress looks again if it fails.
    const superseded = () => {
      if (this.stopped || !this.active(run) || run.state === "exited") return true;
      if (run.ending) { run.endedUnobserved = true; return true; }
      return false;
    };
    try {
      let container: BackendContainer | null;
      try {
        container = await this.backend.inspect(run.container);
      } catch (error) {
        unobserved("inspection", error);
        return;
      }
      if (superseded()) return;
      if (container?.running) {
        // The attachment ended but the run did not (the Docker client died): attach again, unless
        // attaching again is what just failed; then the lease check attaches on its next round.
        if (deferReattach) {
          unobserved("reattaching", new Error("the Docker client ended while the container still runs"));
          return;
        }
        let attachment: BackendAttachment;
        try {
          attachment = await this.backend.attach(run.container, this.outputHandlers(run));
        } catch (error) {
          unobserved("reattaching", error);
          return;
        }
        if (superseded()) { attachment.detach(); return; }
        run.attachment = attachment;
        run.reattached = attachment;
        if (run.attachmentLost) {
          run.attachmentLost = false;
          this.emit(run, { kind: "startup", step: "reattach", status: "completed", detail: "output produced while detached is not in this stream" });
        }
        this.watchAgain(run);
        return;
      }
      this.recordExit(run, container?.exitCode ?? null);
    } finally {
      run.observing = false;
    }
  }

  /** A teardown failed: the run is the runner's to watch again. */
  private resumeAfterFailedTeardown(run: ActiveRun): void {
    if (!this.active(run)) return;
    if (run.startAbandoned) {
      // A start that gave up never runs: its registration goes. The container it created stays
      // owed a removal (an orphan the start's cleanup or the lease check removes), and its run id
      // stays reserved until the start and every operation on the name settled.
      this.discard(run);
      return;
    }
    run.ending = false;
    if (run.endedUnobserved && run.attachment) {
      run.endedUnobserved = false;
      void this.attachmentEnded(run, run.attachment);
    }
  }

  private watchAgain(run: ActiveRun): void {
    this.stopSampler(run);
    this.watch(run);
  }

  /** Stops a run's proxy and removes its directory (`keep` leaves both the directory and its record for a successor). */
  private async closeEgress(run: ActiveRun, keep = false): Promise<void> {
    try {
      if (run.egress) await run.egress.close(keep);
      else if (!keep) removeRunEgressRoot(run.egressProxy?.root);
    } catch (error) { this.log(`Run ${run.runId}: egress cleanup failed: ${errorMessage(error)}`); }
  }

  /** Removes run state an earlier process left, with the proxy directory it records. */
  private removeRunDir(dir: string): void {
    try { removeRunEgressRoot(readJson<PersistedRun>(join(dir, RUN_FILE))?.egressProxy?.root); }
    catch (error) { this.log(`Egress cleanup for ${dir} failed: ${errorMessage(error)}`); }
    rmSync(dir, { recursive: true, force: true });
  }

  private recordExit(run: ActiveRun, exitCode: number | null, reason?: string): void {
    if (run.state === "exited") return;
    this.stopSampler(run);
    for (const forward of run.forwards.values()) forward.close();
    run.forwards.clear();
    if (run.egress || run.egressProxy) {
      // A run that exited while the runner was down reports the counts its last proxy checkpointed.
      const stats = run.egress?.stats() ?? run.egressProxy?.stats;
      if (stats && this.active(run)) this.emit(run, { kind: "network.egress", stats });
      void this.closeEgress(run);
    }
    run.state = "exited";
    run.exitCode = exitCode;
    if (this.active(run)) {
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
    if (!sample || run.state !== "running" || !this.active(run)) return;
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
    if (!this.active(run)) return;
    run.spool.append(event);
    this.pump(run);
  }

  /** Sends spooled events while the unacknowledged window has room. */
  private pump(run: ActiveRun): void {
    const channel = this.runChannel(run.runId);
    if (!channel) return;
    const window = this.options.sendWindowBytes ?? DEFAULT_RUNNER_SEND_WINDOW_BYTES;
    while (this.active(run)) {
      run.sentOffset = Math.max(run.sentOffset, run.spool.ackedOffset);
      const room = window - (run.sentOffset - run.spool.ackedOffset);
      if (room <= 0) return;
      const records = run.spool.readFrom(run.sentOffset, room);
      if (records.length === 0) return;
      for (const record of records) {
        channel.send({ type: "event", runId: run.runId, offset: record.offset, end: record.end, event: record.event });
        run.sentOffset = record.end;
      }
    }
  }

  /**
   * Writes to the open stdin of a run started with `interactiveStdin` (an agent login). The stdin
   * belongs to the attachment the run was started with: after a reattach it is gone, and so is the login.
   */
  private async writeStdin(request: RunnerRequestMap["write-stdin"]["request"]): Promise<RunnerRequestMap["write-stdin"]["result"]> {
    const run = this.requireRun(request.runId);
    const input = run.attachment?.input;
    if (!input || input.destroyed || input.writableEnded) throw new Error(`Run ${request.runId} has no open stdin`);
    const data = request.dataBase64 ? Buffer.from(request.dataBase64, "base64") : Buffer.alloc(0);
    if (data.length > MAX_STDIN_WRITE_BYTES) throw new Error(`A stdin write holds at most ${MAX_STDIN_WRITE_BYTES} bytes`);
    if (data.length > 0) {
      await new Promise<void>((resolve, reject) => input.write(data, error => (error ? reject(error) : resolve())));
    }
    if (request.end) input.end();
    return { written: data.length };
  }

  private renewLease(runId: string, leaseMs?: number): RunnerRequestMap["renew-lease"]["result"] {
    const run = this.requireRun(runId);
    if (run.doomed) throw new Error(`Run ${runId} is being removed; its lease can no longer be renewed`);
    run.leaseExpiresAt = this.now() + (leaseMs ?? DEFAULT_RUNNER_LEASE_MS);
    this.persist(run);
    return { leaseExpiresAt: run.leaseExpiresAt };
  }

  private async stopRun(runId: string, signal: string, timeoutMs: number): Promise<RunnerRequestMap["stop"]["result"]> {
    const run = this.requireRun(runId);
    if (run.state === "created") throw new Error(`Run ${runId} has not started`);
    if (run.state === "running") {
      await this.onContainer(run.container, () => this.backend.stop(run.container, signal, timeoutMs / 1000));
      await run.exited;
    }
    return { exitCode: run.exitCode };
  }

  private async inspectRun(runId: string): Promise<RunnerRequestMap["inspect"]["result"]> {
    const run = this.runs.get(runId);
    const name = run?.container ?? this.containerName(runId);
    // A tracked run's container is read under a reservation, so a replacement cannot answer for it.
    // A run still starting has no container of its own yet: whatever holds its name is not reported as the run's.
    const container = !run ? await this.backend.inspect(name)
      : run.containerOwned ? await this.reading(name, () => this.backend.inspect(name)) : null;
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
    // Before the run's own container exists, its name may be held by someone else's: nothing is read from it.
    if (!run.containerOwned) throw new Error(`Run ${request.runId} has no container yet`);
    return this.reading(run.container, () => this.collectFrom(run, request));
  }

  private async collectFrom(run: ActiveRun, request: RunnerRequestMap["collect"]["request"]): Promise<RunnerRequestMap["collect"]["result"]> {
    const files: RunnerCollectedFile[] = [];
    const directories = request.directories ?? (request.files ? [] : run.resultDir ? [run.resultDir] : []);
    // Every read is of the captured run's container: once the run is gone, the collection fails
    // rather than returning a partial (or, by name, someone else's) result.
    const copyOut = async (path: string) => {
      if (!this.active(run)) throw new Error(`Run ${run.runId} was removed while its files were being collected`);
      const archive = await this.backend.copyOut(run.container, path);
      if (!this.active(run)) throw new Error(`Run ${run.runId} was removed while its files were being collected`);
      return archive;
    };
    for (const path of request.files ?? []) {
      const archive = await copyOut(path);
      const data = archive ? extractSingleFileFromTar(archive) : null;
      if (data && data.length > DOCKER_CONTAINER_FILE_LIMIT_BYTES) throw new Error(`${path} exceeds the file transfer limit`);
      files.push({ path, contentBase64: data ? Buffer.from(data).toString("base64") : null });
    }
    for (const directory of directories) {
      const archive = await copyOut(directory);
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
      if (this.settling.has(runId)) throw this.unconfirmedRemoval(runId);
      const name = this.containerName(runId);
      // Reserve the name across inspection and removal, so no start can race the absence check.
      return this.onContainer(name, async () => {
        if (this.owns(await this.backend.inspect(name), runId)) await this.backend.remove(name);
        else if (this.unansweredCreates.has(name)) throw this.unconfirmedRemoval(runId);
        // A successful reply (including removed:false) confirms this run no longer holds a container.
        this.clearUnconfirmed(name);
        if (this.orphans.delete(name)) this.saveOrphans();
        this.settleReapOfRemoved(name);
        return { removed: false };
      });
    }
    if (run.ending) throw new Error(`Run ${runId} is already being stopped and removed`);
    run.ending = true;
    const creating = !run.containerOwned && this.unconfirmed.has(run.container);
    // A start that has not created its container yet owns nothing under the name (a container
    // already holding it is someone else's): the removal only cancels the start, and the start's
    // own cleanup removes the container should its `create` still succeed.
    if (run.containerOwned) {
      try {
        await this.onContainer(run.container, () => this.backend.remove(run.container));
      } catch (error) {
        // The run stays tracked, so the instance can retry and its lease still applies.
        this.resumeAfterFailedTeardown(run);
        throw error;
      }
    }
    run.attachment?.detach();
    await this.closeEgress(run);
    this.recordExit(run, run.exitCode, creating ? "startup-cancelled" : "removed");
    if (creating) {
      // Cancel now; only the start or a subsequent ownership-checked removal can prove cleanup.
      this.discard(run);
      throw this.unconfirmedRemoval(runId);
    }
    // A run whose lapsed lease committed the runner to reaping it (a reap whose own removal failed)
    // is reaped by this removal: its report is durable before the obligation and the run's state go.
    const obligation = this.reapObligations.get(run.container);
    const owed = obligation && obligation.runId === run.runId ? obligation : undefined;
    if (owed) {
      this.recordReaped({ runId: run.runId, reason: "lease-expired", leaseExpiredAt: owed.leaseExpiredAt, reapedAt: this.now(), whileDown: owed.whileDown });
    }
    // Removal is final: the event is not spooled, since the spool goes with the run.
    const end = run.spool.endOffset;
    this.runChannel(runId)?.send({ type: "event", runId, offset: end, end, event: { kind: "lifecycle", state: "removed", exitCode: run.exitCode } });
    this.discard(run);
    if (owed) this.dropReapObligation(run.container);
    return { removed: true };
  }

  private unconfirmedRemoval(runId: string): Error {
    return new Error(`Run ${runId} removal is not confirmed: container creation is unconfirmed; retry removal after cleanup`);
  }

  private async openForward(runId: string, forwardId: string, port: number): Promise<RunnerRequestMap["open-forward"]["result"]> {
    const run = this.requireRun(runId);
    if (run.state !== "running") throw new Error(`Run ${runId} is not running`);
    // Forward messages name only the forward and the connection, so a forward id is unique across every run.
    if ([...this.runs.values()].some(other => other.forwards.has(forwardId))) throw new Error(`Forward ${forwardId} is already open`);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid forward port: ${port}`);
    // Every forward message, not only data, counts against the channel's bound: a run churning
    // through connections produces open and end messages without sending a byte.
    const forward = (message: RunnerForwardMessage) => {
      this.send(message);
      this.throttleForwards();
    };
    const relay = new ForwardRelay(this.backend.exec(run.container, forwardSidecarCommand(port)), {
      onOpen: connectionId => forward({ type: "forward", forwardId, connectionId, action: "open" }),
      onData: (connectionId, data) => forward({ type: "forward", forwardId, connectionId, action: "data", dataBase64: data.toString("base64") }),
      onEnd: (connectionId, reason) => {
        if (reason) this.log(`Forward ${forwardId} connection ${connectionId}: ${reason}`);
        forward({ type: "forward", forwardId, connectionId, action: "end", ...(reason ? { reason } : {}) });
      },
    }, this.options.forwardSidecarBufferBytes);
    run.forwards.set(forwardId, relay);
    if (this.forwardsPausedFor) relay.pause();
    let listening: number;
    try {
      listening = await relay.ready;
    } catch (error) {
      // The forward may have been closed (or its run dropped) meanwhile and its id reused: only this
      // relay's own registration is removed, never a replacement's.
      if (run.forwards.get(forwardId) === relay) run.forwards.delete(forwardId);
      relay.close();
      throw error;
    }
    // Closed, disconnected or torn down while the sidecar started: the forward is gone, so is its success.
    if (run.forwards.get(forwardId) !== relay || !this.active(run)) {
      relay.close();
      throw new Error(`Forward ${forwardId} was closed while it was opening`);
    }
    return { forwardId, port: listening };
  }

  /**
   * Forward messages bypass the spool and its send window, so they are paced
   * by the channel itself: once it holds more than its bound unsent, every
   * forward stops reading from its run until the channel drains.
   */
  private throttleForwards(): void {
    const channel = this.channel;
    // A closed channel (forwards closing as it drops report their ends) holds nothing to drain.
    if (!channel?.whenDrained || channel.closed || this.forwardsPausedFor === channel) return;
    if ((channel.bufferedBytes ?? 0) <= (this.options.forwardChannelBufferBytes ?? FORWARD_CHANNEL_BUFFER_BYTES)) return;
    this.forwardsPausedFor = channel;
    for (const run of this.runs.values()) for (const forward of run.forwards.values()) forward.pause();
    channel.whenDrained(() => {
      if (this.forwardsPausedFor !== channel) return;
      this.forwardsPausedFor = undefined;
      for (const run of this.runs.values()) for (const forward of run.forwards.values()) forward.resume();
    });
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

  /**
   * Reaps every run whose lease lapsed. Once a run's lease lapsed the runner
   * is committed to removing it: a failed removal leaves the run doomed and
   * the next check retries it. Never rejects.
   */
  private async checkLeases(): Promise<void> {
    const now = this.now();
    for (const run of [...this.runs.values()]) {
      if (run.ending) continue;
      if (!run.doomed && run.leaseExpiresAt > now) {
        if (run.endedUnobserved && !this.stopped) void this.observeEnd(run);
        continue;
      }
      if (!run.doomed) this.log(`Run ${run.runId}: lease lapsed; stopping and removing it`);
      run.doomed ??= { leaseExpiredAt: run.leaseExpiresAt };
      run.ending = true;
      await this.closeEgress(run);
      run.attachment?.detach();
      if (!run.containerOwned) {
        // Its start has not created a container yet, so nothing under the name is this run's to stop
        // or remove (a container already holding it is someone else's): the lapse only cancels the
        // start, whose own cleanup removes the container should its `create` still succeed.
        this.recordExit(run, run.exitCode, "lease-expired");
        const leaseExpiredAt = run.doomed.leaseExpiredAt ?? run.leaseExpiresAt;
        if (this.unconfirmed.has(run.container)) {
          // A cancelled in-flight create can still produce a container. Report only after actual cleanup.
          this.commitReap({ runId: run.runId, container: run.container, leaseExpiredAt, whileDown: false });
        } else {
          this.recordReaped({ runId: run.runId, reason: "lease-expired", leaseExpiredAt, reapedAt: this.now(), whileDown: false });
        }
        this.discard(run);
        continue;
      }
      // The reap is owed a report from before the removal starts, even across a crash.
      if (run.doomed.leaseExpiredAt !== undefined) {
        this.commitReap({ runId: run.runId, container: run.container, leaseExpiredAt: run.doomed.leaseExpiredAt, whileDown: false });
      }
      try {
        await this.reapContainer(run.container);
      } catch (error) {
        this.log(`Reaping run ${run.runId} failed: ${errorMessage(error)}; retrying`);
        if (this.active(run)) run.ending = false;
        continue;
      }
      if (!this.active(run)) {
        // Dropped meanwhile, but this reap removed its container: the report is still owed.
        const owed = this.reapObligations.get(run.container);
        if (owed && owed.runId === run.runId) this.completeReap(owed);
        continue;
      }
      this.recordExit(run, run.exitCode, "lease-expired");
      // The report is durable before the obligation and the run's own state go.
      const obligation = this.reapObligations.get(run.container);
      if (obligation && obligation.runId === run.runId) {
        this.recordReaped({ runId: run.runId, reason: "lease-expired", leaseExpiredAt: obligation.leaseExpiredAt, reapedAt: this.now(), whileDown: false });
      }
      this.discard(run);
      if (obligation && obligation.runId === run.runId) this.dropReapObligation(run.container);
    }
    for (const [container, pending] of [...this.pendingReapEntries]) {
      // A reap already outstanding is not issued again by an overlapping check.
      if (pending.leaseExpiresAt > this.now() || this.nameOperations.has(container)) continue;
      await this.reapPending(container);
    }
    for (const [container, runId] of [...this.unconfirmed]) {
      // A reconciliation already outstanding (an overlapping check, or the failed start's own) is not issued again.
      if (this.settling.has(runId) || this.nameOperations.has(container)) continue;
      await this.reconcileCreate(container, runId);
    }
    for (const container of [...this.orphans]) {
      if ([...this.runs.values()].some(run => run.container === container)) continue;
      // A removal already outstanding (an overlapping check, or a failed start's own cleanup) is not issued again.
      if (this.nameOperations.has(container)) continue;
      await this.removeOrRetry(container);
    }
  }

  /** Reaps a container owed a reap from startup; its report and the end of its state wait for the removal. Never rejects. */
  private async reapPending(container: string): Promise<void> {
    const pending = this.pendingReapEntries.get(container);
    if (!pending) return;
    // The reap is owed a report from before the removal starts, even across a crash.
    if (this.reapObligations.get(container)?.runId !== pending.runId) {
      this.commitReap({ runId: pending.runId, container, leaseExpiredAt: pending.leaseExpiresAt, whileDown: pending.whileDown });
    }
    try {
      await this.reapContainer(container);
    } catch (error) {
      this.log(`Reaping run ${pending.runId} failed: ${errorMessage(error)}; retrying from the lease check`);
      return;
    }
    if (this.pendingReapEntries.get(container) !== pending) return;
    this.pendingReapEntries.delete(container);
    // The reap removed the container: a plain removal owed for it is settled too.
    if (this.orphans.delete(container)) this.saveOrphans();
    this.completeReap(this.reapObligations.get(container) ?? { runId: pending.runId, container, leaseExpiredAt: pending.leaseExpiresAt, whileDown: pending.whileDown });
  }

  /** Records durably that the runner is about to reap a container and owes its report. */
  private commitReap(obligation: ReapObligation): void {
    const held = this.reapObligations.get(obligation.container);
    if (held && held.runId === obligation.runId) return;
    this.reapObligations.set(obligation.container, obligation);
    this.saveReapObligations();
  }

  private dropReapObligation(container: string): void {
    if (!this.reapObligations.delete(container)) return;
    this.saveReapObligations();
  }

  private saveReapObligations(): void {
    writeJsonAtomic(join(this.options.stateDir, REAPING_FILE), [...this.reapObligations.values()]);
  }

  /**
   * Settles a reap whose container is gone: its report is made durable first (once: a crash
   * after the report and before the obligation went leaves the report pending already), then the
   * obligation and the run's state go.
   */
  private completeReap(obligation: ReapObligation): void {
    const reported = this.pendingReaped.some(report => report.runId === obligation.runId && report.leaseExpiredAt === obligation.leaseExpiredAt);
    if (!reported) {
      this.recordReaped({
        runId: obligation.runId, reason: "lease-expired", leaseExpiredAt: obligation.leaseExpiredAt, reapedAt: this.now(), whileDown: obligation.whileDown,
      });
    }
    this.dropReapObligation(obligation.container);
    // A run registered again under the id owns the directory from then on.
    if (!this.runs.has(obligation.runId)) this.removeRunDir(join(this.runsDir, obligation.runId));
  }

  /**
   * Runs a name-based Docker operation that can destroy a container once every earlier one on the
   * same name settled. The name counts as reserved until the last of them settled, so an operation
   * still outstanding can never reach a replacement container created under the same name.
   */
  private onContainer<T>(container: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.nameOperations.get(container) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.nameOperations.set(container, settled);
    void settled.then(() => { if (this.nameOperations.get(container) === settled) this.nameOperations.delete(container); });
    return result;
  }

  /**
   * Runs a read of a tracked run's container by name. The name stays reserved (no run may start
   * under it) until every such read settled, so a read can never reach a replacement container.
   */
  private async reading<T>(container: string, read: () => Promise<T>): Promise<T> {
    this.readers.set(container, (this.readers.get(container) ?? 0) + 1);
    try {
      return await read();
    } finally {
      const remaining = (this.readers.get(container) ?? 1) - 1;
      if (remaining > 0) this.readers.set(container, remaining);
      else this.readers.delete(container);
    }
  }

  /** Removes a container this runner created and no longer tracks; a failed removal is retried by the lease check. */
  private async removeOrRetry(container: string): Promise<void> {
    this.addOrphan(container);
    try {
      await this.onContainer(container, () => this.backend.remove(container));
    } catch (error) {
      this.log(`Removing ${container} failed: ${errorMessage(error)}; retrying from the lease check`);
      return;
    }
    this.orphans.delete(container);
    this.saveOrphans();
    this.settleReapOfRemoved(container);
  }

  /**
   * A container removed by a plain removal may still be owed a committed reap (a doomed run retired
   * after its reap failed, or a reap from startup whose removal failed): with no run tracked under
   * the obligation's id to settle it, the removal settles it, reporting the reap. A reap still
   * scheduled for the container goes with it, so the next lease check does not reap (and report)
   * the removed run again.
   */
  private settleReapOfRemoved(container: string): void {
    const pending = this.pendingReapEntries.get(container);
    const scheduled = pending && !this.runs.has(pending.runId) ? pending : undefined;
    if (scheduled) this.pendingReapEntries.delete(container);
    const obligation = this.reapObligations.get(container);
    if (obligation && !this.runs.has(obligation.runId)) this.completeReap(obligation);
    // Scheduled without a commitment yet (a run that could not be adopted, its lease still running):
    // nothing is owed a report, and the run's state goes with its container.
    else if (scheduled && !obligation) this.removeRunDir(scheduled.dir);
  }

  /**
   * Settles a `create` that failed without proving the container was not created: whatever holds
   * the name is removed only when its labels show it is this runner's container for the run (then
   * its removal is owed like any dropped container's). The reconciliation is owed durably from
   * before the engine is asked until it answered; a failed inspection leaves it to the lease check.
   * Never rejects.
   */
  private async reconcileCreate(container: string, runId: string): Promise<void> {
    if (this.unconfirmed.get(container) !== runId) {
      this.unconfirmed.set(container, runId);
      this.saveUnconfirmed();
    }
    let found: BackendContainer | null;
    try {
      found = await this.onContainer(container, () => this.backend.inspect(container));
    } catch (error) {
      this.log(`Checking whether the failed create of run ${runId} left ${container} behind failed: ${errorMessage(error)}; retrying from the lease check`);
      return;
    }
    if (this.unconfirmed.get(container) !== runId) return;
    // The removal is owed durably before the reconciliation is settled.
    const owned = this.owns(found, runId);
    if (!owned && this.unansweredCreates.has(container)) return;
    if (owned) this.addOrphan(container);
    this.clearUnconfirmed(container);
    if (owned) {
      this.log(`Run ${runId}: its failed create left ${container} behind; removing it`);
      await this.removeOrRetry(container);
    } else {
      this.settleReapOfRemoved(container);
    }
  }

  /** Do not send create until its uncertainty can survive the issuing process. */
  private reserveCreate(container: string, runId: string): void {
    this.unconfirmed.set(container, runId);
    this.unansweredCreates.add(container);
    try {
      this.saveUnconfirmed();
    } catch (error) {
      this.unconfirmed.delete(container);
      this.unansweredCreates.delete(container);
      throw error;
    }
  }

  private clearUnconfirmed(container: string): void {
    this.unansweredCreates.delete(container);
    if (this.unconfirmed.delete(container)) this.saveUnconfirmed();
  }

  private saveUnconfirmed(): void {
    writeJsonAtomic(join(this.options.stateDir, UNCONFIRMED_FILE), [...this.unconfirmed].map(([container, runId]) =>
      ({ container, runId, ...(this.unansweredCreates.has(container) ? { awaitingReply: true } : {}) })));
  }

  /** Records durably that the runner owes a container's removal. */
  private addOrphan(container: string): void {
    if (this.orphans.has(container)) return;
    this.orphans.add(container);
    this.saveOrphans();
  }

  private saveOrphans(): void {
    writeJsonAtomic(join(this.options.stateDir, ORPHANS_FILE), [...this.orphans]);
  }

  private reapContainer(container: string): Promise<void> {
    return this.onContainer(container, async () => {
      try {
        await this.backend.stop(container, this.backend.createProcess ? "SIGKILL" : "SIGTERM", REAP_STOP_TIMEOUT_SECONDS);
      } catch (error) {
        this.log(`Stopping ${container} failed: ${errorMessage(error)}`);
      }
      await this.backend.remove(container);
    });
  }

  /**
   * Records a reaped run durably, then reports it at once when connected. It
   * stays pending (and goes into every `hello`) until the instance
   * acknowledges it with `reaped-ack` or welcomes a `hello` that carried it:
   * a sent message alone proves nothing, since a dropped channel loses it.
   */
  private recordReaped(report: RunnerReapedRun): void {
    this.pendingReaped.push(report);
    this.savePendingReaped();
    this.runChannel(report.runId)?.send({ type: "run-reaped", report });
    this.login?.runs.delete(report.runId);
  }

  private acknowledgeReaped(runId: string, reapedAt: number): void {
    const remaining = this.pendingReaped.filter(report => report.runId !== runId || report.reapedAt !== reapedAt);
    if (remaining.length === this.pendingReaped.length) return;
    this.pendingReaped = remaining;
    this.savePendingReaped();
  }

  private savePendingReaped(): void {
    writeJsonAtomic(join(this.options.stateDir, REAPED_FILE), this.pendingReaped);
  }

  private clearReported(reported: RunnerReapedRun[]): void {
    if (reported.length === 0) return;
    this.pendingReaped = this.pendingReaped.filter(report => !reported.includes(report));
    this.savePendingReaped();
  }

  /** Removes everything the runner holds for a run: its state, its spool and its forwards. */
  private discard(run: ActiveRun): void {
    if (run.discarded) return;
    run.discarded = true;
    void this.closeEgress(run);
    this.stopSampler(run);
    for (const forward of run.forwards.values()) forward.close();
    run.forwards.clear();
    // A later run reusing the id owns the map entry and the directory from then on.
    if (!this.active(run)) { run.spool.close(); return; }
    this.runs.delete(run.runId);
    run.spool.destroy();
    rmSync(run.dir, { recursive: true, force: true });
  }

  private async adopt(persisted: PersistedRun, dir: string, running: boolean, exitCode: number | null): Promise<void> {
    const spool = RunSpool.open(join(dir, "spool"), this.spoolOptions());
    // Output recorded after the last checkpoint of the counters (or since acknowledged or dropped)
    // already took its offsets: the next output continues after the latest of them.
    const recovered = spool.streamEnds;
    const streamOffsets: Record<RunnerStream, number> = {
      stdout: Math.max(persisted.streamOffsets?.stdout ?? 0, recovered.stdout),
      stderr: Math.max(persisted.streamOffsets?.stderr ?? 0, recovered.stderr),
    };
    // Adopted by its labels: the container is this runner's for the run.
    const run = this.newRun({ ...persisted, streamOffsets }, dir, spool, true);
    this.runs.set(run.runId, run);
    this.persist(run);
    this.log(`Adopting run ${run.runId} (lease until ${new Date(run.leaseExpiresAt).toISOString()})`);
    if (running && run.egressProxy && !await this.restoreEgress(run, run.egressProxy)) return;
    if (running) {
      this.emit(run, { kind: "startup", step: "reattach", status: "completed", detail: "runner restarted; output produced while it was down is not in this stream" });
      run.state = "running";
      let attachment: BackendAttachment;
      try {
        attachment = await this.backend.attach(run.container, this.outputHandlers(run));
      } catch (error) {
        // The run stays adopted and under its lease; the lease check inspects and reattaches it again.
        this.log(`Run ${run.runId}: reattaching failed: ${errorMessage(error)}; retrying`);
        run.attachmentLost = true;
        run.endedUnobserved = true;
        this.emit(run, { kind: "startup", step: "reattach", status: "progress", detail: `lost the engine attachment (${errorMessage(error)}); retrying` });
        return;
      }
      if (!this.active(run)) { attachment.detach(); return; }
      run.attachment = attachment;
      run.reattached = attachment;
      this.watch(run);
    } else if (run.state !== "exited") {
      this.recordExit(run, exitCode);
    }
  }

  /**
   * Serves an adopted restricted run's proxy again in the directory its container mounts. When
   * that is impossible the container has no network left at all, so the run is ended with that
   * reason instead of running on until it fails or times out. False when the run was ended.
   */
  private async restoreEgress(run: ActiveRun, state: RunEgressState): Promise<boolean> {
    try {
      run.egress = await openRunEgress(state.policy, { restore: state });
      this.persist(run);
      return true;
    } catch (error) {
      const reason = `the run's restricted-network proxy could not be restored after the runner restarted (${errorMessage(error)})`;
      this.log(`Run ${run.runId}: ${reason}; stopping it`);
      this.emit(run, { kind: "startup", step: "reattach", status: "failed", detail: reason });
      // A failed stop leaves the run to the caller: it is reaped once its lease lapses.
      await this.backend.stop(run.container, "SIGKILL", 0);
      const exitCode = (await this.backend.inspect(run.container))?.exitCode ?? null;
      this.recordExit(run, exitCode, "egress-proxy-lost");
      return false;
    }
  }

  private persist(run: ActiveRun): void {
    if (!this.active(run)) return;
    const persisted: PersistedRun = {
      runId: run.runId, container: run.container, leaseExpiresAt: run.leaseExpiresAt, state: run.state,
      exitCode: run.exitCode, streamOffsets: run.streamOffsets,
      ...(run.interactiveStdin ? { interactiveStdin: true } : {}), ...(run.resultDir ? { resultDir: run.resultDir } : {}),
      ...(run.image ? { image: run.image } : {}),
      ...(run.egressProxy ? { egressProxy: { ...run.egressProxy, ...(run.egress ? { stats: run.egress.stats() } : {}) } } : {}),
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
