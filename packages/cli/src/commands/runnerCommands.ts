/**
 * `propr runner run`: the long-lived runner process. It manages Docker on
 * this machine and executes runs for one ProPR instance over a runner
 * channel (see `@propr/shared` `runnerProtocol`). The `stdio` transport
 * carries the protocol over this process's stdin and stdout, so an instance
 * can start the runner as a child process (directly or through `ssh`).
 */
import { Command, InvalidArgumentError } from "commander";
import { homedir, hostname } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  RUNNER_JOIN_TOKEN_ENV, RUNNER_JOIN_URL_ENV,
  DEFAULT_RUNNER_GRACE_MS,
  DEFAULT_RUNNER_SPOOL_CAP_BYTES,
  type RunnerSideChannel,
} from "@propr/shared";
import type { RunnerExecutionBackend } from "../runner/backend.js";
import { requireEphemeralLauncher } from "../runner/processBackend.js";
import { DockerRunnerBackend } from "../runner/dockerBackend.js";
import { attachToSupervisor, openAttachEndpoint, type AttachEndpoint } from "../runner/attach.js";
import { ProprRunner, RunnerRefusedError, StateDirInUseError, runnerIdentityKey } from "../runner/runner.js";
import { createStreamRunnerChannel } from "../runner/stdioChannel.js";
import { parsePositiveInteger } from "../utils/positiveInteger.js";
import { readRunnerConfig, runnerConfigDir } from "../runner/joinConfig.js";
import { addDialOutRunnerCommands, joinInstance, loadJoinedRunner, type RunnerDialOutDependencies } from "./runnerDialOutCommands.js";

const IDLE_CHECK_MS = 1_000;

// Standalone runner bundling deliberately has no dependency on the operator
// command utilities. Use the same nonblank rule for its explicit identities.
function parseRunnerIdentifier(value: string): string {
  if (!value.trim()) throw new InvalidArgumentError("Identifier must not be empty or whitespace-only.");
  return value;
}

export interface RunnerProcessOptions {
  runnerId: string;
  instanceHash?: string;
  stateDir: string;
  spoolCapBytes: number;
  graceMs: number;
  backend: RunnerExecutionBackend;
  channel: RunnerSideChannel;
  log: (line: string) => void;
  /** Receives the runner once it has started (tests drive it). */
  onRunner?: (runner: ProprRunner) => void;
  sampleIntervalMs?: number;
  leaseCheckMs?: number;
}

/** How long a replacement waits between attempts to reach (or succeed) the process owning its state directory. */
const ATTACH_RETRY_MS = 200;
const ATTACH_ATTEMPTS = 25;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Runs one runner process: reaps and adopts its containers, connects over
 * the channel, and keeps enforcing leases after the channel closes until no
 * run remains, so an orphaned run is still stopped and removed on its own.
 *
 * While it supervises, the process accepts a replacement connection on its
 * attach endpoint (see `runner/attach.ts`): a second `propr runner run` for
 * the same state directory, started while this one still owns it, relays its
 * channel here, so the instance can reconnect within the grace window,
 * resume output and renew its leases. The process stays up while a
 * connection is open.
 */
export async function runRunnerProcess(options: RunnerProcessOptions): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let runner: ProprRunner;
    try {
      runner = new ProprRunner({
        runnerId: options.runnerId,
        ...(options.instanceHash ? { instanceHash: options.instanceHash } : {}),
        stateDir: options.stateDir,
        backend: options.backend,
        spoolCapBytes: options.spoolCapBytes,
        graceMs: options.graceMs,
        log: options.log,
        ...(options.sampleIntervalMs !== undefined ? { sampleIntervalMs: options.sampleIntervalMs } : {}),
        ...(options.leaseCheckMs !== undefined ? { leaseCheckMs: options.leaseCheckMs } : {}),
      });
    } catch (error) {
      // Another live process of this identity owns the directory: the connection is handed to it.
      if (!(error instanceof StateDirInUseError)) throw error;
      const outcome = await attachToSupervisor(options.stateDir, options.channel);
      if (outcome === "relayed") {
        options.log(`Runner ${options.runnerId}: connection relayed to the runner process supervising ${options.stateDir}`);
        return;
      }
      if (options.channel.closed) throw new Error("Channel closed before the runner connected");
      // The owner is not answering: it is exiting (and releasing the directory), or it predates attaching.
      if (attempt >= ATTACH_ATTEMPTS) throw error;
      await sleep(ATTACH_RETRY_MS);
      continue;
    }
    return superviseRunner(runner, options);
  }
}

async function superviseRunner(runner: ProprRunner, options: RunnerProcessOptions): Promise<void> {
  // Subscribed before startup awaits anything: a channel closing meanwhile notifies only the listeners it has.
  const closed = new Promise<void>((resolve) => {
    options.channel.onClose(() => resolve());
    if (options.channel.closed) resolve();
  });
  try {
    await runner.start();
  } catch (error) {
    // Nothing was discovered or adopted: the state directory is released for the next attempt.
    await runner.shutdown();
    throw error;
  }
  options.onRunner?.(runner);
  let reattached = false;
  const accept = (channel: RunnerSideChannel) => {
    options.log(`Runner ${options.runnerId}: a replacement connection attached`);
    runner.connect(channel).then(
      () => { reattached = true; options.log(`Runner ${options.runnerId} reconnected`); },
      (error: unknown) => options.log(`Attached connection failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  const openEndpoint = async (): Promise<AttachEndpoint | undefined> => {
    try {
      return await openAttachEndpoint(options.stateDir, accept);
    } catch (error) {
      // Without the endpoint the runner still serves this connection; only reattaching is lost.
      options.log(`Could not open the attach endpoint: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  let endpoint = await openEndpoint();
  let connectError: unknown;
  try {
    await runner.connect(options.channel);
    options.log(`Runner ${options.runnerId} connected`);
    await closed;
  } catch (error) {
    // A failed handshake (refused, or the channel closed first) does not abandon adopted runs:
    // their leases are still enforced below before the process gives up.
    connectError = error;
  }
  if (runner.hasOutstandingWork) {
    options.log(`${connectError ? "Connection failed" : "Channel closed"}; enforcing leases until ${runner.activeRunIds.length} run(s) end`
      + ` and ${runner.pendingCleanups.length + runner.pendingReaps.length} owed removal(s) succeed`);
  }
  // Runs, starts still settling, owed container removals and an attached connection all keep the runner supervising.
  const busy = () => runner.hasOutstandingWork || runner.connectionOpen;
  for (;;) {
    while (busy()) await sleep(IDLE_CHECK_MS);
    // Stops accepting at once; a connection accepted before that is attached already and keeps the process up.
    endpoint?.close();
    endpoint = undefined;
    if (!busy()) break;
    endpoint = await openEndpoint();
  }
  await runner.shutdown();
  if (connectError !== undefined && !reattached) throw connectError;
}

export interface RunnerCommandDependencies extends Omit<RunnerDialOutDependencies, "createBackend" | "onRunner" | "log" | "sampleIntervalMs" | "leaseCheckMs"> {
  createBackend?: () => RunnerExecutionBackend;
  createChannel?: (transport: string) => RunnerSideChannel;
  onRunner?: (runner: ProprRunner) => void;
  log?: (line: string) => void;
  sampleIntervalMs?: number;
  leaseCheckMs?: number;
}

/**
 * The default state directory of a runner identity: one per runner id and
 * instance, since a runner deletes run state it finds no container for and
 * never sees another instance's containers.
 */
export function defaultRunnerStateDir(runnerId: string, instanceHash?: string): string {
  return join(homedir(), ".propr", "runner", runnerId, runnerIdentityKey({ runnerId, ...(instanceHash ? { instanceHash } : {}) }));
}

function defaultRunnerId(): string {
  const id = hostname().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 63);
  return id || "runner";
}

export function createRunnerCommand(dependencies: RunnerCommandDependencies = {}): Command {
  const runner = new Command("runner").description("Run agent runs for a ProPR instance on this machine");
  const environment = dependencies.environment ?? process.env;
  const parseRunOptions = (options: { spoolCapMib: string; graceSeconds: string }) => ({
    spoolCapBytes: parsePositiveInteger(options.spoolCapMib, "--spool-cap-mib") * 1024 * 1024,
    graceMs: parsePositiveInteger(options.graceSeconds, "--grace-seconds") * 1000,
  });

  runner
    .command("run")
    .description("Start the runner with Docker or inside a disposable agent image")
    .option("--ephemeral", "Join with PROPR_RUNNER_URL and PROPR_RUNNER_TOKEN and run once inside the agent image as root")
    .option("--runner-id <id>", "Runner id (labels this runner's containers)", parseRunnerIdentifier, defaultRunnerId())
    .option("--instance <hash>", "Hash of the instance this runner serves", parseRunnerIdentifier)
    .option("--state-dir <dir>", "Directory for spools and leases, one per runner id and instance (default: ~/.propr/runner/<runner-id>/<identity-key>)")
    .option("--spool-cap-mib <n>", "Per-run spool cap in MiB", String(DEFAULT_RUNNER_SPOOL_CAP_BYTES / (1024 * 1024)))
    .option("--grace-seconds <n>", "How long runs survive a dropped connection", String(DEFAULT_RUNNER_GRACE_MS / 1000))
    .option("--transport <transport>", "Channel transport: stdio, websocket, or auto (websocket once joined, else stdio)", "auto")
    .option("--config-dir <dir>", "Joined runner config directory, for the websocket transport (default: $PROPR_RUNNER_HOME or ~/.propr/runner)")
    .option("--refused-exit-code <n>", "Websocket transport: exit code when the instance refuses this runner (default 78; the launchd agent uses 0)")
    .addHelpText("after", `
For a disposable Linux job, provision a runner of kind ephemeral. Start the
agent image as uid 0 with PROPR_RUNNER_EPHEMERAL=1, PROPR_RUNNER_URL and
PROPR_RUNNER_TOKEN. The image invokes this command with --ephemeral. The
job service must discard the container on exit. Set PROPR_RUNNER_SERVICE_ALLOWLIST=1
in both runner settings and the job only when the service enforces the allowlist.

The websocket transport dials out to the instance this machine joined with
\`propr runner join\`, using the stored key: no token is needed. The runner id
and instance come from the join; --runner-id and --instance are ignored.

The stdio transport carries one JSON protocol message per line on stdin and
stdout; logs go to stderr. Runs execute in Docker (Docker Engine on Linux,
Docker Desktop or another Linux-container engine on macOS).

After its channel closes the runner keeps supervising its runs until they
end. Starting \`propr runner run\` again with the same runner id, instance and
state directory meanwhile reconnects to it: the new process relays its
channel to the supervising one, so runs that survived the grace window are
resumed rather than refused.
`)
    .action(async (options: {
      runnerId: string; instance?: string; stateDir?: string; spoolCapMib: string; graceSeconds: string; transport: string; configDir?: string;
      refusedExitCode?: string; ephemeral?: boolean;
    }) => {
      if (options.ephemeral) {
        if (!["auto", "websocket"].includes(options.transport) || options.configDir || options.stateDir) throw new Error("--ephemeral requires websocket and private temporary state");
        requireEphemeralLauncher();
        const dir = mkdtempSync("/root/propr-runner-");
        try {
          const { config, key } = await joinInstance({
            configDir: dir, ephemeral: true, instanceUrl: environment[RUNNER_JOIN_URL_ENV], token: environment[RUNNER_JOIN_TOKEN_ENV],
            fetchImpl: dependencies.fetchImpl, log: dependencies.log ?? (line => process.stderr.write(line + "\n")),
          });
          delete environment[RUNNER_JOIN_TOKEN_ENV];
          await dialOut.startJoined(dir, config, key, options);
        } finally { rmSync(dir, { recursive: true, force: true }); }
        return;
      }
      const configDir = resolve(options.configDir ?? runnerConfigDir(environment));
      const transport = options.transport === "auto"
        ? (!dependencies.createChannel && readRunnerConfig(configDir) ? "websocket" : "stdio")
        : options.transport;
      if (transport === "websocket") {
        const { config, key } = loadJoinedRunner(configDir);
        await dialOut.startJoined(configDir, config, key, options);
        return;
      }
      if (transport !== "stdio" && !dependencies.createChannel) {
        throw new Error(`Unsupported runner transport: ${transport} (supported: stdio, websocket)`);
      }
      const log = dependencies.log ?? ((line: string) => process.stderr.write(`[propr runner] ${line}\n`));
      const channel = dependencies.createChannel?.(transport) ?? createStreamRunnerChannel(process.stdin, process.stdout);
      try {
        await runRunnerProcess({
          runnerId: options.runnerId,
          ...(options.instance ? { instanceHash: options.instance } : {}),
          stateDir: options.stateDir ?? defaultRunnerStateDir(options.runnerId, options.instance),
          ...parseRunOptions(options),
          backend: dependencies.createBackend?.() ?? new DockerRunnerBackend(),
          channel,
          log,
          ...(dependencies.onRunner ? { onRunner: dependencies.onRunner } : {}),
          ...(dependencies.sampleIntervalMs !== undefined ? { sampleIntervalMs: dependencies.sampleIntervalMs } : {}),
          ...(dependencies.leaseCheckMs !== undefined ? { leaseCheckMs: dependencies.leaseCheckMs } : {}),
        });
      } catch (error) {
        if (error instanceof RunnerRefusedError) throw new Error(`The instance refused this runner: ${error.message}`);
        throw error;
      }
    });

  const dialOut = addDialOutRunnerCommands(runner, {
    ...dependencies,
    environment,
    parseRunOptions,
    defaultBackend: () => new DockerRunnerBackend(),
  });

  return runner;
}
