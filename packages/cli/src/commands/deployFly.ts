/**
 * `propr deploy fly` — run the control plane on one Fly Machine.
 *
 * The slim control plane (all-in-one app container: daemon + worker + API +
 * same-origin UI) and Redis share one Machine; SQLite and Redis persist on a
 * Fly volume. The published app image from the launcher manifest is deployed
 * as-is (no image build, no Docker-in-Docker). Agents run on Sprites (default)
 * or Fly Machines; `--legacy-docker` runs a Docker daemon in the Machine for
 * the Docker runtime instead.
 *
 * flyctl is used when installed; otherwise the Machines API with a token.
 * See flyMachineConfig.ts for the Machine layout and docs/docs/tutorials/deploy-fly.md.
 */

import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { createApiClientWithConfig } from "../api/client.js";
import { addRepo } from "../api/repos.js";
import { Command } from "commander";
import { defaultChannelLookups, AGENT_EXECUTION_RUNTIME_LABELS, FLY_BETA_FEEDBACK, FLY_BETA_MESSAGE, FLY_SETUP_DOCS, RUNTIME_CAPABILITY_DOCS, isBetaAgentRuntime } from "@propr/shared";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseDotenv } from "dotenv";
import { createConfigManager } from "../config/index.js";
import { loadLauncherManifest, resolveStackRoot } from "../orchestrator/index.js";
import { buildTunnelSetupEnv } from "./tunnelCommand.js";
import { createFlyctlRunner, detectFlyctl, FlyctlBackend } from "./deploy/flyctlBackend.js";
import { FlyMachinesApi } from "./deploy/flyMachinesApi.js";
import { runFlyUpdate, type FlyUpdateMachine } from "./deploy/flyUpdate.js";
import { hasFlyRelay, planFlyRelay, plannedFlyRelaySecrets, resolveFlyRelaySecrets, type FlyRelayDeps } from "./deploy/flyRelay.js";
import { selectFlyIntakeMode } from "./deploy/flyIntake.js";
import { flyDeployEnablesMcp, generateFlySecrets } from "./deploy/flyGeneratedSecrets.js";
import { describeFlyBrowserAuth, flyOAuthCallbackUrl, flyWantsDeviceSignIn, planFlyBrowserAuth, type FlyBrowserAuth } from "./deploy/flyBrowserAuth.js";
import {
  createFlyctlTarget,
  createMachinesApiTarget,
  flyRuntimeCredentialNote,
  readExistingFlySecretNames,
  runFlyDeploy,
  writeFlyFiles,
  type FlyDeployResult,
  type FlyDeployTarget,
} from "./deploy/flyDeployRunner.js";
import {
  FLY_AGENT_RUNTIMES,
  FLY_DEFAULTS,
  FLY_GH_PRIVATE_KEY_SECRET,
  FLY_MACHINE_STOP_TOKEN_SECRET,
  flyPublicUrl,
  flyRelayUrlSecrets,
  selectEnvFileSecrets,
  validateFlyAppName,
  validateFlyVolumeName,
  legacyRootfsSizeGb,
  vmSizeLabel,
  type FlyAgentRuntime,
  type FlyDeployPlan,
} from "./deploy/flyMachineConfig.js";
import {
  FLY_ROOTFS_PRICE_PER_GB_MONTH,
  flyRootfsMonthlyCost,
  LEGACY_DOCKER_DEFAULT_MEMORY_MB,
  LEGACY_DOCKER_DEFAULT_ROOTFS_GB,
  LEGACY_DOCKER_MIN_MEMORY_MB,
  LEGACY_DOCKER_MIN_ROOTFS_GB,
} from "./deploy/flyLegacyDocker.js";
import { exceedsFreePlanVolumeCap, FLY_FREE_PLAN_MAX_VOLUME_GB } from "./deploy/flyOrgPlan.js";

const FLY_IDLE_SHUTDOWN_DOCS = `${FLY_SETUP_DOCS}#sleep-when-idle-with-the-cli`;

export interface DeployFlyOptions {
  app: string;
  repo?: string[];
  org?: string;
  region?: string;
  memory?: string;
  cpus?: string;
  volume?: string;
  volumeSize?: string;
  rootfsSize?: string;
  image?: string;
  agentRuntime?: string;
  spritesToken?: string;
  agentFlyToken?: string;
  envFile?: string | false;
  root?: string;
  githubAppKey?: string;
  token?: string;
  backend?: string;
  out?: string;
  tunnelToken?: string;
  tunnelUrl?: string;
  instanceId?: string;
  relay?: boolean;
  relayUrl?: string;
  installation?: string;
  idleShutdown?: boolean | string;
  /** App-scoped Fly token the Machine stops itself with when idle (the Machines API backend cannot create one). */
  machineStopToken?: string;
  legacyDocker?: boolean;
  dryRun?: boolean;
  /** Update the control-plane Machine's image only (#4118, #4119). */
  update?: boolean;
  channel?: string;
  version?: string;
  yes?: boolean;
}

/**
 * `--update`: move the running Machine to the latest build on a channel (or
 * `--version`), through the Machines API. Needs no env file or redeploy.
 */
export async function runDeployFlyUpdate(options: DeployFlyOptions): Promise<void> {
  const invalidApp = validateFlyAppName(options.app);
  if (invalidApp) throw new Error(invalidApp);
  const token = options.token ?? process.env.FLY_API_TOKEN ?? process.env.FLY_ACCESS_TOKEN;
  if (!token) throw new Error("--update needs a Fly token: pass --token (or set FLY_API_TOKEN) with `fly tokens create deploy -a <app>`");
  const api = new FlyMachinesApi({ token });
  let readline: ReturnType<typeof createInterface> | undefined;
  try {
    await runFlyUpdate(options, {
      api: {
        listMachines: app => api.listMachines(app) as Promise<FlyUpdateMachine[]>,
        updateMachine: (app, machineId, input) => api.updateMachine(app, machineId, input),
      },
      lookups: defaultChannelLookups({ githubToken: process.env.GH_TOKEN || undefined }),
      log: line => console.log(line),
      confirm: async question => {
        if (!process.stdin.isTTY) throw new Error("Pass --yes to confirm a development build when not running interactively");
        readline ??= createInterface({ input: process.stdin, output: process.stderr });
        return /^y(es)?$/i.test((await readline.question(`${question} [y/N] `)).trim());
      },
    });
  } finally {
    readline?.close();
  }
}

function positiveInt(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) <= 0) throw new Error(`${name} must be a positive whole number (got "${value}")`);
  return Number(value);
}

/** Same bounds as PROPR_IDLE_SHUTDOWN_AFTER (#3770): 1m to 24h. */
export function parseIdleShutdownAfter(value: boolean | string | undefined): string | undefined {
  if (value === false) return undefined;
  if (value === undefined || value === true) return FLY_DEFAULTS.idleShutdownAfter;
  const match = /^(\d+)([smh])$/.exec(value.trim());
  const seconds = match ? Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2] as "s" | "m" | "h"] : NaN;
  if (!match || seconds < 60 || seconds > 86_400) {
    throw new Error(`--idle-shutdown must be a duration from 1m to 24h such as 15m (got "${value}")`);
  }
  return value.trim();
}

export function resolveFlyDeployPlan(options: DeployFlyOptions, images: Record<string, string>): FlyDeployPlan {
  const appError = validateFlyAppName(options.app);
  if (appError) throw new Error(appError);
  const volumeName = options.volume ?? FLY_DEFAULTS.volumeName;
  const volumeError = validateFlyVolumeName(volumeName);
  if (volumeError) throw new Error(volumeError);

  const legacyDocker = Boolean(options.legacyDocker);
  const agentRuntime = (options.agentRuntime ?? (legacyDocker ? "docker" : "sprites")) as FlyAgentRuntime;
  if (!FLY_AGENT_RUNTIMES.includes(agentRuntime)) {
    throw new Error(`--agent-runtime must be one of ${FLY_AGENT_RUNTIMES.join(", ")} (got "${options.agentRuntime}")`);
  }
  if (agentRuntime === "docker" && !legacyDocker) {
    throw new Error("--agent-runtime docker needs a Docker daemon in the Machine; add --legacy-docker or use sprites/fly-machines");
  }
  if (legacyDocker && agentRuntime !== "docker") {
    throw new Error("--legacy-docker runs agents with the Docker runtime; drop --agent-runtime or set it to docker");
  }

  const memoryMb = positiveInt(options.memory, "--memory", legacyDocker ? LEGACY_DOCKER_DEFAULT_MEMORY_MB : FLY_DEFAULTS.memoryMb);
  // The volume holds only SQLite and Redis in every mode; legacy Docker images
  // go on a persistent root filesystem, which the Free plan's 5 GB volume cap
  // does not limit.
  const volumeSizeGb = positiveInt(options.volumeSize, "--volume-size", FLY_DEFAULTS.volumeSizeGb);
  if (legacyDocker && memoryMb < LEGACY_DOCKER_MIN_MEMORY_MB) {
    throw new Error(`--legacy-docker needs at least ${LEGACY_DOCKER_MIN_MEMORY_MB} MB (--memory)`);
  }
  if (!legacyDocker && options.rootfsSize !== undefined) {
    throw new Error("--rootfs-size sizes the persistent root filesystem for Docker images; it needs --legacy-docker");
  }
  const rootfsSizeGb = legacyDocker ? positiveInt(options.rootfsSize, "--rootfs-size", LEGACY_DOCKER_DEFAULT_ROOTFS_GB) : undefined;
  if (rootfsSizeGb !== undefined && rootfsSizeGb < LEGACY_DOCKER_MIN_ROOTFS_GB) {
    throw new Error(`--legacy-docker keeps Docker images on the persistent root filesystem; use --rootfs-size ${LEGACY_DOCKER_MIN_ROOTFS_GB} or more`);
  }
  const app = images.app;
  const redis = images.redis;
  if (!app || !redis) throw new Error("the launcher manifest has no app/redis image");

  return {
    app: options.app,
    org: options.org ?? FLY_DEFAULTS.org,
    region: options.region ?? FLY_DEFAULTS.region,
    images: { app: options.image ?? app, redis, cloudflared: images.cloudflared ?? "cloudflare/cloudflared:2024.12.2" },
    cpuKind: FLY_DEFAULTS.cpuKind,
    cpus: positiveInt(options.cpus, "--cpus", FLY_DEFAULTS.cpus),
    memoryMb,
    volumeName,
    volumeSizeGb,
    agentRuntime,
    idleShutdownAfter: parseIdleShutdownAfter(options.idleShutdown),
    legacyDocker,
    ...(rootfsSizeGb !== undefined ? { rootfsSizeGb } : {}),
    githubAppKey: false,
  };
}

/** Keys moved only by explicit flags: a copied tunnel token would split traffic between two connectors. */
const ENV_FILE_TUNNEL_KEYS = ["PROPR_UI_TUNNEL_TOKEN", "TUNNEL_TOKEN"];

export interface CollectedSecrets {
  secrets: Record<string, string>;
  notes: string[];
}

/** Secrets from the stack .env, the GitHub App key, the tunnel and runtime tokens. */
export function collectFlySecrets(
  plan: FlyDeployPlan,
  options: DeployFlyOptions,
  envFileValues: Record<string, string>,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf-8"),
): CollectedSecrets {
  const notes: string[] = [];
  const secrets = selectEnvFileSecrets(envFileValues);
  if ('GITHUB_REPOS_TO_MONITOR' in envFileValues) {
    delete secrets.GITHUB_REPOS_TO_MONITOR;
    notes.push('GITHUB_REPOS_TO_MONITOR has been retired. Pass --repo or run propr repo add after deployment.');
  }
  for (const key of ENV_FILE_TUNNEL_KEYS) {
    if (key in secrets) {
      delete secrets[key];
      notes.push(`Not copying ${key} from the stack .env. To move the Connect tunnel to Fly, stop the local tunnel and pass --tunnel-token and --tunnel-url.`);
    }
  }

  const keyPath = options.githubAppKey ?? envFileValues.HOST_GH_PRIVATE_KEY;
  if (keyPath) secrets[FLY_GH_PRIVATE_KEY_SECRET] = Buffer.from(readFile(keyPath)).toString("base64");
  // A key file or a base64 key already in the stack .env: either way the
  // Machine must write the key file and point GH_PRIVATE_KEY_PATH at it.
  if (secrets[FLY_GH_PRIVATE_KEY_SECRET]) plan.githubAppKey = true;

  if (options.tunnelToken || options.tunnelUrl || options.instanceId) {
    const tunnel = buildTunnelSetupEnv({ token: options.tunnelToken ?? "", url: options.tunnelUrl, instanceId: options.instanceId });
    plan.tunnel = { instanceId: tunnel.PROPR_INSTANCE_ID, publicUrl: tunnel.PROPR_UI_PUBLIC_API_URL };
    secrets.PROPR_UI_TUNNEL_TOKEN = tunnel.PROPR_UI_TUNNEL_TOKEN;
    // cloudflared reads its token from TUNNEL_TOKEN, keeping it off argv.
    secrets.TUNNEL_TOKEN = tunnel.PROPR_UI_TUNNEL_TOKEN;
  }

  const spritesToken = options.spritesToken ?? process.env.SPRITES_TOKEN;
  if (spritesToken) secrets.SPRITES_TOKEN = spritesToken;
  if (options.machineStopToken) {
    if (!plan.idleShutdownAfter) throw new Error("--machine-stop-token cannot be used with --no-idle-shutdown");
    secrets[FLY_MACHINE_STOP_TOKEN_SECRET] = options.machineStopToken.trim();
  }
  if (options.agentFlyToken) secrets.PROPR_FLY_API_TOKEN = options.agentFlyToken;
  return { secrets, notes };
}

function readEnvFile(options: DeployFlyOptions, rootDir: string): { path?: string; values: Record<string, string> } {
  if (options.envFile === false) return { values: {} };
  const path = options.envFile ? resolve(options.envFile) : join(rootDir, ".env");
  if (!existsSync(path)) {
    if (options.envFile) throw new Error(`env file not found: ${path}`);
    return { values: {} };
  }
  return { path, values: parseDotenv(readFileSync(path, "utf-8")) };
}

function selectTarget(options: DeployFlyOptions, outDir: string): FlyDeployTarget {
  const backend = options.backend ?? "auto";
  if (!["auto", "flyctl", "api"].includes(backend)) throw new Error(`--backend must be auto, flyctl or api (got "${backend}")`);
  const token = options.token ?? process.env.FLY_API_TOKEN ?? process.env.FLY_ACCESS_TOKEN;
  const flyctl = backend === "api" ? undefined : detectFlyctl();
  if (flyctl) {
    const env = token ? { ...process.env, FLY_API_TOKEN: token } : process.env;
    return createFlyctlTarget(new FlyctlBackend(createFlyctlRunner(flyctl, env)), outDir);
  }
  if (backend === "flyctl") throw new Error("flyctl is not installed (looked for `flyctl` and `fly` on PATH)");
  if (!token) {
    throw new Error("flyctl is not installed and no Fly token was given. Install flyctl, or pass --token (or set FLY_API_TOKEN) with a token from `fly tokens create org`.");
  }
  return createMachinesApiTarget(new FlyMachinesApi({ token }));
}

function printSummary(plan: FlyDeployPlan, browserAuth: FlyBrowserAuth): void {
  const url = flyPublicUrl(plan.app);
  console.log("");
  console.log(`Control plane: ${url}`);
  if (plan.tunnel) console.log(`Hosted UI:     https://app.propr.dev (through ${plan.tunnel.publicUrl})`);
  console.log(`Sign-in:       ${describeFlyBrowserAuth(plan, browserAuth)}`);
  console.log(`Machine:       ${vmSizeLabel(plan)}, ${plan.memoryMb} MB, ${plan.region}; volume ${plan.volumeName} (${plan.volumeSizeGb} GB)`);
  for (const line of describeFlyRootfs(plan)) console.log(line);
  console.log(`Agents:        ${AGENT_EXECUTION_RUNTIME_LABELS[plan.agentRuntime]}${isBetaAgentRuntime(plan.agentRuntime) ? " (Beta)" : ""}`);
  if (plan.idleShutdownAfter) {
    console.log(`Sleep when idle to save Fly compute: on after ${plan.idleShutdownAfter} without work.`);
    console.log("Opening the dashboard or receiving a direct GitHub webhook wakes the Machine in about 10–20 seconds.");
    console.log(`For GitHub events through ProPR Connect, see ${FLY_IDLE_SHUTDOWN_DOCS}`);
  }
  console.log("");
  console.log("Next steps:");
  console.log("  If no agent is configured yet, add and enable one in Settings → Agents before labeling an issue.");
  console.log(`  propr remote ${url}     # point this CLI at the Fly control plane`);
  console.log("  propr repo add owner/repo            # add repositories after first boot");
  console.log(`  fly logs --app ${plan.app}            # watch the first boot`);
}

/** Summary lines for a legacy plan's persistent root filesystem: its size and what it costs while stopped. */
export function describeFlyRootfs(plan: Pick<FlyDeployPlan, "legacyDocker" | "rootfsSizeGb">): string[] {
  if (!plan.legacyDocker) return [];
  const size = legacyRootfsSizeGb(plan);
  return [
    `Root fs:       ${size} GB, persistent (Docker images; SQLite and Redis stay on the volume)`,
    `Root fs cost:  ${flyRootfsMonthlyCost(size)}/month while the Machine is stopped ($${FLY_ROOTFS_PRICE_PER_GB_MONTH.toFixed(2)}/GB-month)`,
  ];
}

export interface PreparedFlyDeploy extends CollectedSecrets {
  plan: FlyDeployPlan;
  relayPlan: ReturnType<typeof planFlyRelay>;
  browserAuth: FlyBrowserAuth;
  existingSecretNames?: ReadonlySet<string>;
}

/**
 * Everything the deploy decides before enrollment or provisioning. Validates the
 * runtime, administrator, relay and sign-in configuration before provisioning.
 */
export function prepareFlyDeploy(
  options: DeployFlyOptions,
  images: Record<string, string>,
  envFileValues: Record<string, string>,
  githubToken: string | undefined,
  readFile?: (path: string) => string,
  existingSecretNames?: ReadonlySet<string>,
): PreparedFlyDeploy {
  for (const repo of options.repo ?? []) {
    if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo)) throw new Error(`Invalid --repo "${repo}"; expected owner/repo.`);
  }
  if (options.repo?.length && !options.dryRun && !githubToken) {
    throw new Error("--repo requires a GitHub token for an instance administrator. Sign in with propr login or set GH_TOKEN.");
  }
  const plan = resolveFlyDeployPlan(options, images);
  if (!envFileValues.PROPR_ADMIN_USERS?.split(",").some((login) => login.trim())) {
    throw new Error("Set PROPR_ADMIN_USERS to at least one administrator's GitHub login in the environment or stack .env.");
  }
  const { secrets, notes } = collectFlySecrets(plan, options, envFileValues, readFile);
  const relayPlan = planFlyRelay(options, secrets, {
    connect: Boolean(plan.tunnel),
    deviceSignIn: flyWantsDeviceSignIn(plan, secrets),
    githubToken,
    existingSecretNames,
  });
  const browserAuth = planFlyBrowserAuth(plan, secrets, relayPlan, existingSecretNames);
  if (browserAuth === "github") {
    notes.push(`Browser sign-in uses the stack's GitHub OAuth client; its callback URL must be ${flyOAuthCallbackUrl(plan)}.`);
  }
  if (browserAuth === "device") {
    notes.push("Browser sign-in uses GitHub device flow with the relay's GitHub App: no OAuth App or callback URL. Device Flow must be enabled on that App.");
  }
  // Fly secrets are only ever added or replaced: a PROPR_DEMO_MODE=true left
  // by an earlier deploy would keep the API in demo mode (no sign-in at all)
  // while this run reports GitHub or Connect sign-in, so switch it off explicitly.
  if (browserAuth !== "demo" && !secrets.PROPR_DEMO_MODE) secrets.PROPR_DEMO_MODE = "false";
  plan.mcp = flyDeployEnablesMcp(secrets, browserAuth);
  return { plan, secrets, notes, relayPlan, browserAuth, existingSecretNames };
}

/**
 * The secrets a dry run reports, and the intake it selects: the relay auth
 * mode and URL a real run adds, then the intake check on the result. Existing
 * secrets count by name only. An enrollment's token is unknown here, so its
 * intake is not checked.
 */
export function planFlyDryRunSecrets(
  prepared: Pick<PreparedFlyDeploy, "secrets" | "relayPlan" | "existingSecretNames">,
  generatedSecrets: Record<string, string>,
): { secrets: Record<string, string>; intake?: ReturnType<typeof selectFlyIntakeMode> } {
  const relay = plannedFlyRelaySecrets(prepared.relayPlan, prepared.secrets);
  const existing = prepared.existingSecretNames ?? new Set<string>();
  let secrets = { ...prepared.secrets, ...relay };
  if (relay?.PROPR_GH_RELAY_URL && !("PROPR_GH_RELAY_URL" in prepared.secrets)) {
    secrets = flyRelayUrlSecrets(secrets, existing);
  }
  const intake = relay ? selectFlyIntakeMode(secrets, existing) : undefined;
  Object.assign(secrets, intake?.secrets);
  for (const [name, value] of Object.entries(generatedSecrets)) {
    if (!existing.has(name) && !(name in secrets)) secrets[name] = value;
  }
  return { secrets, intake };
}

async function readFlyDryRunSecretNames(options: DeployFlyOptions, outDir: string): Promise<ReadonlySet<string> | undefined> {
  try {
    return (await readExistingFlySecretNames(selectTarget(options, outDir), options.app)) ?? new Set();
  } catch {
    console.log("Dry run: existing Fly secret names could not be checked. Using local configuration only.");
  }
}

export async function runDeployFly(options: DeployFlyOptions): Promise<void> {
  const configManager = await createConfigManager();
  const rootDir = resolveStackRoot(configManager, options.root);
  const manifest = loadLauncherManifest();
  const envFile = readEnvFile(options, rootDir);
  if (envFile.path) console.log(`Reading secrets from ${envFile.path}.`);
  const githubToken = process.env.GH_TOKEN || configManager.getGithubToken();
  const outDir = resolve(options.out ?? "propr-fly");
  const target = options.dryRun ? undefined : selectTarget(options, outDir);
  const existingSecretNames = target
    ? await readExistingFlySecretNames(target, options.app)
    : await readFlyDryRunSecretNames(options, outDir);
  const prepared = prepareFlyDeploy(options, manifest.images, {
    PROPR_ADMIN_USERS: process.env.PROPR_ADMIN_USERS ?? "",
    // Uploaded instead of a generated one; the stack .env still wins.
    SYSTEM_TASK_SECRET: process.env.SYSTEM_TASK_SECRET ?? "",
    ...envFile.values,
  }, githubToken, undefined, existingSecretNames);
  const { plan, notes, relayPlan, browserAuth } = prepared;
  console.log(`${FLY_BETA_MESSAGE}
Fly setup: ${FLY_SETUP_DOCS}
Runtime capabilities: ${RUNTIME_CAPABILITY_DOCS}
Feedback: ${FLY_BETA_FEEDBACK}`);
  const generatedSecrets = generateFlySecrets(plan);

  if (!target) {
    const { secrets: dryRunSecrets, intake } = planFlyDryRunSecrets(prepared, generatedSecrets);
    // A real run creates the Machine's stop token unless one is given or already set.
    if (plan.idleShutdownAfter && !dryRunSecrets[FLY_MACHINE_STOP_TOKEN_SECRET] && !existingSecretNames?.has(FLY_MACHINE_STOP_TOKEN_SECRET)) {
      dryRunSecrets[FLY_MACHINE_STOP_TOKEN_SECRET] = "(created on deploy)";
    }
    const secretNames = new Set([...(existingSecretNames ?? []), ...Object.keys(dryRunSecrets)]);
    const githubAppKey = plan.githubAppKey || secretNames.has(FLY_GH_PRIVATE_KEY_SECRET);
    const files = writeFlyFiles({ ...plan, githubAppKey, secretNames: [...secretNames].sort() }, outDir);
    console.log(`Dry run: wrote ${files.flyToml} and ${files.machineConfig}; no changes made on Fly.`);
    console.log(`Secrets that would be set: ${Object.keys(dryRunSecrets).sort().join(", ") || "(none)"}`);
    if (intake) console.log(intake.summary);
    if (relayPlan.kind === "enroll") console.log("Note: a real run enrolls a GitHub relay token for this Machine.");
    if (exceedsFreePlanVolumeCap(plan)) {
      console.log(`Note: the Fly Free plan caps volumes at ${FLY_FREE_PLAN_MAX_VOLUME_GB} GB; a real run checks org ${plan.org}'s plan and stops before creating anything if this ${plan.volumeSizeGb} GB volume does not fit.`);
    }
    for (const note of notes) console.log(`Note: ${note}`);
    const credentialNote = flyRuntimeCredentialNote(plan, secretNames);
    if (credentialNote) console.log(`Note: ${existingSecretNames ? "" : "If the app has no runtime token yet, follow these steps. "}${credentialNote}`);
    if (options.repo?.length) console.log(`Repositories to add after first boot: ${options.repo.join(", ")}`);
    printSummary(plan, browserAuth);
    return;
  }

  const context = { githubToken, label: `fly:${plan.app}@${hostname()}`, generatedSecrets };
  const result = await deployPreparedFly(prepared, options, target, context, (line) => console.log(line));
  for (const note of notes) console.log(`Note: ${note}`);
  printSummary({ ...plan, volumeSizeGb: result.volumeSizeGb }, browserAuth);

  if (options.repo?.length) {
    const url = flyPublicUrl(plan.app);
    const client = createApiClientWithConfig(configManager, { baseUrl: url, token: githubToken });
    await waitForFlyHealth(url);
    for (const repository of options.repo) {
      try {
        await addRepo(repository, { ifMissing: true }, client);
      } catch (error) {
        throw new Error(`Deployed successfully, but could not configure ${repository}. ${(error as Error).message}`, { cause: error });
      }
      console.log(`Repository configured: ${repository}`);
    }
  }
}

async function waitForFlyHealth(url: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  do {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (response?.ok) {
      await response.body?.cancel();
      return;
    }
    await response?.body?.cancel();
    await delay(2_000);
  } while (Date.now() < deadline);
  throw new Error(`Deployed successfully, but ${url}/health did not become ready for repository setup.`);
}

/** Enroll or complete the relay credentials, then run the deploy sequence against `target`. */
export async function deployPreparedFly(
  prepared: PreparedFlyDeploy,
  options: DeployFlyOptions,
  target: FlyDeployTarget,
  context: { githubToken?: string; label: string; generatedSecrets: Record<string, string> },
  log: (line: string) => void = () => {},
  relayDeps?: FlyRelayDeps,
): Promise<FlyDeployResult> {
  const { plan, existingSecretNames } = prepared;
  const secrets = { ...prepared.secrets };
  const relayContext = {
    connect: Boolean(plan.tunnel),
    deviceSignIn: prepared.browserAuth === "device",
    githubToken: context.githubToken,
    label: context.label,
    existingSecretNames,
  };
  const relay = await resolveFlyRelaySecrets(options, secrets, relayContext, relayDeps);
  if (relay) {
    Object.assign(secrets, relay.secrets);
    if (relay.enrollment) log(`Enrolled GitHub relay token ${relay.enrollment.tokenId} for installation ${relay.enrollment.installationId}.`);
  }
  const relaySuppliedUrl = Boolean(relay?.secrets.PROPR_GH_RELAY_URL) && !("PROPR_GH_RELAY_URL" in prepared.secrets);
  const result = await runFlyDeploy({ plan, secrets, generatedSecrets: context.generatedSecrets, existingSecretNames, relaySuppliedUrl }, target, log);
  if (relay?.enrollment && existingSecretNames?.has("PROPR_GH_RELAY_TOKEN")
    && (options.relay === true || hasFlyRelay(existingSecretNames))) {
    log(`After verifying sign-in, revoke the previous relay token for ${plan.app}. Deploy enrollments for this app have labels starting with "fly:${plan.app}@". Keep the new token ${relay.enrollment.tokenId}.`);
    log("Find the previous token ID with `propr relay list --url <previous-relay-url> --installation <previous-installation-id>`, then pass the ID and the same options to `propr relay revoke`.");
  }
  return result;
}

export function createDeployCommand(): Command {
  const deploy = new Command("deploy").description("Deploy the control plane to a cloud host");

  deploy
    .command("fly")
    .description("Run the control plane (all-in-one + Redis) on one Fly Machine")
    .requiredOption("--app <name>", "Fly app name (becomes https://<name>.fly.dev)")
    .option("--repo <owner/repo...>", "Add repositories through the API after first boot (requires an instance administrator’s GitHub token)")
    .option("--org <slug>", `Fly organization (default: ${FLY_DEFAULTS.org})`)
    .option("--region <code>", `Fly region (default: ${FLY_DEFAULTS.region})`)
    .option("--memory <mb>", `Machine memory in MB (default: ${FLY_DEFAULTS.memoryMb})`)
    .option("--cpus <n>", `Shared vCPUs (default: ${FLY_DEFAULTS.cpus})`)
    .option("--volume <name>", `Volume for SQLite and Redis (default: ${FLY_DEFAULTS.volumeName})`)
    .option("--volume-size <gb>", `Volume size in GB (default: ${FLY_DEFAULTS.volumeSizeGb}; the Fly Free plan allows at most ${FLY_FREE_PLAN_MAX_VOLUME_GB})`)
    .option("--image <ref>", "App image (default: the launcher manifest's propr/app tag)")
    .option("--agent-runtime <runtime>", "Agent runtime: sprites (default, beta), fly-machines (beta), or docker with --legacy-docker")
    .option("--sprites-token <token>", "Sprites token for agent runs (or SPRITES_TOKEN)")
    .option("--agent-fly-token <token>", "Fly token the fly-machines agent runtime uses")
    .option("--root <dir>", "Stack root whose .env supplies secrets")
    .option("--env-file <path>", "Upload secrets from this .env (default: <stack root>/.env when present)")
    .option("--no-env-file", "Do not upload a stack .env")
    .option("--github-app-key <path>", "GitHub App private key (default: HOST_GH_PRIVATE_KEY from the .env)")
    .option("--token <token>", "Fly API token (or FLY_API_TOKEN); needed without flyctl")
    .option("--backend <kind>", "auto (flyctl when installed), flyctl, or api", "auto")
    .option("--out <dir>", "Where to write fly.toml and the machine config (default: ./propr-fly)")
    .option("--tunnel-token <token>", "Connector token from ProPR Connect (enables the hosted UI tunnel)")
    .option("--tunnel-url <url>", "Public proxy URL from ProPR Connect, e.g. https://t-<id>.propr.dev")
    .option("--instance-id <id>", "Instance id from ProPR Connect (derives the proxy URL)")
    .option("--relay", "Enroll a GitHub relay token for the Machine (default: when no relay token is configured and either Connect is on or there is no GitHub App)")
    .option("--no-relay", "Do not enroll a GitHub relay token")
    .option("--relay-url <url>", "Relay base URL (default: the hosted relay)")
    .option("--installation <id>", "GitHub App installation id for relay enrollment")
    .option("--idle-shutdown [after]", `Sleep when idle to save Fly compute (1m to 24h, default: ${FLY_DEFAULTS.idleShutdownAfter})`)
    .option("--no-idle-shutdown", "Keep the Machine running when idle")
    .option("--machine-stop-token <token>", "App-scoped Fly token for idle shutdown (created by flyctl by default, required for --backend api)")
    .option("--legacy-docker", "Run a Docker daemon in the Machine for Docker agents (default 2 GB, at least 1 GB; images on a persistent root filesystem)")
    .option("--rootfs-size <gb>", `With --legacy-docker: persistent root filesystem for Docker images, in GB (default: ${LEGACY_DOCKER_DEFAULT_ROOTFS_GB}, minimum ${LEGACY_DOCKER_MIN_ROOTFS_GB})`)
    .option("--dry-run", "Write fly.toml and the machine config, print the plan, change nothing")
    .option("--update", "Only update the running Machine's image to the latest build on --channel (no env file or redeploy)")
    .option("--channel <channel>", "With --update: stable (default, releases) or dev (the latest nightly main build)")
    .option("--version <version>", "With --update: a release such as 0.9.5, or a dev build such as dev-<full commit sha>")
    .option("--yes", "With --update: confirm a development build without prompting")
    .addHelpText("after", `
The control plane and Redis run in one Machine; SQLite and Redis persist on a
volume. Default size: shared-cpu-1x, 1 GB (about $6.70/month always on in
iad, plus $0.15/GB-month of volume). --legacy-docker adds a persistent root
filesystem for Docker images (20 GB: $3.00/month while stopped) and keeps
the 1 GB volume, so it fits the Fly Free plan's 5 GB volume cap. Agents run on Sprites by default.

By default the Machine stops after 15 minutes without work. Opening the
dashboard or receiving a direct GitHub webhook wakes it in about 10–20 seconds.
Polling the dashboard keeps it awake. Pass --no-idle-shutdown to keep it running.
For GitHub events through ProPR Connect, see
${FLY_IDLE_SHUTDOWN_DOCS}

Set PROPR_ADMIN_USERS to the GitHub logins of your instance administrators.
Browsers sign in through ProPR Connect (--tunnel-token and --tunnel-url) or a
GitHub OAuth client in the stack .env (GH_OAUTH_CLIENT_ID and
GH_OAUTH_CLIENT_SECRET, callback https://<app>.fly.dev/api/auth/github/callback).
Without either the command stops before creating anything on Fly.

Examples:
  $ propr deploy fly --app my-propr \\
      --tunnel-token <token> --tunnel-url https://t-<id>.propr.dev
  $ propr deploy fly --app my-propr   # GitHub OAuth client in the .env
  $ propr deploy fly --app my-propr --tunnel-token <token> --tunnel-url https://t-<id>.propr.dev --dry-run
  $ propr deploy fly --app my-propr --update --channel dev   # latest nightly main build
  $ propr deploy fly --app my-propr --update --version dev-<full sha>

--update moves the running Machine only. Dev builds are pinned by digest
(propr/app:dev-<sha>@sha256:...) and allowed only when they contain the running
commit; returning to Stable needs a release that contains the running dev build.
`)
    .action(async (options: DeployFlyOptions) => {
      try {
        if (options.update) await runDeployFlyUpdate(options);
        else if (options.channel || options.version || options.yes) throw new Error("--channel, --version and --yes need --update");
        else await runDeployFly(options);
      } catch (error) {
        console.error(`Error ${options.update ? "updating" : "deploying to"} Fly: ${(error as Error).message}`);
        process.exit(1);
      }
    });

  return deploy;
}
