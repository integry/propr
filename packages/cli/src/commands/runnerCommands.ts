/**
 * `propr runner run`: the long-lived runner process. It manages Docker on
 * this machine and executes runs for one ProPR instance over a runner
 * channel (see `@propr/shared` `runnerProtocol`). The `stdio` transport
 * carries the protocol over this process's stdin and stdout, so an instance
 * can start the runner as a child process (directly or through `ssh`).
 */
import { Command } from "commander";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RUNNER_GRACE_MS,
  DEFAULT_RUNNER_SPOOL_CAP_BYTES,
  type RunnerSideChannel,
} from "@propr/shared";
import type { RunnerExecutionBackend } from "../runner/backend.js";
import { DockerRunnerBackend } from "../runner/dockerBackend.js";
import { ProprRunner, RunnerRefusedError, runnerIdentityKey } from "../runner/runner.js";
import { createStreamRunnerChannel } from "../runner/stdioChannel.js";
import { parsePositiveInteger } from "../utils/positiveInteger.js";

const IDLE_CHECK_MS = 1_000;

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

/**
 * Runs one runner process: reaps and adopts its containers, connects over
 * the channel, and keeps enforcing leases after the channel closes until no
 * run remains, so an orphaned run is still stopped and removed on its own.
 */
export async function runRunnerProcess(options: RunnerProcessOptions): Promise<void> {
  const runner = new ProprRunner({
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
  // Runs, starts still settling and owed container removals all keep the runner supervising.
  while (runner.hasOutstandingWork) await new Promise(resolve => setTimeout(resolve, IDLE_CHECK_MS));
  await runner.shutdown();
  if (connectError !== undefined) throw connectError;
}

export interface RunnerCommandDependencies {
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
  const runner = new Command("runner").description("Run agent runs for a ProPR instance on this machine's Docker");

  runner
    .command("run")
    .description("Start the runner process (manages Docker here; speaks the runner protocol over the transport)")
    .option("--runner-id <id>", "Runner id (labels this runner's containers)", defaultRunnerId())
    .option("--instance <hash>", "Hash of the instance this runner serves")
    .option("--state-dir <dir>", "Directory for spools and leases, one per runner id and instance (default: ~/.propr/runner/<runner-id>/<identity-key>)")
    .option("--spool-cap-mib <n>", "Per-run spool cap in MiB", String(DEFAULT_RUNNER_SPOOL_CAP_BYTES / (1024 * 1024)))
    .option("--grace-seconds <n>", "How long runs survive a dropped connection", String(DEFAULT_RUNNER_GRACE_MS / 1000))
    .option("--transport <transport>", "Channel transport: stdio", "stdio")
    .addHelpText("after", `
The stdio transport carries one JSON protocol message per line on stdin and
stdout; logs go to stderr. Runs execute in Docker (Docker Engine on Linux,
Docker Desktop or another Linux-container engine on macOS).
`)
    .action(async (options: {
      runnerId: string; instance?: string; stateDir?: string; spoolCapMib: string; graceSeconds: string; transport: string;
    }) => {
      if (options.transport !== "stdio" && !dependencies.createChannel) {
        throw new Error(`Unsupported runner transport: ${options.transport} (supported: stdio)`);
      }
      const log = dependencies.log ?? ((line: string) => process.stderr.write(`[propr runner] ${line}\n`));
      const channel = dependencies.createChannel?.(options.transport) ?? createStreamRunnerChannel(process.stdin, process.stdout);
      try {
        await runRunnerProcess({
          runnerId: options.runnerId,
          ...(options.instance ? { instanceHash: options.instance } : {}),
          stateDir: options.stateDir ?? defaultRunnerStateDir(options.runnerId, options.instance),
          spoolCapBytes: parsePositiveInteger(options.spoolCapMib, "--spool-cap-mib") * 1024 * 1024,
          graceMs: parsePositiveInteger(options.graceSeconds, "--grace-seconds") * 1000,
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

  return runner;
}
