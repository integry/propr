/**
 * The dial-out runner commands: `propr runner join` enrols this machine with
 * an instance and connects out to it; `propr runner run --transport websocket`
 * (the default once joined) reconnects with the stored key, with no token;
 * `propr runner status` reports the stored identity and the live connection;
 * `propr runner install` writes a service definition that starts it at boot.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { probeRestrictedNetwork } from "../runner/egress.js";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Command } from "commander";
import {
  AGENT_RUNNER_ID_PATTERN, DEFAULT_RUNNER_GRACE_MS, DEFAULT_RUNNER_SPOOL_CAP_BYTES, RUNNER_AGENT_IMAGE_PLATFORM, RUNNER_ENROLMENT_TOKEN_PREFIX, RUNNER_JOIN_TOKEN_ENV, RUNNER_JOIN_URL_ENV,
  type RemoteRunnerEnrolmentResult, type RunnerImageProbe,
} from "@propr/shared";
import { ProcessRunnerBackend } from "../runner/processBackend.js";
import { DockerDaemonUnavailableError } from "../runner/dockerBackend.js";
import type { RunnerExecutionBackend } from "../runner/backend.js";
import { DialOutConnector, DialOutRefusedError, type DialOutOptions, type DialOutStatus } from "../runner/dialOut.js";
import {
  RUNNER_CONFIG_VERSION,
  ephemeralRunnerKey,
  fingerprint,
  instanceHashFromHostKey,
  loadOrCreateRunnerKey,
  normalizeInstanceUrl,
  opensshPrivateKeyText,
  pinnedHostKeyBlob,
  readRunnerConfig,
  runnerConfigDir,
  runnerConfigPath,
  runnerKeyPath,
  runnerStatusPath,
  writePrivateFile,
  writeRunnerConfig,
  writeRunnerKey,
  type RunnerJoinConfig,
  type RunnerKey,
} from "../runner/joinConfig.js";
import { ProprRunner, RunnerRefusedError, StateDirInUseError, runnerIdentityKey } from "../runner/runner.js";
import { RUNNER_REFUSED_EXIT_CODE, lookupServiceAccount, runnerServiceDefinition, servicePath, writeServiceFile, type ServiceAccount } from "../runner/serviceInstall.js";
import { createOwnedStreamRunnerChannel } from "../runner/stdioChannel.js";
import { probeAgentImage } from "../runner/runtimeImages.js";

export interface DialOutRunnerOptions {
  config: RunnerJoinConfig;
  key: RunnerKey;
  stateDir: string;
  spoolCapBytes: number;
  graceMs: number;
  backend: RunnerExecutionBackend;
  log: (line: string) => void;
  /** Where the live connection status is written for `propr runner status`. */
  statusPath?: string;
  onRunner?: (runner: ProprRunner) => void;
  onConnector?: (connector: DialOutConnector) => void;
  /** Overrides for the connector (tests shorten timings). */
  dialOut?: Partial<DialOutOptions>;
  sampleIntervalMs?: number;
  leaseCheckMs?: number;
  /** Stop on SIGINT and SIGTERM (default true). */
  handleSignals?: boolean;
  /** Override the Docker startup delay (tests supply an immediate wait). */
  waitBeforeDockerRetry?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  /** How often a refused runner checks whether its last runs were removed (default 1s). */
  drainCheckMs?: number;
}

/** The state directory of a joined runner: under its config directory, one per runner id and instance. */
export function dialOutStateDir(configDir: string, config: RunnerJoinConfig): string {
  return join(configDir, config.runnerId, runnerIdentityKey({ runnerId: config.runnerId, instanceHash: config.instanceHash }));
}

function writeStatus(path: string | undefined, config: RunnerJoinConfig, status: DialOutStatus): void {
  if (!path) return;
  try {
    writePrivateFile(path, `${JSON.stringify({ pid: process.pid, runnerId: config.runnerId, instanceUrl: config.instanceUrl, ...status }, null, 2)}\n`);
  } catch {
    // Status is informational; a full disk must not stop the runner.
  }
}

async function startWithDockerRetry(runner: ProprRunner, options: DialOutRunnerOptions, signal: AbortSignal): Promise<boolean> {
  const wait = options.waitBeforeDockerRetry ?? ((ms, abort) => sleep(ms, undefined, { signal: abort }));
  let delay = 5_000;
  let failures = 0;
  let since = 0;
  while (!signal.aborted) {
    try {
      await runner.start();
      if (!signal.aborted) return true;
      break;
    } catch (error) {
      if (signal.aborted) break;
      if (!(error instanceof DockerDaemonUnavailableError)) throw error;
      const now = Date.now();
      if (failures++ === 0) since = now;
      options.log(`${error.message} Retrying in ${delay / 1_000}s.`);
      writeStatus(options.statusPath, options.config, { state: "waiting", since, failures, nextAttemptAt: now + delay, lastError: error.message });
      await wait(delay, signal).catch((cause: unknown) => { if (!signal.aborted) throw cause; });
      delay = Math.min(delay * 2, 30_000);
    }
  }
  if (failures) writeStatus(options.statusPath, options.config, { state: "stopped", since: Date.now(), failures });
  return false;
}

/**
 * Runs a joined runner: supervises its runs in Docker and keeps a dial-out
 * session to the instance, reconnecting with backoff. Every protocol
 * connection the instance opens through the session attaches to the runner
 * (a newer one replaces an older one), so a worker reattaches after an API
 * restart, a dropped network or the machine sleeping; runs whose lease lapsed
 * meanwhile were removed by the runner and are reported when it reconnects.
 */
export async function runDialOutRunner(options: DialOutRunnerOptions): Promise<void> {
  const { config, log } = options;
  let runner: ProprRunner;
  try {
    runner = new ProprRunner({
      runnerId: config.runnerId,
      restrictedNetwork: config.restrictedNetwork === true,
      instanceHash: config.instanceHash,
      stateDir: options.stateDir,
      backend: options.backend,
      spoolCapBytes: options.spoolCapBytes,
      graceMs: options.graceMs,
      log,
      ...(options.sampleIntervalMs !== undefined ? { sampleIntervalMs: options.sampleIntervalMs } : {}),
      ...(options.leaseCheckMs !== undefined ? { leaseCheckMs: options.leaseCheckMs } : {}),
    });
  } catch (error) {
    if (error instanceof StateDirInUseError) {
      throw new Error(`Another runner process already serves runner ${config.runnerId} from ${options.stateDir}`);
    }
    throw error;
  }
  const startup = new AbortController();
  const stopStarting = () => startup.abort();
  if (options.handleSignals !== false) {
    process.on("SIGINT", stopStarting);
    process.on("SIGTERM", stopStarting);
  }
  let started: boolean;
  try {
    started = await startWithDockerRetry(runner, options, startup.signal);
  } catch (error) {
    await runner.shutdown();
    throw error;
  } finally {
    process.off("SIGINT", stopStarting);
    process.off("SIGTERM", stopStarting);
  }
  if (!started) {
    await runner.shutdown();
    return;
  }
  options.onRunner?.(runner);
  const connector = new DialOutConnector({
    instanceUrl: config.instanceUrl,
    runnerId: config.runnerId,
    privateKey: opensshPrivateKeyText(options.key.privateKey),
    hostKeyBlob: pinnedHostKeyBlob(config.hostKey),
    onChannel: (stream) => {
      // Closing the channel (a newer connection replaces it) ends the forwarded stream, so its worker sees the close.
      const channel = createOwnedStreamRunnerChannel(stream);
      runner.connect(channel).then(
        () => log(`The instance attached (${runner.activeRunIds.length} run(s) in flight)`),
        (error: unknown) => {
          if (error instanceof RunnerRefusedError) log(`The instance refused this runner: ${error.message}`);
          else log(`Protocol connection failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    },
    onProbeChannel: (stream) => runner.serveProbe(createOwnedStreamRunnerChannel(stream)),
    // An ephemeral provider machine is already exclusively leased for its one run.
    ...(!options.backend.createProcess ? { onLoginChannel: stream => {
      void runner.connectLogin(createOwnedStreamRunnerChannel(stream)).catch(error => log(`Login channel ended: ${error instanceof Error ? error.message : String(error)}`));
    } } : {}),
    log,
    onStatus: status => writeStatus(options.statusPath, config, status),
    ...options.dialOut,
  });
  options.onConnector?.(connector);
  let stopRequested = false;
  let wakeDrain: (() => void) | undefined;
  const stop = () => {
    stopRequested = true;
    connector.stop();
    wakeDrain?.();
  };
  if (options.handleSignals !== false) {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
  // Keep the connection alive after exit for replay and collection. Removal
  // (or a self-reap) ends the session once the response had a chance to drain.
  const completion = options.backend.createProcess ? setInterval(() => {
    if (runner.ephemeralComplete) stop();
  }, options.drainCheckMs ?? 1000) : undefined;
  try {
    try {
      await connector.run();
    } catch (error) {
      // A refused runner is not restarted, so no successor would enforce the leases of its runs:
      // it keeps supervising them until they lapse and are removed, then exits.
      if (error instanceof DialOutRefusedError && runner.hasOutstandingWork && !stopRequested) {
        log(`Refused by the instance; supervising ${runner.activeRunIds.length} run(s) until their leases lapse and they are removed`);
        const checkMs = options.drainCheckMs ?? 1_000;
        while (runner.hasOutstandingWork && !stopRequested) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(done, checkMs);
            function done() { clearTimeout(timer); wakeDrain = undefined; resolve(); }
            wakeDrain = done;
          });
        }
      }
      throw error;
    }
  } finally {
    clearInterval(completion);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await runner.shutdown();
  }
}

export interface RunnerDialOutDependencies {
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  /** Standard output of the commands (status, install). */
  out?: (line: string) => void;
  log?: (line: string) => void;
  createBackend?: () => RunnerExecutionBackend;
  onRunner?: (runner: ProprRunner) => void;
  onConnector?: (connector: DialOutConnector) => void;
  dialOut?: Partial<DialOutOptions>;
  sampleIntervalMs?: number;
  leaseCheckMs?: number;
  handleSignals?: boolean;
  waitBeforeDockerRetry?: DialOutRunnerOptions["waitBeforeDockerRetry"];
  /** The program a service starts (`node <cli entry>`); defaults to this process's. */
  serviceCommand?: string[];
  /** Looks up the account a system unit runs as (`--user`); defaults to the system's user database. */
  lookupAccount?: (name: string) => ServiceAccount;
  /** The account running the command; defaults to this process's. */
  currentUser?: string;
}

/** Exchanges the one-time enrolment token and the runner's public key for its identity and the instance host key. */
export async function enrolRunner(
  instanceUrl: string,
  token: string,
  publicKeyPem: string,
  fetchImpl: typeof fetch = fetch,
  ephemeral = false,
): Promise<RemoteRunnerEnrolmentResult> {
  let response: Response;
  try {
    response = await fetchImpl(`${instanceUrl}/api/runners/enrol`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ token, publicKey: publicKeyPem, ...(ephemeral ? { ephemeral } : {}) }),
    });
  } catch (error) {
    throw new Error(`Could not reach ${instanceUrl}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json().catch(() => ({})) as Partial<RemoteRunnerEnrolmentResult> & { error?: string };
  if (!response.ok) throw new Error(`Enrolment refused (HTTP ${response.status}): ${body.error ?? response.statusText}`);
  if (ephemeral && !body.ephemeral) throw new Error("Instance did not bind the enrolment to one ephemeral run");
  if (typeof body.runnerId !== "string" || typeof body.hostKey !== "string") {
    throw new Error("The instance answered the enrolment without a runner id and host key");
  }
  return {
    ...(ephemeral ? { ephemeral: true } : {}),
    runnerId: body.runnerId, hostKey: body.hostKey, hostKeyFingerprint: body.hostKeyFingerprint ?? fingerprint(body.hostKey),
    ...(typeof body.agentImage === "string" && body.agentImage ? { agentImage: body.agentImage } : {}),
  };
}

/**
 * The enrolment probe: starts the agent image the instance named with a
 * trivial command. A runner whose engine cannot start it (an arm64 host
 * without amd64 emulation) is refused with how to enable emulation; one that
 * runs it under emulation is accepted and told its runs are slower.
 */
export async function probeJoinedAgentImage(
  image: string, probe: (image: string) => Promise<RunnerImageProbe>, log: (line: string) => void,
): Promise<RunnerImageProbe> {
  log(`Checking that this machine runs the agent image ${image} (${RUNNER_AGENT_IMAGE_PLATFORM})...`);
  let result: RunnerImageProbe;
  try {
    result = await probe(image);
  } catch (error) {
    throw new Error(`Runner refused: ${error instanceof Error ? error.message : String(error)} Running propr runner join again repeats the check.`);
  }
  if (result.execution === "emulated") {
    log(`The agent image runs under emulation on this ${result.engineArchitecture} Docker engine: runs are accepted, and slower than on an amd64 host.`);
  } else {
    log("The agent image runs natively on this Docker engine.");
  }
  return result;
}

/** The runner an enrolment token was issued for (`prre_<runner id>.<secret>`), or null. */
function enrolmentTokenRunnerId(token: string): string | null {
  if (!token.startsWith(RUNNER_ENROLMENT_TOKEN_PREFIX)) return null;
  const body = token.slice(RUNNER_ENROLMENT_TOKEN_PREFIX.length);
  const separator = body.indexOf(".");
  const runnerId = separator > 0 ? body.slice(0, separator) : "";
  return AGENT_RUNNER_ID_PATTERN.test(runnerId) ? runnerId : null;
}

/**
 * Enrols this machine on first use, or returns the stored identity when it
 * already joined the same instance. A token is needed only for the first join;
 * a token passed later enrols the machine again (see `reenrol`).
 */
export async function joinInstance(input: {
  configDir: string;
  ephemeral?: boolean;
  instanceUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  log: (line: string) => void;
  /** Runs the enrolment probe of the agent image the instance names (skipped when absent). */
  probe?: (image: string) => Promise<RunnerImageProbe>;
  probeNetwork?: (image: string) => Promise<boolean>;
}): Promise<{ config: RunnerJoinConfig; key: RunnerKey; enrolled: boolean; probe?: RunnerImageProbe }> {
  async function checkNetwork(config: RunnerJoinConfig) {
    if (!input.probeNetwork) return;
    config.restrictedNetwork = !!config.agentImage && await input.probeNetwork(config.agentImage).catch(() => false);
    writeRunnerConfig(input.configDir, config);
    input.log(config.restrictedNetwork ? "Restricted network enforced through the egress proxy." : "Restricted network unavailable. Restricted runs will be refused.");
  }
  /**
   * A token passed to a machine that already joined is a new enrolment: typically the old
   * runner was revoked or removed and the operator added the machine again. Enrol with a fresh
   * key first and replace the stored identity only once the instance accepts the token, so a
   * stale or already-used token (for example one left in PROPR_RUNNER_TOKEN) keeps a working identity.
   */
  async function reenrol(existing: RunnerJoinConfig, token: string) {
    const named = enrolmentTokenRunnerId(token);
    const key = ephemeralRunnerKey();
    let result: Awaited<ReturnType<typeof enrolRunner>>;
    try {
      result = await enrolRunner(existing.instanceUrl, token, key.publicKeyPem, input.fetchImpl);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (named === null || named === existing.runnerId) {
        input.log(`Already joined ${existing.instanceUrl} as runner ${existing.runnerId}; the token was not accepted (${reason}), so this identity is kept.`);
        return null;
      }
      throw new Error(`Could not enrol this machine as runner ${named}: ${reason}. Its stored identity (runner ${existing.runnerId}) is unchanged.`);
    }
    const archive = join(input.configDir, "replaced", `${existing.runnerId}-${Date.now()}`);
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    for (const path of [runnerConfigPath(input.configDir), runnerKeyPath(input.configDir)]) {
      if (existsSync(path)) renameSync(path, join(archive, basename(path)));
    }
    writeRunnerKey(input.configDir, key);
    const config: RunnerJoinConfig = {
      version: RUNNER_CONFIG_VERSION,
      instanceUrl: existing.instanceUrl,
      runnerId: result.runnerId,
      hostKey: result.hostKey,
      hostKeyFingerprint: result.hostKeyFingerprint,
      instanceHash: instanceHashFromHostKey(result.hostKeyFingerprint),
      publicKeyFingerprint: key.fingerprint,
      enrolledAt: new Date().toISOString(),
      ...(result.agentImage ? { agentImage: result.agentImage } : {}),
    };
    writeRunnerConfig(input.configDir, config);
    input.log(`Enrolled as runner ${config.runnerId}, replacing runner ${existing.runnerId} (its identity was moved to ${archive}); pinned instance host key ${config.hostKeyFingerprint}`);
    const probe = result.agentImage && input.probe ? await probeJoinedAgentImage(result.agentImage, input.probe, input.log) : undefined;
    await checkNetwork(config);
    return { config, key, enrolled: true, ...(probe ? { probe } : {}) };
  }
  const existing = readRunnerConfig(input.configDir);
  if (input.ephemeral && existing) throw new Error("Ephemeral enrolment requires fresh state");
  const instanceUrl = input.instanceUrl ? normalizeInstanceUrl(input.instanceUrl) : undefined;
  if (existing) {
    if (instanceUrl && instanceUrl !== existing.instanceUrl) {
      throw new Error(`This runner already joined ${existing.instanceUrl}. Use another --config-dir (or PROPR_RUNNER_HOME) to join ${instanceUrl}, or remove ${runnerConfigPath(input.configDir)} to leave.`);
    }
    if (input.token) {
      const replaced = await reenrol(existing, input.token);
      if (replaced) return replaced;
    }
    const { key } = loadJoinedRunner(input.configDir);
    const probe = existing.agentImage && input.probe ? await probeJoinedAgentImage(existing.agentImage, input.probe, input.log) : undefined;
    await checkNetwork(existing);
    return { config: existing, key, enrolled: false, ...(probe ? { probe } : {}) };
  }
  if (!instanceUrl) throw new Error(`The instance URL is required to join: pass it as an argument or set ${RUNNER_JOIN_URL_ENV}`);
  if (!input.token) throw new Error(`An enrolment token is required to join: pass --token or set ${RUNNER_JOIN_TOKEN_ENV}`);
  const key = input.ephemeral ? ephemeralRunnerKey() : loadOrCreateRunnerKey(input.configDir);
  const result = await enrolRunner(instanceUrl, input.token, key.publicKeyPem, input.fetchImpl, input.ephemeral);
  const config: RunnerJoinConfig = {
    version: RUNNER_CONFIG_VERSION,
    instanceUrl,
    runnerId: result.runnerId,
    hostKey: result.hostKey,
    hostKeyFingerprint: result.hostKeyFingerprint,
    instanceHash: instanceHashFromHostKey(result.hostKeyFingerprint),
    publicKeyFingerprint: key.fingerprint,
    enrolledAt: new Date().toISOString(),
    ...(result.agentImage ? { agentImage: result.agentImage } : {}),
  };
  if (!input.ephemeral) writeRunnerConfig(input.configDir, config);
  input.log(`Enrolled as runner ${config.runnerId}; pinned instance host key ${config.hostKeyFingerprint}`);
  // The identity is kept even when the probe refuses the runner: joining again after enabling emulation re-runs it.
  const probe = result.agentImage && input.probe ? await probeJoinedAgentImage(result.agentImage, input.probe, input.log) : undefined;
  await checkNetwork(config);
  return { config, key, enrolled: true, ...(probe ? { probe } : {}) };
}

function processAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RunnerStatusReport {
  joined: boolean;
  configDir: string;
  instanceUrl?: string;
  runnerId?: string;
  publicKeyFingerprint?: string;
  hostKeyFingerprint?: string;
  enrolledAt?: string;
  restrictedNetwork?: boolean;
  process: { running: boolean; pid?: number };
  connection?: DialOutStatus;
}

export function readRunnerStatus(configDir: string): RunnerStatusReport {
  const config = readRunnerConfig(configDir);
  if (!config) return { joined: false, configDir, process: { running: false } };
  let live: (DialOutStatus & { pid?: number }) | undefined;
  const statusPath = runnerStatusPath(configDir);
  if (existsSync(statusPath)) {
    try { live = JSON.parse(readFileSync(statusPath, "utf8")) as DialOutStatus & { pid?: number }; } catch { live = undefined; }
  }
  const running = processAlive(live?.pid) && live?.state !== "stopped" && live?.state !== "refused";
  return {
    joined: true,
    configDir,
    instanceUrl: config.instanceUrl,
    runnerId: config.runnerId,
    publicKeyFingerprint: config.publicKeyFingerprint,
    hostKeyFingerprint: config.hostKeyFingerprint,
    enrolledAt: config.enrolledAt,
    restrictedNetwork: config.restrictedNetwork === true,
    process: { running, ...(live?.pid ? { pid: live.pid } : {}) },
    ...(live ? { connection: { state: live.state, since: live.since, failures: live.failures, ...(live.nextAttemptAt ? { nextAttemptAt: live.nextAttemptAt } : {}), ...(live.lastError ? { lastError: live.lastError } : {}) } } : {}),
  };
}

function describeStatus(report: RunnerStatusReport): string[] {
  if (!report.joined) return [`Not joined (config directory ${report.configDir}). Run \`propr runner join <instance-url> --token <token>\`.`];
  const lines = [
    `Runner:       ${report.runnerId}`,
    `Instance:     ${report.instanceUrl}`,
    `Runner key:   ${report.publicKeyFingerprint}`,
    `Instance key: ${report.hostKeyFingerprint} (pinned)`,
    `Enrolled:     ${report.enrolledAt}`,
    `Restricted network: ${report.restrictedNetwork ? "egress-proxy-socket" : "unsupported"}`,
  ];
  if (!report.process.running) {
    lines.push(`Process:      not running${report.connection?.state === "refused" ? ` (refused: ${report.connection.lastError ?? "by the instance"})` : ""}`);
    return lines;
  }
  const connection = report.connection;
  const since = connection ? new Date(connection.since).toISOString() : "";
  lines.push(`Process:      running (pid ${report.process.pid})`);
  if (connection?.state === "connected") lines.push(`Connection:   connected since ${since}`);
  else if (connection) {
    lines.push(`Connection:   ${connection.state} since ${since}${connection.nextAttemptAt ? `, next attempt ${new Date(connection.nextAttemptAt).toISOString()}` : ""}`);
    if (connection.lastError) lines.push(`Last error:   ${connection.lastError}`);
  }
  return lines;
}

export interface JoinedRunOptions {
  ephemeral?: boolean;
  spoolCapMib: string;
  graceSeconds: string;
  stateDir?: string;
  /** The exit code when the instance refuses the runner (default 78). */
  refusedExitCode?: string;
}

function parseRefusedExitCode(value: string | undefined): number {
  if (value === undefined) return RUNNER_REFUSED_EXIT_CODE;
  const code = Number(value);
  if (!Number.isInteger(code) || code < 0 || code > 255) throw new Error(`--refused-exit-code must be an exit code from 0 to 255, not ${value}`);
  return code;
}

export function addDialOutRunnerCommands(runner: Command, dependencies: RunnerDialOutDependencies & {
  parseRunOptions: (options: { spoolCapMib: string; graceSeconds: string }) => { spoolCapBytes: number; graceMs: number };
  defaultBackend: () => RunnerExecutionBackend;
}): { startJoined: (configDir: string, config: RunnerJoinConfig, key: RunnerKey, options: JoinedRunOptions) => Promise<void> } {
  const environment = dependencies.environment ?? process.env;
  const log = dependencies.log ?? ((line: string) => process.stderr.write(`[propr runner] ${line}\n`));
  const out = dependencies.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const configDirOf = (option?: string) => resolve(option ?? runnerConfigDir(environment));

  const startJoined = async (configDir: string, config: RunnerJoinConfig, key: RunnerKey, options: JoinedRunOptions) => {
    const limits = dependencies.parseRunOptions(options);
    const refusedExitCode = parseRefusedExitCode(options.refusedExitCode);
    try {
      await runDialOutRunner({
        config,
        key,
        stateDir: options.stateDir ?? dialOutStateDir(configDir, config),
        ...limits,
        backend: options.ephemeral ? new ProcessRunnerBackend(environment.PROPR_RUNNER_SERVICE_ALLOWLIST === "1")
          : dependencies.createBackend?.() ?? dependencies.defaultBackend(),
        log,
        statusPath: runnerStatusPath(configDir),
        ...(dependencies.onRunner ? { onRunner: dependencies.onRunner } : {}),
        ...(dependencies.onConnector ? { onConnector: dependencies.onConnector } : {}),
        ...(dependencies.dialOut ? { dialOut: dependencies.dialOut } : {}),
        ...(dependencies.sampleIntervalMs !== undefined ? { sampleIntervalMs: dependencies.sampleIntervalMs } : {}),
        ...(dependencies.leaseCheckMs !== undefined ? { leaseCheckMs: dependencies.leaseCheckMs } : {}),
        ...(dependencies.handleSignals !== undefined ? { handleSignals: dependencies.handleSignals } : {}),
        ...(dependencies.waitBeforeDockerRetry ? { waitBeforeDockerRetry: dependencies.waitBeforeDockerRetry } : {}),
      });
    } catch (error) {
      if (!(error instanceof DialOutRefusedError)) throw error;
      // A refused runner exits 78, which its systemd unit does not restart (its launchd agent passes 0).
      log(`Stopped: ${error.message}`);
      process.exitCode = refusedExitCode;
    }
  };

  runner
    .command("join")
    .description("Enrol this machine with an instance (first use) and connect out to it")
    .argument("[instance-url]", `Instance URL the runner dials (public API URL or hosted UI tunnel); default: $${RUNNER_JOIN_URL_ENV}`)
    .option("--token <token>", `One-time enrolment token from Settings or the admin API; default: $${RUNNER_JOIN_TOKEN_ENV}`)
    .option("--config-dir <dir>", "Where the runner key and identity are stored (default: $PROPR_RUNNER_HOME or ~/.propr/runner)")
    .option("--state-dir <dir>", "Directory for spools and leases (default: under the config directory)")
    .option("--spool-cap-mib <n>", "Per-run spool cap in MiB", String(DEFAULT_RUNNER_SPOOL_CAP_BYTES / (1024 * 1024)))
    .option("--grace-seconds <n>", "How long runs survive a dropped connection", String(DEFAULT_RUNNER_GRACE_MS / 1000))
    .option("--no-connect", "Enrol and store the identity, but do not connect")
    .addHelpText("after", `
On first use the runner generates an Ed25519 key (stored with owner-only
permissions), presents the one-time token with its public key, and pins the
instance host key it receives. Later starts (\`propr runner join\` again, or
\`propr runner run\`) need no token.

The runner opens only outbound connections: a WebSocket to
<instance-url>/api/runners/connect carrying an SSH session. Nothing listens on
this machine. It reconnects with backoff after the instance restarts and
after this machine sleeps.

For a boot script or container entrypoint, set ${RUNNER_JOIN_URL_ENV} and
${RUNNER_JOIN_TOKEN_ENV} instead of passing arguments.
`)
    .action(async (urlArgument: string | undefined, options: {
      token?: string; configDir?: string; stateDir?: string; spoolCapMib: string; graceSeconds: string; connect: boolean;
    }) => {
      const configDir = configDirOf(options.configDir);
      const instanceUrl = urlArgument ?? (environment[RUNNER_JOIN_URL_ENV]?.trim() || undefined);
      const token = options.token ?? (environment[RUNNER_JOIN_TOKEN_ENV]?.trim() || undefined);
      const { config, key } = await joinInstance({
        configDir, ...(instanceUrl ? { instanceUrl } : {}), ...(token ? { token } : {}),
        ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}), log,
        probeNetwork: image => probeRestrictedNetwork(dependencies.createBackend?.() ?? dependencies.defaultBackend(), image),
        probe: image => probeAgentImage(dependencies.createBackend?.() ?? dependencies.defaultBackend(), image,
          { onProgress: line => log(`pull ${image}: ${line}`) }),
      });
      if (!options.connect) return;
      await startJoined(configDir, config, key, options);
    });

  runner
    .command("status")
    .description("Show this machine's runner identity and whether it is connected")
    .option("--config-dir <dir>", "Runner config directory (default: $PROPR_RUNNER_HOME or ~/.propr/runner)")
    .option("-j, --json", "Print the status as JSON")
    .action((options: { configDir?: string; json?: boolean }) => {
      const report = readRunnerStatus(configDirOf(options.configDir));
      if (options.json) out(JSON.stringify(report, null, 2));
      else for (const line of describeStatus(report)) out(line);
    });

  runner
    .command("install")
    .description("Write a service definition that starts the joined runner at boot (systemd on Linux, a launchd user agent on macOS)")
    .option("--config-dir <dir>", "Runner config directory (default: $PROPR_RUNNER_HOME or ~/.propr/runner)")
    .option("--system", "Linux: write a system unit to /etc/systemd/system (needs root) instead of a user unit")
    .option("--user <name>", "Linux system unit: the account the runner runs as (default: the current user); its home and ~/.propr/runner are used")
    .option("--output <path>", "Write the definition here instead of the default location")
    .option("--print", "Print the definition instead of writing it")
    .action((options: { configDir?: string; system?: boolean; user?: string; output?: string; print?: boolean }) => {
      // A system unit for another account (`sudo propr runner install --system --user bob`) runs with that account's
      // home and runner config, never the invoking (root) account's, whose environment the command sees.
      const account = options.system && options.user && options.user !== (dependencies.currentUser ?? userInfo().username)
        ? (dependencies.lookupAccount ?? lookupServiceAccount)(options.user) : undefined;
      const configDir = account && !options.configDir ? join(account.home, ".propr", "runner") : configDirOf(options.configDir);
      const config = readRunnerConfig(configDir);
      const joinAs = account ? `sudo -u ${account.name} propr runner join` : "propr runner join";
      if (!config) throw new Error(`This machine has not joined an instance (config directory ${configDir}); run \`${joinAs}\` first.`);
      if (account && statSync(configDir).uid !== account.uid) {
        throw new Error(`The runner config ${configDir} is not owned by ${account.name}, so its service could not use it; join as that account (\`${joinAs}\`) or pass --config-dir of a joined config it owns.`);
      }
      const platform = dependencies.platform ?? process.platform;
      const command = dependencies.serviceCommand ?? [process.execPath, resolve(process.argv[1] ?? "propr")];
      const definition = runnerServiceDefinition({
        platform,
        command: [...command, "runner", "run", "--transport", "websocket"],
        environment: {
          PROPR_RUNNER_HOME: configDir,
          HOME: account?.home ?? environment.HOME ?? homedir(),
          PATH: servicePath(platform, environment.PATH),
        },
        ...(options.system ? { system: true } : {}),
        ...(options.user ? { user: options.user } : {}),
        ...(options.output ? { path: resolve(options.output) } : {}),
        ...(environment.HOME ? { home: environment.HOME } : {}),
      });
      if (options.print) {
        out(definition.content);
        return;
      }
      // Not the owner-only writer: the parent is a shared service directory whose permissions stay as they are.
      writeServiceFile(definition.path, definition.content);
      out(`Wrote ${definition.path}`);
      out("Start it now and at every boot with:");
      for (const line of definition.activate) out(`  ${line}`);
    });

  return { startJoined };
}

/** Loads a joined runner for `propr runner run --transport websocket`. */
export function loadJoinedRunner(configDir: string): { config: RunnerJoinConfig; key: RunnerKey } {
  const config = readRunnerConfig(configDir);
  if (!config) throw new Error(`This machine has not joined an instance (config directory ${configDir}); run \`propr runner join <instance-url> --token <token>\` first.`);
  if (!existsSync(runnerKeyPath(configDir))) {
    throw new Error(`The runner key ${runnerKeyPath(configDir)} is missing; remove ${runnerConfigPath(configDir)} and join again with a new token.`);
  }
  const key = loadOrCreateRunnerKey(configDir);
  if (key.fingerprint !== config.publicKeyFingerprint) {
    throw new Error(`The runner key in ${runnerKeyPath(configDir)} is not the key enrolled as ${config.runnerId}; restore it, or remove ${runnerConfigPath(configDir)} and join again with a new token.`);
  }
  return { config, key };
}
