/**
 * The committed `fly.toml` files a Fly dashboard launch ("Launch an App → From
 * GitHub", #3827) reads. Rendered from the same builders as `propr deploy fly`
 * (flyMachineConfig.ts), so the env, health check, volume, CPU and
 * stop settings cannot drift; a test pins the committed files to this output.
 * Regenerate them with `npx tsx packages/cli/scripts/render-fly-launch-toml.ts`.
 *
 * The root fly.toml pulls the released app image. The nested config builds
 * the production app from the checkout. For source builds, flyctl resolves
 * the Dockerfile from the config directory and builds with the repo root
 * as its context.
 *
 * Differences from the CLI layout, all forced by the dashboard flow:
 *
 * - ONE container. A dashboard deploy cannot list the Fly secrets each
 *   container of a multi-container Machine receives, so Redis runs inside the
 *   app container (scripts/fly-launch-entrypoint.sh) with the CLI's flags.
 *   The process exiting then stops the Machine, so an idle stop needs no
 *   Machines API token (PROPR_FLY_EXIT_STOPS_MACHINE).
 * - No secrets and no account-specific values. The app name, organization and
 *   region come from the dashboard; the env derived from the app name
 *   (public URL, OAuth callback, instance id, MCP defaults) is derived at boot
 *   from FLY_APP_NAME, and the secrets the CLI generates are generated on first
 *   boot and kept on the volume (src/flyLaunch/).
 * - Settings the setup wizard chooses (agent runtime, idle shutdown) are not
 *   in [env]: a value here would read as an operator override and win.
 * - A smaller Machine than the CLI's: 512 MB plus 512 MB of swap, so a 24/7
 *   instance stays within the Free Plan's $5 credit (about $3.20 a month, versus
 *   about $5.70 at 1 GB). Measured on the full stack (ProPR + Valkey, MCP on):
 *   ~380 MB boot peak, ~280 MB idle, ~300 MB under HTTP load capped at 512 MB.
 *   The swap absorbs clone and indexing spikes instead of an OOM kill;
 *   `fly scale memory 1024` raises it. `propr deploy fly` keeps FLY_DEFAULTS.
 * - Restart on failure only. Idle shutdown is on by default in the wizard.
 *   The exit 0 after an idle stop leaves the Machine stopped for the Fly
 *   proxy to start again.
 */

import { FLY_EXIT_STOPS_MACHINE_ENV, FLY_LAUNCH_ENV } from "@propr/shared";
import {
  buildAppEnv,
  buildHttpService,
  buildRunnerService,
  restartPolicy,
  FLY_API_PORT,
  FLY_DATA_PATH,
  FLY_DEFAULTS,
  FLY_RUNNER_PORT,
  vmSizeLabel,
  type FlyDeployPlan,
  type JsonObject,
} from "./flyMachineConfig.js";

export const FLY_LAUNCH_DOCKERFILE = "docker/Dockerfile.app.prod";
export const FLY_LAUNCH_ENTRYPOINT = "scripts/fly-launch-entrypoint.sh";
/** Repository-relative path of the build-from-source config. */
export const FLY_LAUNCH_SOURCE_CONFIG = "deploy/fly/source/fly.toml";

/** Launch-config Machine memory and swap (MB); `propr deploy fly` keeps FLY_DEFAULTS.memoryMb. */
export const FLY_LAUNCH_MEMORY_MB = 512;
export const FLY_LAUNCH_SWAP_SIZE_MB = 512;

export const FLY_LAUNCH_CONFIG_PATHS = ["fly.toml", FLY_LAUNCH_SOURCE_CONFIG] as const;

/** `[build] dockerfile` is relative to the config's directory in flyctl; the context stays the repo root. */
export function flyLaunchDockerfileFrom(configPath: string): string {
  const depth = configPath.split("/").length - 1;
  return `${"../".repeat(depth)}${FLY_LAUNCH_DOCKERFILE}`;
}

export const FLY_LAUNCH_PROCESS_COMMAND = `sh ${FLY_LAUNCH_ENTRYPOINT}`;

/**
 * buildAppEnv keys a dashboard launch leaves out of fly.toml: derived from the
 * app name at boot (src/flyLaunch/launchEnv.ts) or chosen by the wizard.
 */
export const FLY_LAUNCH_BOOT_ENV_KEYS: readonly string[] = [
  "API_PUBLIC_URL", "FRONTEND_URL", "GH_OAUTH_CALLBACK_URL", "PROPR_INSTANCE_ID",
  "MCP_ENABLED", "MCP_PUBLIC_ORIGIN", "MCP_INSTANCE_ID",
  "PROPR_AGENT_RUNTIME", "PROPR_SPRITES_MAX", "WORKER_CONCURRENCY", "SPRITES_CLIENT_SIGNALS", "PROPR_IDLE_SHUTDOWN", "PROPR_IDLE_SHUTDOWN_AFTER",
];

/**
 * The CLI plan a dashboard launch matches: defaults, own GitHub App key off (it
 * lives on the volume), and the smaller launch memory (no effect on the env).
 */
export function flyLaunchPlan(): FlyDeployPlan {
  return {
    app: "propr", org: FLY_DEFAULTS.org, region: FLY_DEFAULTS.region, images: { app: "", redis: "", cloudflared: "" },
    cpuKind: FLY_DEFAULTS.cpuKind, cpus: FLY_DEFAULTS.cpus, memoryMb: FLY_LAUNCH_MEMORY_MB,
    volumeName: FLY_DEFAULTS.volumeName, volumeSizeGb: FLY_DEFAULTS.volumeSizeGb,
    agentRuntime: "sprites", legacyDocker: false, githubAppKey: false, mcp: true,
  };
}

/** The static [env] of the launch fly.toml. */
export function flyLaunchEnv(): Record<string, string> {
  const env = buildAppEnv(flyLaunchPlan());
  for (const key of FLY_LAUNCH_BOOT_ENV_KEYS) delete env[key];
  env[FLY_LAUNCH_ENV] = "1";
  env[FLY_EXIT_STOPS_MACHINE_ENV] = "1";
  return env;
}

const toml = (value: unknown): string => JSON.stringify(value);

export function renderFlyLaunchToml(configPath: string, version: string): string {
  const fromSource = configPath === FLY_LAUNCH_SOURCE_CONFIG;
  const plan = { ...flyLaunchPlan(), idleShutdownAfter: FLY_DEFAULTS.idleShutdownAfter };
  const service = buildHttpService(plan);
  const runnerService = buildRunnerService();
  const [check] = service.checks as JsonObject[];
  const env = flyLaunchEnv();
  const lines = [
    "# Fly dashboard launch: Launch an App -> From GitHub (see docs/docs/tutorials/setup-fly.md).",
    fromSource
      ? "# Builds the production app image from this checkout."
      : "# Pulls the released app image from Docker Hub.",
    "# Generated by packages/cli/src/commands/deploy/flyLaunchToml.ts from the same builders as",
    "# `propr deploy fly`; regenerate with `npx tsx packages/cli/scripts/render-fly-launch-toml.ts`.",
    "# No secrets and no account-specific values: the dashboard picks the app name,",
    "# organization and region, and the instance generates its secrets on first boot.",
    "",
    "# allInOne drains on SIGTERM; give it time to finish acks and close SQLite.",
    "kill_signal = \"SIGTERM\"",
    "kill_timeout = \"60s\"",
    "# Headroom for clone and indexing spikes on the 512 MB Machine, instead of an OOM kill.",
    `swap_size_mb = ${FLY_LAUNCH_SWAP_SIZE_MB}`,
    "",
    "[build]",
    fromSource
      ? `  dockerfile = ${toml(flyLaunchDockerfileFrom(configPath))}`
      : `  image = ${toml(`docker.io/propr/app:${version}`)}`,
    "",
    "[processes]",
    "  # ProPR and Redis in one container (secrets reach it without a per-container list).",
    `  app = ${toml(FLY_LAUNCH_PROCESS_COMMAND)}`,
    "",
    "[env]",
    ...Object.keys(env).sort().map((key) => `  ${key} = ${toml(env[key])}`),
    "",
    "[[mounts]]",
    `  source = ${toml(plan.volumeName)}`,
    `  destination = ${toml(FLY_DATA_PATH)}`,
    `  initial_size = ${toml(`${plan.volumeSizeGb}gb`)}`,
    "",
    "[http_service]",
    `  internal_port = ${FLY_API_PORT}`,
    "  force_https = true",
    "  # Fly proxy autostop is traffic-based and would stop the Machine during an",
    "  # agent run that has no HTTP traffic, so it stays off. ProPR's own idle",
    "  # shutdown (on by default in the setup wizard) exits the Machine when idle.",
    "  # Any request (UI, API, MCP, webhook) starts the stopped Machine again.",
    `  auto_stop_machines = ${toml(service.autostop)}`,
    `  auto_start_machines = ${toml(service.autostart)}`,
    `  min_machines_running = ${service.min_machines_running}`,
    "  processes = [\"app\"]",
    "",
    "[[http_service.checks]]",
    `  method = ${toml(check.method)}`,
    `  path = ${toml(check.path)}`,
    `  interval = ${toml(check.interval)}`,
    `  timeout = ${toml(check.timeout)}`,
    `  grace_period = ${toml(check.grace_period)}`,
    "",
    "# Dial-out runners join the public URL on port 8443. This port never starts a",
    "# stopped Machine, so a runner retrying while the instance sleeps does not wake it.",
    "[[services]]",
    `  protocol = ${toml(runnerService.protocol)}`,
    `  internal_port = ${FLY_API_PORT}`,
    `  auto_stop_machines = ${toml(runnerService.autostop)}`,
    `  auto_start_machines = ${toml(runnerService.autostart)}`,
    "  processes = [\"app\"]",
    "",
    "  [[services.ports]]",
    `    port = ${FLY_RUNNER_PORT}`,
    "    handlers = [\"tls\", \"http\"]",
    "",
    "[[restart]]",
    "  # Only an idle stop exits 0; leave the Machine stopped then, restart anything else.",
    `  policy = ${toml(restartPolicy(plan))}`,
    "  retries = 10",
    "",
    "[[vm]]",
    "  # Free Plan friendly. For large repositories or heavy indexing:",
    "  # `fly scale memory 1024` (or the dashboard's Scaling page).",
    `  size = ${toml(vmSizeLabel(plan))}`,
    `  memory = ${toml(`${plan.memoryMb}mb`)}`,
    "",
  ];
  return lines.join("\n");
}
