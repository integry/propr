/**
 * The execution backend of `propr runner`: everything the runner does to a
 * run's sandbox goes through this interface. The direct backend runs in a disposable Linux container.
 *
 * Docker runners remain portable across Linux and Docker Desktop.
 */
import type { Readable, Writable } from "node:stream";
import type { ComputeUsageSample, RunnerRunSpec } from "@propr/shared";

export interface BackendEngineInfo {
  version: string;
  engineOs: string;
  /** Normalised to Docker's names (`amd64`, `arm64`). */
  engineArchitecture: string;
  operatingSystem?: string;
  cpus: number;
  memoryBytes: number;
}

export interface BackendOutputHandlers {
  onStdout(chunk: Buffer): void;
  onStderr(chunk: Buffer): void;
}

/** A live attachment to a container's output. */
export interface BackendAttachment {
  /** Settles when the attachment ends (the container exited, or it was detached). */
  readonly ended: Promise<void>;
  detach(): void;
  /** The run's open stdin, when it was started with {@link INTERACTIVE_STDIN}. */
  readonly input?: Writable;
}

/** Passed as `start`'s stdin: keep the run's stdin open and expose it as the attachment's `input`. */
export const INTERACTIVE_STDIN = "interactive";
export type BackendStdin = Uint8Array | typeof INTERACTIVE_STDIN;

/** A process started inside a container (`docker exec -i`). */
export interface BackendProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exited: Promise<number | null>;
  kill(): void;
}

export interface BackendContainer {
  name: string;
  labels: Record<string, string>;
  running: boolean;
  /** Null while the container has not exited. */
  exitCode: number | null;
  /** Whether the container's process ever started (false while it is only created, or its start failed). */
  started?: boolean;
  /** The engine's error from a failed start, when it recorded one. */
  error?: string;
}

/** A local image carrying given labels. */
export interface BackendImage {
  /** `repository:tag`. */
  reference: string;
  /** Epoch milliseconds the image was created. */
  createdAt: number;
  labels: Record<string, string>;
}

/** This backend can positively establish that its create cannot produce an execution. */
export class RunnerCreateNotSubmittedError extends Error {}

export interface RunnerExecutionBackend {
  /** A disposable sandbox receives the structured spec instead of Docker flags. */
  createProcess?(name: string, labels: Record<string, string>, spec: RunnerRunSpec): Promise<void>;
  readonly serviceEnforcesAllowlist?: boolean;
  info(): Promise<BackendEngineInfo>;
  /** Architecture of a local image (`amd64`), or null when it is not present. */
  imageArchitecture(image: string): Promise<string | null>;
  /** Pulls the image for the agent image platform (`--platform linux/amd64`). */
  pullImage(image: string, onProgress: (line: string) => void): Promise<void>;
  /** The USER a local image is configured with (empty when none), or null when it is not present. */
  imageUser(image: string): Promise<string | null>;
  /** Starts a local image once with `argv` (no network, removed afterwards) for the agent image platform; rejects when it does not run. */
  runOnce(image: string, argv: readonly string[], socketMount?: string): Promise<void>;
  /** Builds `tag` from a Dockerfile on stdin for the agent image platform; returns the build log. */
  buildImage(tag: string, dockerfile: string, labels: Record<string, string>, onProgress: (line: string) => void): Promise<string>;
  /** Local images carrying every given label. */
  listImages(labels: Record<string, string>): Promise<BackendImage[]>;
  /** Removes a local image; a missing one (or one a container still uses) is not an error. */
  removeImage(reference: string): Promise<void>;
  /** Creates a container from `docker create` arguments. A generic rejection leaves engine completion unknown. */
  create(args: string[]): Promise<void>;
  /** Extracts a tar archive at the container's root before it starts (no host bind mount involved). */
  copyIn(container: string, archive: Uint8Array): Promise<void>;
  /**
   * Starts a created container attached to its output from the first byte, writing `stdin` to it and closing it,
   * or (with {@link INTERACTIVE_STDIN}) keeping it open as the attachment's `input`.
   */
  start(container: string, handlers: BackendOutputHandlers, stdin?: BackendStdin): Promise<BackendAttachment>;
  /** Attaches to the output of a running container from now on. */
  attach(container: string, handlers: BackendOutputHandlers): Promise<BackendAttachment>;
  /** Sends `signal` once, waits up to `timeoutSeconds` for the container to exit, and only then kills it. */
  stop(container: string, signal: string, timeoutSeconds: number): Promise<void>;
  inspect(container: string): Promise<BackendContainer | null>;
  /** One resource sample of a running container, or null when none could be taken. */
  stats(container: string): Promise<ComputeUsageSample | null>;
  /** A tar archive of `path` in the container (a file or a directory), or null when it does not exist. */
  copyOut(container: string, path: string): Promise<Uint8Array | null>;
  /** Runs a process inside the container's namespaces. */
  exec(container: string, argv: string[]): BackendProcess;
  /** Containers carrying every given label. */
  list(labels: Record<string, string>): Promise<BackendContainer[]>;
  /** Removes a container and its anonymous volumes; a missing container is not an error. */
  remove(container: string): Promise<void>;
}

/** Docker's architecture name for a Node.js or engine (`uname -m`) architecture. */
export function normalizeArchitecture(architecture: string): string {
  const value = architecture.trim().toLowerCase();
  if (value === "x64" || value === "x86_64" || value === "amd64") return "amd64";
  if (value === "arm64" || value === "aarch64" || value === "arm64v8") return "arm64";
  return value;
}
