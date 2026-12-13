/** A local Docker development installation is one immutable set, not four floating tags. */
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { validateExistingPrivateFile, writePrivateFileAtomic } from "../utils/privateFilesystem.js";
import type { OrchestratorConfig, OrchestratorModule } from "./types.js";

export type ImageChannel = "stable" | "dev";
type ChannelSource = Pick<OrchestratorConfig, "manifest" | "usesConfiguredManifest">;

// A pin is safe to write only when an ordinary restart will read it. An
// injected manifest can be an ordinary release file without desktopRuntime.
export function supportsImageChannels(cfg: ChannelSource): boolean {
  return !cfg.usesConfiguredManifest && !cfg.manifest.desktopRuntime;
}

export function assertImageChannelsSupported(cfg: ChannelSource): void {
  if (!supportsImageChannels(cfg)) {
    throw new Error("Image channels are only available for CLI-managed Docker stacks. The host controls this runtime's manifest.");
  }
}

const components = ["app", "agent", "ui", "docs"] as const;
type Component = typeof components[number];
interface DevelopmentImages {
  revision: string;
  digests: Record<Component, string>;
}
type Docker = Pick<OrchestratorModule, "dockerAsync">;
const revisionPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const file = (root: string) => join(root, ".propr-dev-images.json");
const inspectFormat = "[{{json .Os}},{{json .Architecture}},{{json .Config.Labels}},{{json .RepoDigests}}]";

export function readDevelopmentImages(root: string): DevelopmentImages | undefined {
  const path = file(root);
  if (!validateExistingPrivateFile(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as DevelopmentImages;
    if (typeof value.revision === "string" && revisionPattern.test(value.revision)
      && components.every(key => typeof value.digests[key] === "string" && digestPattern.test(value.digests[key]))) {
      return value;
    }
  } catch { /* Do not silently downgrade an installation that may have migrated its database. */ }
  throw new Error(`Invalid development image pins in ${path}. Restore the file from backup before starting.`);
}

export async function saveDevelopmentImages(root: string, pins: DevelopmentImages | undefined): Promise<void> {
  const path = file(root);
  if (pins) {
    await writePrivateFileAtomic(path, JSON.stringify(pins, null, 2) + "\n", { secureParent: false });
  } else if (validateExistingPrivateFile(path)) {
    unlinkSync(path);
  }
}

/** Don't accept arbitrary image names, repositories or extra command options from the stack root. */
export function withDevelopmentImages(
  cfg: OrchestratorConfig, pins: DevelopmentImages, orch: Pick<OrchestratorModule, "readEnvFile" | "managedAgentImageOverride">,
): OrchestratorConfig {
  assertImageChannelsSupported(cfg);
  const images = { ...cfg.images };
  for (const key of components) images[key] = `propr/${key}:dev-${pins.revision}@${pins.digests[key]}`;
  const managedAgent = { sourceRevision: pins.revision, image: images.agent };
  const manifest = { ...cfg.manifest, images, version: `dev-${pins.revision}`, git_sha: pins.revision };
  const agentDockerImageOverride = orch.managedAgentImageOverride(managedAgent, orch.readEnvFile(cfg.envFileLocal).AGENT_DOCKER_IMAGE);
  return Object.freeze({ ...cfg, images, manifest, managedAgent, agentDockerImageOverride });
}

async function pull(orch: Docker, tag: string, signal?: AbortSignal): Promise<string> {
  const result = await orch.dockerAsync(["pull", tag], { signal });
  // A local image can have several registry digests. Only the digest of this pull
  // is authoritative, never the first RepoDigests entry or a cached :dev tag.
  const digests = new Set([result.stdout, result.stderr].flatMap(stream =>
    Array.from((stream ?? "").matchAll(/^Digest:[ \t]*(sha256:[0-9a-f]{64})[ \t]*\r?$/gm), match => match[1])));
  const [digest] = digests;
  if (result.status !== 0 || digests.size !== 1) {
    throw new Error(`Could not pull and verify ${tag}. Check Docker Hub access and that a complete development build has been published.`);
  }
  return digest;
}

async function verify(
  orch: Docker, key: Component, image: string, signal?: AbortSignal,
): Promise<string> {
  const result = await orch.dockerAsync(["image", "inspect", "--format", inspectFormat, image], { timeout: 30_000, signal });
  const digest = image.split("@")[1];
  try {
    const [os, arch, labels, repoDigests] = JSON.parse(result.stdout);
    const revision = labels?.["org.opencontainers.image.revision"];
    if (result.status === 0 && os === "linux" && arch === "amd64" && labels?.["dev.propr.channel"] === "dev"
      && labels["org.opencontainers.image.source"] === "https://github.com/integry/propr"
      && (key !== "agent" || labels["dev.propr.agent-bundle"] === "true")
      && typeof revision === "string" && revisionPattern.test(revision)
      && Array.isArray(repoDigests) && repoDigests.some(ref =>
        ref === `propr/${key}@${digest}` || ref === `docker.io/propr/${key}@${digest}`)) {
      return revision;
    }
  } catch { /* Do not include raw Docker output in the error. */ }
  throw new Error(`Could not verify the linux/amd64 development image ${image}. A complete matching development build is required.`);
}

/** The publisher promotes app:dev last. Resolve it once, then use only immutable references. */
export async function fetchDevelopmentImages(
  orch: Docker, onLog?: (line: string) => void, signal?: AbortSignal,
): Promise<DevelopmentImages> {
  const engine = await orch.dockerAsync(["info", "--format", "{{.OSType}}/{{.Architecture}}"], { signal, timeout: 10_000 });
  if (engine.status !== 0 || !/^linux\/(?:amd64|x86_64)$/.test(engine.stdout?.trim())) {
    throw new Error("Development images require a linux/amd64 Docker engine. Use stable on other platforms.");
  }
  onLog?.("Resolving the latest complete development build…");
  const pointer = await pull(orch, "propr/app:dev", signal);
  const revision = await verify(orch, "app", `propr/app:dev@${pointer}`, signal);
  const digests = {} as DevelopmentImages["digests"];
  for (const key of components) {
    const tag = `propr/${key}:dev-${revision}`;
    onLog?.(`Pulling ${tag}…`);
    const digest = await pull(orch, tag, signal);
    if ((key === "app" && digest !== pointer) || await verify(orch, key, `${tag}@${digest}`, signal) !== revision) {
      throw new Error(`Development build mismatch for ${tag}. Retry after publication completes.`);
    }
    digests[key] = digest;
  }
  return { revision, digests };
}

/** A saved set remains usable offline after the registry's dev-tag retention period. */
export async function ensureDevelopmentImages(
  orch: Docker, cfg: OrchestratorConfig, pullMissing: boolean, signal?: AbortSignal,
): Promise<void> {
  for (const key of components) {
    const image = cfg.images[key];
    let actual: string;
    try {
      actual = await verify(orch, key, image, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!pullMissing) throw error;
      const result = await orch.dockerAsync(["pull", image], { signal });
      if (result.status !== 0) throw new Error(`Cannot restore ${image}. Use propr start --channel dev --restart to select a newer build.`);
      actual = await verify(orch, key, image, signal);
    }
    if (actual !== cfg.managedAgent?.sourceRevision) throw new Error(`Development build mismatch for ${image}`);
  }
}

export function isDevelopmentStack(cfg: OrchestratorConfig): boolean {
  return cfg.managedAgent?.image.startsWith("propr/agent:dev-") === true;
}

/** Prepare before interrupting work. Persist dev before migrations, stable only after successful startup. */
export async function prepareChannelStart(
  orch: OrchestratorModule,
  base: OrchestratorConfig,
  root: string,
  options: { channel?: ImageChannel; pull?: boolean; confirmBackup?: boolean; restart?: boolean },
): Promise<OrchestratorConfig> {
  assertImageChannelsSupported(base);
  const onLog = (line: string) => console.log(line);
  if (options.channel && options.pull === false) throw new Error("Cannot switch channels with --no-pull.");
  if (options.channel === "stable" && readDevelopmentImages(root) && !options.confirmBackup) {
    throw new Error("Development may have migrated your database. Verify compatibility and back up your data, then add --confirm-backup. Switching images does not undo migrations.");
  }
  const pins = options.channel === "dev" ? await fetchDevelopmentImages(orch, onLog) : undefined;
  const cfg = pins ? withDevelopmentImages(base, pins, orch) : base;
  const development = isDevelopmentStack(cfg);
  if (development) {
    if (!pins) await ensureDevelopmentImages(orch, cfg, options.pull !== false);
    onLog(`Using development build ${cfg.managedAgent?.sourceRevision}. Database migrations are not automatically reversible.`);
  }
  if (options.pull !== false) {
    // All four development images were already inspected by exact digest. Keep
    // the launcher's ordinary pull policy for Redis and optional sidecars.
    const images = development
      ? Object.fromEntries(Object.entries(cfg.images).filter(([key]) => !components.includes(key as Component)))
      : cfg.images;
    const pulled = orch.pullImages({ ...cfg, images }, {
      onLog, env: { ...process.env, PROPR_SKIP_AGENT_PULL: "0" },
    });
    if (pulled.failedAgentImages.length) throw new Error("Failed to prepare the agent image; the stack was not stopped.");
  }
  // Check again after downloads, which can take minutes. Never replace a stack
  // that appeared while a new install was resolving Docker Hub metadata.
  const { status } = orch.inspectStackStatus(cfg, { timeout: 10_000 });
  if (!status) throw new Error("Cannot verify Docker stack status before switching images.");
  if (status.running && !options.restart) throw new Error("The stack is running. Use --restart to replace its containers.");
  await orch.replaceStackContainersAsync(cfg, { onLog });
  if (pins) await saveDevelopmentImages(root, pins);
  return cfg;
}
