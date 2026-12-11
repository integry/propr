/**
 * The agent image on a runner host, and the derived runtime package images
 * the runner builds from it.
 *
 * - The agent image is pulled by digest from the registry the instance names,
 *   always for `linux/amd64` (the only platform it is built for). A failed
 *   pull refuses the run with {@link agentImagePullRefusal}'s message.
 * - Whether the host can use it is decided by a probe, not by the host's
 *   architecture: the image is started once with a trivial command. An arm64
 *   engine with amd64 emulation (Docker Desktop on Apple Silicon, binfmt on
 *   Linux) passes and is reported as emulated; an engine that cannot start it
 *   is refused with how to enable emulation there.
 * - Runtime packages: a derived image per base digest and package list digest
 *   (the instance's generated Dockerfile), reused by later runs; images no run
 *   used for the retention period are pruned.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RUNNER_RUNTIME_IMAGE_RETENTION_MS,
  RUNNER_IMAGE_PROBE_COMMAND,
  RUNNER_RUNTIME_IMAGE_REPOSITORY,
  RUNNER_RUNTIME_IMAGE_LABELS,
  agentImageProbeRefusal,
  agentImagePullRefusal,
  isDigestImageReference,
  runnerImageExecution,
  runnerRuntimeImageTag,
  type RunnerImageProbe,
  type RunnerRequestMap,
} from "@propr/shared";
import type { RunnerExecutionBackend } from "./backend.js";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Pulls `image` unless it is present; a failed pull says which registry refused it and what to check. */
export async function ensureAgentImage(backend: RunnerExecutionBackend, image: string, onProgress: (line: string) => void = () => {}): Promise<string | null> {
  const present = await backend.imageArchitecture(image);
  if (present !== null) return present;
  try {
    await backend.pullImage(image, onProgress);
  } catch (error) {
    throw new Error(agentImagePullRefusal(image, errorText(error)));
  }
  return backend.imageArchitecture(image);
}

/**
 * The run probe: pulls the agent image by digest when missing and starts it
 * once with {@link RUNNER_IMAGE_PROBE_COMMAND}. Resolves with whether it ran
 * natively or under emulation (the engine's architecture against the image
 * platform); rejects with how to enable emulation when it did not start.
 */
export async function probeAgentImage(
  backend: RunnerExecutionBackend, image: string, options: { os?: string; onProgress?: (line: string) => void } = {},
): Promise<RunnerImageProbe> {
  if (!isDigestImageReference(image)) throw new Error(`The agent image is pulled by digest (name@sha256:...), not ${image}`);
  const info = await backend.info();
  const architecture = await ensureAgentImage(backend, image, options.onProgress);
  try {
    await backend.runOnce(image, RUNNER_IMAGE_PROBE_COMMAND);
  } catch (error) {
    throw new Error(agentImageProbeRefusal({
      image, engineArchitecture: info.engineArchitecture, os: options.os ?? platform(), reason: errorText(error),
      ...(info.operatingSystem ? { engineOperatingSystem: info.operatingSystem } : {}),
    }));
  }
  const execution = runnerImageExecution(info.engineArchitecture, architecture);
  return { image, architecture, engineArchitecture: info.engineArchitecture, execution: execution === "unknown" ? "native" : execution };
}

export interface RunnerRuntimeImagesOptions {
  backend: RunnerExecutionBackend;
  stateDir: string;
  /** How long a derived image no run used is kept (default 7 days). */
  retentionMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

type BuildRequest = RunnerRequestMap["build-runtime-image"]["request"];
type BuildResult = RunnerRequestMap["build-runtime-image"]["result"];

/** Derived runtime package images on this runner: built once per base and package list, reused, pruned when unused. */
export class RunnerRuntimeImages {
  private readonly building = new Map<string, Promise<BuildResult>>();
  private readonly usagePath: string;
  private pruning?: Promise<string[]>;

  constructor(private readonly options: RunnerRuntimeImagesOptions) {
    this.usagePath = join(options.stateDir, "runtime-images.json");
  }

  private now(): number { return (this.options.now ?? Date.now)(); }
  get retentionMs(): number { return this.options.retentionMs ?? DEFAULT_RUNNER_RUNTIME_IMAGE_RETENTION_MS; }

  private readUsage(): Record<string, number> {
    if (!existsSync(this.usagePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.usagePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object") return {};
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
    } catch {
      return {};
    }
  }

  private writeUsage(usage: Record<string, number>): void {
    const temporary = `${this.usagePath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(usage), { mode: 0o600 });
    renameSync(temporary, this.usagePath);
  }

  /** Records that a run used `image` now, when it is a derived image of this runner. */
  touch(image: string): void {
    if (!image.startsWith(`${RUNNER_RUNTIME_IMAGE_REPOSITORY}:`)) return;
    const usage = this.readUsage();
    usage[image] = this.now();
    this.writeUsage(usage);
  }

  /** Builds the derived image of a request, or reuses it when this base and package list already have one. */
  build(request: BuildRequest, onProgress: (line: string) => void = () => {}): Promise<BuildResult> {
    if (!isDigestImageReference(request.baseImage)) throw new Error(`Derived runtime images are built from the agent image by digest, not ${request.baseImage}`);
    if (!request.dockerfile.startsWith(`FROM ${request.baseImage}\n`)) throw new Error(`The runtime image Dockerfile must start FROM ${request.baseImage}`);
    const tag = runnerRuntimeImageTag(request.baseImage, request.packagesDigest);
    const pending = this.building.get(tag);
    if (pending) return pending;
    const build = this.buildTag(tag, request, onProgress).finally(() => this.building.delete(tag));
    this.building.set(tag, build);
    return build;
  }

  private async buildTag(tag: string, request: BuildRequest, onProgress: (line: string) => void): Promise<BuildResult> {
    const { backend } = this.options;
    if (await backend.imageArchitecture(tag) !== null) {
      this.touch(tag);
      return { image: tag, reused: true };
    }
    await ensureAgentImage(backend, request.baseImage, onProgress);
    this.options.log?.(`building runtime package image ${tag} from ${request.baseImage}`);
    await backend.buildImage(tag, request.dockerfile, {
      [RUNNER_RUNTIME_IMAGE_LABELS.marker]: "true",
      [RUNNER_RUNTIME_IMAGE_LABELS.baseDigest]: request.baseImage.slice(request.baseImage.indexOf("@") + 1),
      [RUNNER_RUNTIME_IMAGE_LABELS.packagesDigest]: request.packagesDigest,
    }, onProgress);
    this.touch(tag);
    return { image: tag, reused: false };
  }

  /**
   * Removes derived images no run used within the retention period (an image
   * never recorded counts from its creation), except those `inUse` and those
   * being built. Returns the removed references.
   */
  prune(inUse: ReadonlySet<string> = new Set()): Promise<string[]> {
    return this.pruning ??= this.pruneOnce(inUse).finally(() => { this.pruning = undefined; });
  }

  private async pruneOnce(inUse: ReadonlySet<string>): Promise<string[]> {
    const { backend } = this.options;
    const images = await backend.listImages({ [RUNNER_RUNTIME_IMAGE_LABELS.marker]: "true" });
    const usage = this.readUsage();
    const cutoff = this.now() - this.retentionMs;
    const removed: string[] = [];
    for (const image of images) {
      if (inUse.has(image.reference) || this.building.has(image.reference)) continue;
      const lastUsed = usage[image.reference] ?? image.createdAt;
      if (lastUsed > cutoff) continue;
      try {
        await backend.removeImage(image.reference);
        removed.push(image.reference);
      } catch (error) {
        this.options.log?.(`could not remove runtime package image ${image.reference}: ${errorText(error)}`);
      }
    }
    const listed = new Set(images.map(image => image.reference));
    const kept = Object.fromEntries(Object.entries(this.readUsage()).filter(([reference]) => listed.has(reference) && !removed.includes(reference)));
    this.writeUsage(kept);
    if (removed.length) this.options.log?.(`pruned ${removed.length} runtime package image(s) unused for ${Math.round(this.retentionMs / 3_600_000)} h`);
    return removed;
  }
}
