/**
 * Operator subcommands of `propr runner`: `list`, `add`, `token`, `set`,
 * `limit`, `rate`, `enable`, `disable`, `revoke` and `release`. Unlike `run`, `join`, `status` and
 * `install`, which drive the runner process on this machine, these talk to
 * the instance API (`/api/admin/runners`) like the other CLI commands, and
 * need an instance administrator, as Settings > Runners does.
 *
 * Kept apart from `runnerCommands.ts`, which the agent image bundles on its
 * own: the CLI entry adds them with `addRunnerAdminCommands`.
 */

import { Command } from "commander";
import { identifierArgument, parseIdentifier } from "../utils/identifierArguments.js";
import { AGENT_RUNNER_ID_PATTERN, isBuiltInAgentRunnerId, type AgentRunnerRate, type RunnerMachine, type RunnerStatus } from "@propr/shared";
import { createApiClient, type ApiClient } from "../api/client.js";
import { ApiError } from "../api/errors.js";
import {
  addProviderRunner, addRemoteRunner, getRunnersStatus, releaseRunnerRuns, revokeRunner, rotateRunnerEnrolmentToken, setProviderRunnerSettings, setRunnerEnabled,
  setRunnerLimit, setRunnerRate,
  type AddProviderRunnerRequest, type AddRemoteRunnerRequest, type ProviderRunnerSettingsRequest,
} from "../api/runners.js";
import { printOutput } from "../utils/index.js";
import { presentApiError } from "../utils/apiErrorPresentation.js";

const FORBIDDEN = "Error: Access denied. Managing runners needs an instance administrator.";

/** Injected in tests; the configured API client and an interactive prompt otherwise. */
export interface RunnerAdminDeps {
  client?: ApiClient;
  confirm?: (message: string) => Promise<boolean>;
  now?: () => number;
}

/** A usage mistake caught before any request. */
class RunnerUsageError extends Error {}

const dash = "—";

export const RUNNER_LIST_HEADERS = [
  "Runner", "Kind", "OS/Arch", "Connection", "Last seen", "Limit (inf/op/eff)", "Running", "Waiting", "Rate", "Packages", "Health",
];

/** `45s`, `12m`, `3h 5m`, `2d 3h`. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${Number(value.toPrecision(2))}`;
  return `$${value.toFixed(2)}`;
}

const count = (value: number | null): string => value === null ? dash : String(value);

function osArch(runner: RunnerStatus): string {
  if (!runner.os && !runner.arch) return dash;
  return `${runner.os ?? "?"}/${runner.arch ?? "?"}${runner.emulated ? " (emulated)" : ""}`;
}

function lastSeen(runner: RunnerStatus, now: number): string {
  if (!runner.lastSeenAt) return dash;
  const at = Date.parse(runner.lastSeenAt);
  if (Number.isNaN(at)) return runner.lastSeenAt;
  return `${formatDuration((now - at) / 1000)} ago`;
}

/** The rate's parts, for a rate whose hourly price depends on measured usage. */
export function describeRate(rate: AgentRunnerRate): string {
  const parts: string[] = [];
  if (rate.perHourUsd !== undefined) parts.push(`${formatUsd(rate.perHourUsd)}/h`);
  if (rate.perCpuSecondUsd !== undefined) parts.push(`${formatUsd(rate.perCpuSecondUsd)}/cpu-s`);
  if (rate.perGiBHourUsd !== undefined) parts.push(`${formatUsd(rate.perGiBHourUsd)}/GiB-h`);
  if (rate.monthlyUsd !== undefined) parts.push(`${formatUsd(rate.monthlyUsd)}/mo`);
  if (rate.billedWhileIdle !== undefined) parts.push(rate.billedWhileIdle ? "billed idle" : "not billed idle");
  return parts.join(" + ") || "none";
}

function rateCell(runner: RunnerStatus): string {
  if (runner.rateSource === "none" && !runner.rate) return `${dash} (none)`;
  const price = runner.hourlyUsd !== null ? `${formatUsd(runner.hourlyUsd)}/h` : runner.rate ? describeRate(runner.rate) : dash;
  return `${price} (${runner.rateSource})`;
}

function packagesCell(runner: RunnerStatus): string {
  const packages = runner.packages;
  if (!packages) return dash;
  return packages.activePackages.length ? `${packages.status} (${packages.activePackages.length})` : packages.status;
}

function healthCell(runner: RunnerStatus): string {
  return runner.health === "ok" ? "ok" : `[!!] ${runner.health}`;
}

/** One table row per runner. */
export function formatRunnerRow(runner: RunnerStatus, now = Date.now()): string[] {
  const { limits } = runner;
  return [
    runner.id, runner.kind, osArch(runner), runner.connection, lastSeen(runner, now),
    `${count(limits.inferred)}/${count(limits.operator)}/${count(limits.effective)}`,
    runner.connection === "revoked" && runner.running > 0 ? `${runner.running} held` : String(runner.running), String(runner.waiting), rateCell(runner), packagesCell(runner), healthCell(runner),
  ];
}

/** The indented line of one machine of a provider-backed runner. */
export function formatMachineLine(machine: RunnerMachine): string {
  const name = machine.machineId ?? machine.provisioningId;
  const cost = machine.costUsd === null ? "cost unknown" : `cost ${formatUsd(machine.costUsd)}`;
  const runner = machine.runnerId ? `  runner ${machine.runnerId}` : "";
  const error = machine.lastError ? `  error: ${machine.lastError}` : "";
  const outdated = machine.outdated ? "  (old settings: retired once its runs end)" : "";
  return `    machine ${name}  ${machine.state}${outdated}  age ${formatDuration(machine.ageSeconds)}  ${cost}${runner}${error}`;
}

function pad(headers: string[], rows: string[][]): (row: string[]) => string {
  const widths = headers.map((_, column) => Math.max(...[headers, ...rows].map(row => row[column].length)));
  return row => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd();
}

function timeEvidence(label: string, value: string | null | undefined, now: number): string {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? `${label} ${formatDuration((now - at) / 1000)} ago (${value}).` : `${label}: time unknown.`;
}

/** The runner table, with each provider-backed runner's machines indented under its row. */
export function formatRunnerTable(runners: RunnerStatus[], now = Date.now()): string[] {
  const rows = runners.map(runner => formatRunnerRow(runner, now));
  const line = pad(RUNNER_LIST_HEADERS, rows);
  const lines = [line(RUNNER_LIST_HEADERS)];
  runners.forEach((runner, index) => {
    lines.push(line(rows[index]));
    if (runner.enrolment && runner.enrolment.runnerId !== runner.id) lines.push(`    enrolled machine: ${runner.enrolment.runnerId}`);
    if (runner.connection === "revoked" && runner.running > 0) {
      const revoked = runner.enrolment?.revokedAt;
      const held = runner.oldestHeldSince;
      lines.push(`    ${timeEvidence("Revoked", revoked, now)} The machine cannot reconnect to confirm cleanup.`);
      lines.push(`    ${timeEvidence("Oldest slot acquired", held, now)} Slot counts do not confirm a live run.`);
    }
    if (runner.provider) {
      const { provider } = runner;
      const live = runner.machines.filter(machine => machine.state !== "destroyed").length;
      lines.push(`    provider ${provider.plugin}/${provider.provider}: ${live} of ${provider.maxMachines} machine(s), ${provider.minWarm} warm, ${provider.runsPerMachine} run(s) per machine`);
      for (const machine of runner.machines) lines.push(formatMachineLine(machine));
    }
  });
  return lines;
}

function reportError(error: unknown, id?: string, action = "managing runners"): void {
  if (error instanceof RunnerUsageError) {
    console.error(`Error: ${error.message}`);
    return;
  }
  if (id !== undefined && error instanceof ApiError && error.status === 404) {
    console.error(`Error: No runner ${id}. Run 'propr runner list' to see the runners of this ProPR.`);
    return;
  }
  presentApiError(error, { forbiddenMessage: FORBIDDEN, fallbackMessage: message => `Error ${action}: ${message}` });
}

/** Run `propr runner list`. Resolves to the exit code. */
export async function runRunnerList(options: { json?: boolean }, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const status = await getRunnersStatus({ client: deps.client });
    if (printOutput(status, options.json ?? false)) return 0;
    if (!status.runners.length) console.log("This ProPR has no runners.");
    else for (const line of formatRunnerTable(status.runners, deps.now?.() ?? Date.now())) console.log(line);
    return 0;
  } catch (error) {
    reportError(error, undefined, "reading runners");
    return 1;
  }
}

function parseInteger(value: string, flag: string, min: number): number {
  if (!/^\d+$/.test(value.trim())) throw new RunnerUsageError(`${flag} must be an integer of at least ${min}, got '${value}'`);
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min) throw new RunnerUsageError(`${flag} must be an integer of at least ${min}, got '${value}'`);
  return parsed;
}

function parseUsd(value: string, flag: string): number {
  const parsed = value.trim() === "" ? NaN : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new RunnerUsageError(`${flag} must be a non-negative number of US dollars, got '${value}'`);
  return parsed;
}

/** A provider setting value: `true`/`false` and numbers are coerced, anything else stays a string. */
export function coerceSettingValue(value: string): string | number | boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value.trim() !== "" && /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return value;
}

/** `--setting key=value` pairs to the provider settings object. */
export function parseSettings(pairs: string[]): Record<string, string | number | boolean> {
  const settings: Record<string, string | number | boolean> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new RunnerUsageError(`--setting must be key=value, got '${pair}'`);
    settings[pair.slice(0, at).trim()] = coerceSettingValue(pair.slice(at + 1));
  }
  return settings;
}

export interface RunnerAddOptions {
  id?: string;
  label?: string[];
  expiresIn?: string;
  ssh?: string;
  provider?: string;
  maxMachines?: string;
  minWarm?: string;
  runsPerMachine?: string;
  idleSeconds?: string;
  joinTimeoutSeconds?: string;
  limit?: string;
  setting?: string[];
  json?: boolean;
}

const PROVIDER_ONLY = ["maxMachines", "minWarm", "runsPerMachine", "idleSeconds", "joinTimeoutSeconds", "limit", "setting"] as const;
const REMOTE_ONLY = ["label", "expiresIn", "ssh"] as const;
const FLAG: Record<string, string> = {
  maxMachines: "--max-machines", minWarm: "--min-warm", runsPerMachine: "--runs-per-machine", idleSeconds: "--idle-seconds",
  joinTimeoutSeconds: "--join-timeout-seconds", limit: "--limit", setting: "--setting", label: "--label", expiresIn: "--expires-in", ssh: "--ssh",
};

const given = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 : value !== undefined;

/** The request body of `propr runner add --provider …`. */
export function buildProviderRunnerRequest(name: string | undefined, options: RunnerAddOptions): AddProviderRunnerRequest {
  const misplaced = REMOTE_ONLY.filter(key => given(options[key]));
  if (misplaced.length) throw new RunnerUsageError(`${misplaced.map(key => FLAG[key]).join(", ")} only apply to a remote runner (without --provider)`);
  const [plugin, provider, ...rest] = (options.provider ?? "").split("/");
  if (!plugin || !provider || rest.length) throw new RunnerUsageError(`--provider must be <plugin>/<provider>, got '${options.provider}'`);
  const id = options.id ?? name;
  if (!id) throw new RunnerUsageError("a provider-backed runner needs --id <id>");
  if (options.maxMachines === undefined) throw new RunnerUsageError("a provider-backed runner needs --max-machines <n>");
  return {
    id, plugin, provider,
    settings: parseSettings(options.setting ?? []),
    maxMachines: parseInteger(options.maxMachines, "--max-machines", 1),
    ...(options.minWarm !== undefined ? { minWarm: parseInteger(options.minWarm, "--min-warm", 0) } : {}),
    ...(options.runsPerMachine !== undefined ? { runsPerMachine: parseInteger(options.runsPerMachine, "--runs-per-machine", 1) } : {}),
    ...(options.idleSeconds !== undefined ? { idleSeconds: parseInteger(options.idleSeconds, "--idle-seconds", 0) } : {}),
    ...(options.joinTimeoutSeconds !== undefined ? { joinTimeoutSeconds: parseInteger(options.joinTimeoutSeconds, "--join-timeout-seconds", 1) } : {}),
    ...(options.limit !== undefined ? { limit: parseInteger(options.limit, "--limit", 1) } : {}),
  };
}

/** The request body of `propr runner add <name>`. */
/**
 * The runner id `--id` defaults to: the name in lowercase with other characters turned into
 * hyphens, starting with a letter and at most 32 characters. Undefined when nothing usable is
 * left (or it is a built-in id), so the instance picks one.
 */
export function runnerIdFromName(name: string): string | undefined {
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 32).replace(/-+$/, "");
  return AGENT_RUNNER_ID_PATTERN.test(id) && !isBuiltInAgentRunnerId(id) ? id : undefined;
}

export function buildRemoteRunnerRequest(name: string | undefined, options: RunnerAddOptions): AddRemoteRunnerRequest {
  const misplaced = PROVIDER_ONLY.filter(key => given(options[key]));
  if (misplaced.length) throw new RunnerUsageError(`${misplaced.map(key => FLAG[key]).join(", ")} only apply with --provider <plugin>/<provider>`);
  if (!name?.trim()) throw new RunnerUsageError("a remote runner needs a name: propr runner add <name>");
  const id = options.id ?? runnerIdFromName(name);
  return {
    name: name.trim(),
    ...(id ? { id } : {}),
    ...(options.label?.length ? { labels: options.label } : {}),
    ...(options.expiresIn !== undefined ? { expiresInSeconds: parseInteger(options.expiresIn, "--expires-in", 1) } : {}),
    ...(options.ssh ? { sshTarget: options.ssh } : {}),
  };
}

/** The join command, its SSH form, and how to get a new token when this one is lost or expires. */
function printJoinCommands(join: { command: string; sshCommand: string }, id: string): void {
  console.log("");
  console.log("On the machine, run:");
  console.log(`  ${join.command}`);
  console.log("");
  console.log("Or over SSH:");
  console.log(`  ${join.sshCommand}`);
  console.log("");
  console.log(`The token is shown only once. Copy it now; if it is lost or expires before the machine joins, run 'propr runner token ${id}' (or choose New join token on the runner in Settings > Runners).`);
}

/** Run `propr runner add`. Resolves to the exit code. */
export async function runRunnerAdd(name: string | undefined, options: RunnerAddOptions, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    if (options.provider !== undefined) {
      const body = buildProviderRunnerRequest(name, options);
      const result = await addProviderRunner(body, { client: deps.client });
      if (printOutput(result, options.json ?? false)) return 0;
      console.log(`Runner ${result.runner?.id ?? body.id} added: provider ${body.plugin}/${body.provider}, up to ${body.maxMachines} machine(s).`);
      console.log("Machines are provisioned as runs need them; follow them with 'propr runner list'.");
      return 0;
    }
    const body = buildRemoteRunnerRequest(name, options);
    const result = await addRemoteRunner(body, { client: deps.client });
    if (printOutput(result, options.json ?? false)) return 0;
    const { join } = result;
    const id = result.runner?.id ?? body.id ?? body.name;
    console.log(`Runner ${id} added. Its one-time join token expires at ${join.expiresAt}.`);
    printJoinCommands(join, id);
    return 0;
  } catch (error) {
    reportError(error, undefined, "adding the runner");
    return 1;
  }
}

/**
 * The CLI names the row from runner list; the admin routes take the machine id.
 * Resolve exactly once: the machine id can itself name an unrelated definition.
 * A missing enrolment on a listed row must never fall back to a shadowed machine.
 */
async function enrolmentTarget(id: string, deps: RunnerAdminDeps): Promise<{ client: ApiClient; machine: string }> {
  const client = deps.client ?? await createApiClient();
  const { runners } = await getRunnersStatus({ client });
  const matches = runners.filter(runner => runner.id === id);
  // An explicit enrolled id not used as a definition still goes to the admin route as-is.
  const [row] = matches;
  const machine = row ? row.enrolment?.runnerId : id;
  if (matches.length > 1 || (row && row.kind !== "remote" && row.kind !== "ephemeral") ||
      typeof machine !== "string" || !AGENT_RUNNER_ID_PATTERN.test(machine) || isBuiltInAgentRunnerId(machine)) {
    throw new RunnerUsageError(`Runner ${id} has no unambiguous enrolled machine. Check 'propr runner list --json'.`);
  }
  return { client, machine };
}

export interface RunnerTokenOptions {
  expiresIn?: string;
  ssh?: string;
  json?: boolean;
}

/**
 * Run `propr runner token <id>`: replace a pending runner's join token (the
 * old one stops working) and print the join command with the new one.
 * Resolves to the exit code.
 */
export async function runRunnerToken(id: string, options: RunnerTokenOptions, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const body = {
      ...(options.expiresIn !== undefined ? { expiresInSeconds: parseInteger(options.expiresIn, "--expires-in", 1) } : {}),
      ...(options.ssh ? { sshTarget: options.ssh } : {}),
    };
    const { client, machine } = await enrolmentTarget(id, deps);
    const result = await rotateRunnerEnrolmentToken(machine, body, { client });
    if (printOutput(result, options.json ?? false)) return 0;
    console.log(`Runner ${id}: new one-time join token, expires at ${result.enrolment.expiresAt}. The previous token no longer works.`);
    if (result.join) {
      printJoinCommands(result.join, id);
    } else {
      console.log("");
      console.log("On the machine, run (the instance has no public URL configured; set API_PUBLIC_URL for the full command):");
      console.log(`  propr runner join <instance url> --token ${result.enrolment.token} --no-connect && propr runner install`);
    }
    return 0;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      console.error(`Error: Runner ${id} is not waiting to join (${error.message}). A new join token is only for a runner that has not enrolled yet; to move an enrolled runner to another machine, revoke it and add a new runner.`);
      return 1;
    }
    reportError(error, id, "issuing a join token");
    return 1;
  }
}

export interface RunnerSetOptions {
  maxMachines?: string;
  minWarm?: string;
  runsPerMachine?: string;
  idleSeconds?: string;
  joinTimeoutSeconds?: string;
  setting?: string[];
  unset?: string[];
  json?: boolean;
}

const SET_FLAGS = ["maxMachines", "minWarm", "runsPerMachine", "idleSeconds", "joinTimeoutSeconds", "setting", "unset"] as const;

/**
 * The full settings `propr runner set` sends: the runner's current ones (as
 * `runner list` shows them) with the flags applied. The route replaces the
 * settings, so settings not named keep their current value here.
 */
export function buildProviderSettingsRequest(runner: RunnerStatus, options: RunnerSetOptions): ProviderRunnerSettingsRequest {
  if (!SET_FLAGS.some(key => given(options[key]))) {
    throw new RunnerUsageError("give at least one setting to change: --max-machines, --min-warm, --runs-per-machine, --idle-seconds, --join-timeout-seconds, --setting <key=value> or --unset <key>");
  }
  const { provider } = runner;
  if (!provider) {
    throw new RunnerUsageError(runner.builtIn
      ? `Runner ${runner.id} is built in and configured from the environment; it has no settings to edit.`
      : `Runner ${runner.id} is a ${runner.kind} runner: only a provider-backed runner has settings to edit. Use 'propr runner limit' or 'propr runner rate'.`);
  }
  const settings: Record<string, string | number | boolean> = { ...provider.settings };
  for (const key of options.unset ?? []) {
    if (!Object.hasOwn(settings, key)) throw new RunnerUsageError(`--unset ${key}: runner ${runner.id} has no provider setting '${key}'`);
    delete settings[key];
  }
  Object.assign(settings, parseSettings(options.setting ?? []));
  return {
    settings,
    maxMachines: options.maxMachines !== undefined ? parseInteger(options.maxMachines, "--max-machines", 1) : provider.maxMachines,
    minWarm: options.minWarm !== undefined ? parseInteger(options.minWarm, "--min-warm", 0) : provider.minWarm,
    runsPerMachine: options.runsPerMachine !== undefined ? parseInteger(options.runsPerMachine, "--runs-per-machine", 1) : provider.runsPerMachine,
    idleSeconds: options.idleSeconds !== undefined ? parseInteger(options.idleSeconds, "--idle-seconds", 0) : provider.idleSeconds,
    joinTimeoutSeconds: options.joinTimeoutSeconds !== undefined ? parseInteger(options.joinTimeoutSeconds, "--join-timeout-seconds", 1) : provider.joinTimeoutSeconds,
  };
}

/** `key=value` of each provider setting, for the summary line. */
function describeProviderSettings(settings: Record<string, string | number | boolean>): string {
  const entries = Object.entries(settings);
  return entries.length ? entries.map(([key, value]) => `${key}=${value}`).join(", ") : "no provider settings";
}

/**
 * Run `propr runner set <id>`: change a provider-backed runner's settings in
 * place (same id, so agents need no change). Resolves to the exit code.
 */
export async function runRunnerSet(id: string, options: RunnerSetOptions, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const client = deps.client ?? await createApiClient();
    const { runners } = await getRunnersStatus({ client });
    const runner = runners.find(entry => entry.id === id);
    if (!runner) {
      console.error(`Error: No runner ${id}. Run 'propr runner list' to see the runners of this ProPR.`);
      return 1;
    }
    const body = buildProviderSettingsRequest(runner, options);
    const result = await setProviderRunnerSettings(id, body, { client });
    if (printOutput(result, options.json ?? false)) return 0;
    if (!result.changed) {
      console.log(`Runner ${id}: the settings are already these; nothing changed.`);
      return 0;
    }
    console.log(`Runner ${id} settings saved: up to ${body.maxMachines} machine(s), ${body.minWarm} warm, ${body.runsPerMachine} run(s) per machine, idle ${formatDuration(body.idleSeconds ?? 0)}, join timeout ${formatDuration(body.joinTimeoutSeconds ?? 0)}; ${describeProviderSettings(body.settings)}.`);
    const outdated = result.runner?.machines.filter(machine => machine.outdated).length ?? 0;
    console.log(outdated
      ? `${outdated} machine(s) started with the previous settings take no new runs; each is retired once its runs end. New machines use the new settings.`
      : "New machines use the new settings.");
    return 0;
  } catch (error) {
    reportError(error, id, "changing the runner settings");
    return 1;
  }
}

/** `none` clears the operator limit; otherwise a positive integer. */
export function parseLimitArgument(value: string): number | null {
  if (value.trim().toLowerCase() === "none") return null;
  return parseInteger(value, "the limit", 1);
}

/** Run `propr runner limit <id> <n|none>`. Resolves to the exit code. */
export async function runRunnerLimit(id: string, value: string, options: { json?: boolean }, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const limit = parseLimitArgument(value);
    const result = await setRunnerLimit(id, limit, { client: deps.client });
    if (printOutput(result, options.json ?? false)) return 0;
    const effective = result.runner ? `; effective limit ${count(result.runner.limits.effective)}` : "";
    console.log(limit === null ? `Runner ${id}: operator limit cleared${effective}.` : `Runner ${id}: operator limit set to ${limit}${effective}.`);
    return 0;
  } catch (error) {
    reportError(error, id, "setting the runner limit");
    return 1;
  }
}

export interface RunnerRateOptions {
  perHour?: string;
  perCpuSecond?: string;
  perGibHour?: string;
  monthly?: string;
  billedWhileIdle?: boolean;
  clear?: boolean;
  json?: boolean;
}

/** The `rate` body: the rate the flags describe, or null with `--clear`. */
export function buildRunnerRate(options: RunnerRateOptions): AgentRunnerRate | null {
  const rate: AgentRunnerRate = {
    ...(options.perHour !== undefined ? { perHourUsd: parseUsd(options.perHour, "--per-hour") } : {}),
    ...(options.perCpuSecond !== undefined ? { perCpuSecondUsd: parseUsd(options.perCpuSecond, "--per-cpu-second") } : {}),
    ...(options.perGibHour !== undefined ? { perGiBHourUsd: parseUsd(options.perGibHour, "--per-gib-hour") } : {}),
    ...(options.monthly !== undefined ? { monthlyUsd: parseUsd(options.monthly, "--monthly") } : {}),
    ...(options.billedWhileIdle !== undefined ? { billedWhileIdle: options.billedWhileIdle } : {}),
  };
  if (options.clear) {
    if (Object.keys(rate).length) throw new RunnerUsageError("--clear cannot be combined with rate flags");
    return null;
  }
  if (!Object.keys(rate).some(key => key !== "billedWhileIdle")) {
    throw new RunnerUsageError("give at least one of --per-hour, --per-cpu-second, --per-gib-hour or --monthly, or --clear");
  }
  return rate;
}

/** Run `propr runner rate <id>`. Resolves to the exit code. */
export async function runRunnerRate(id: string, options: RunnerRateOptions, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const rate = buildRunnerRate(options);
    const result = await setRunnerRate(id, rate, { client: deps.client });
    if (printOutput(result, options.json ?? false)) return 0;
    if (rate === null) {
      const fallback = result.runner ? ` It now uses ${rateCell(result.runner)}.` : "";
      console.log(`Runner ${id}: operator rate cleared.${fallback}`);
    } else {
      console.log(`Runner ${id}: rate set to ${describeRate(rate)}.`);
    }
    return 0;
  } catch (error) {
    reportError(error, id, "setting the runner rate");
    return 1;
  }
}

/** Run `propr runner enable|disable <id>`. Resolves to the exit code. */
export async function runRunnerEnabled(id: string, enabled: boolean, options: { json?: boolean }, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const result = await setRunnerEnabled(id, enabled, { client: deps.client });
    if (printOutput(result, options.json ?? false)) return 0;
    console.log(enabled
      ? `Runner ${id} enabled.`
      : `Runner ${id} disabled: no new runs are placed on it; runs already on it finish.`);
    return 0;
  } catch (error) {
    reportError(error, id, `${enabled ? "enabling" : "disabling"} the runner`);
    return 1;
  }
}

async function promptConfirm(message: string): Promise<boolean> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(`${message} (y/N): `, answer => {
      rl.close();
      resolve(["y", "yes"].includes(answer.trim().toLowerCase()));
    });
  });
}

/** Run `propr runner revoke <id>`. Resolves to the exit code. */
export async function runRunnerRevoke(id: string, options: { yes?: boolean; json?: boolean }, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const { client, machine } = await enrolmentTarget(id, deps);
    const target = id === machine ? id : `${id} (machine ${machine})`;
    if (!options.yes) {
      console.log(`About to revoke runner ${target}: its connections close, its admission holders are fenced, and the machine must join again with a new token.`);
      const confirmed = await (deps.confirm ?? promptConfirm)("Are you sure you want to revoke this runner?");
      if (!confirmed) {
        console.log("Revoke cancelled.");
        return 0;
      }
    }
    const result = await revokeRunner(machine, { client });
    if (printOutput(result, options.json ?? false)) return 0;
    console.log(`Runner ${target} revoked: closed ${result.closedConnections} connection(s), fenced ${result.fencedHolders} admission holder(s).`);
    if (result.fencedHolders > 0) {
      console.log(`Its fenced runs keep counting against the run limits until removal is confirmed, which a revoked runner cannot do. Once nothing of them is left on the machine (the runner removes them itself when their leases lapse), run 'propr runner release ${id}'.`);
    }
    return 0;
  } catch (error) {
    reportError(error, id, "revoking the runner");
    return 1;
  }
}

/** Run `propr runner release <id>`: free the run slots a revoked runner still holds. Resolves to the exit code. */
export async function runRunnerRelease(id: string, options: { yes?: boolean; json?: boolean }, deps: RunnerAdminDeps = {}): Promise<number> {
  try {
    const { client, machine } = await enrolmentTarget(id, deps);
    const target = id === machine ? id : `${id} (machine ${machine})`;
    if (!options.yes) {
      console.log(`About to release the run slots revoked runner ${target} still holds. Do this only after checking that none of its runs is left on the machine: a run still going there would no longer count against the run limits.`);
      const confirmed = await (deps.confirm ?? promptConfirm)("Are you sure nothing of its runs is left on the machine?");
      if (!confirmed) {
        console.log("Release cancelled.");
        return 0;
      }
    }
    const result = await releaseRunnerRuns(machine, { client });
    if (printOutput(result, options.json ?? false)) return 0;
    console.log(result.releasedHolders > 0
      ? `Runner ${target}: released ${result.releasedHolders} run slot(s).`
      : `Runner ${target} holds no run slots.`);
    return 0;
  } catch (error) {
    reportError(error, id, "releasing the runner's run slots");
    return 1;
  }
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

const exitWith = (code: number): void => { if (code !== 0) process.exit(code); };

/** Add the operator subcommands to the `propr runner` command. */
export function addRunnerAdminCommands(runner: Command, deps: RunnerAdminDeps = {}): Command {
  runner.description("Run agent runs for a ProPR instance on this machine, and manage the instance's runners");

  runner.command("list")
    .description("List the instance's runners: connection, limits, counts, rate, packages and health (administrators)")
    .option("-j, --json", "Output JSON")
    .addHelpText("after", `
Limit shows what the runner infers from its resources, the operator's limit and
the effective one (the lower of the two); — means none. Provider-backed runners
list their machines under their row.
`)
    .action(async (options: { json?: boolean }) => exitWith(await runRunnerList(options, deps)));

  runner.command("add [name]")
    .description("Add a remote runner (prints its one-time join command) or, with --provider, a provider-backed runner")
    .option("--id <id>", "Runner id agents name (default: derived from the name)", parseIdentifier)
    .option("--label <label>", "Remote: a label for the machine (repeatable)", collect)
    .option("--expires-in <seconds>", "Remote: how long the join token stays valid")
    .option("--ssh <user@host>", "Remote: fill in the SSH command for this host")
    .option("--provider <plugin/provider>", "Provider-backed: the plugin's runner provider")
    .option("--max-machines <n>", "Provider-backed: most machines at once")
    .option("--min-warm <n>", "Provider-backed: machines kept ready")
    .option("--runs-per-machine <n>", "Provider-backed: runs on one machine at once")
    .option("--idle-seconds <n>", "Provider-backed: idle time before a machine is destroyed")
    .option("--join-timeout-seconds <n>", "Provider-backed: how long a new machine may take to join")
    .option("-l, --limit <n>", "Provider-backed: operator limit on concurrent runs")
    .option("--setting <key=value>", "Provider-backed: a provider setting (repeatable; true/false and numbers are coerced)", collect)
    .option("-j, --json", "Output JSON")
    .addHelpText("after", `
Examples:
  $ propr runner add build-box --ssh ci@build-box.internal
  $ propr runner add mac-mini --label macos --expires-in 3600
  $ propr runner add --provider hetzner/cloud --id hetzner --max-machines 3 --setting serverType=cpx31 --setting location=fsn1
`)
    .action(async (name: string | undefined, options: RunnerAddOptions) => exitWith(await runRunnerAdd(name, options, deps)));

  runner.command("token")
    .addArgument(identifierArgument("<id>"))
    .description("Issue a new one-time join token for the pending machine of a listed runner (the old token stops working)")
    .option("--expires-in <seconds>", "How long the new token stays valid")
    .option("--ssh <user@host>", "Fill in the SSH command for this host")
    .option("-j, --json", "Output JSON")
    .addHelpText("after", `
Use it when the token 'propr runner add' printed was lost or expired before the
machine joined.
`)
    .action(async (id: string, options: RunnerTokenOptions) => exitWith(await runRunnerToken(id, options, deps)));

  runner.command("set")
    .addArgument(identifierArgument("<id>"))
    .description("Change a provider-backed runner's settings in place: scaling limits and provider settings (same id, so agents need no change)")
    .option("--max-machines <n>", "Most machines at once")
    .option("--min-warm <n>", "Machines kept ready")
    .option("--runs-per-machine <n>", "Runs on one machine at once")
    .option("--idle-seconds <n>", "Idle time before a machine is destroyed")
    .option("--join-timeout-seconds <n>", "How long a new machine may take to join")
    .option("--setting <key=value>", "Set a provider setting (repeatable; true/false and numbers are coerced)", collect)
    .option("--unset <key>", "Clear a provider setting (repeatable)", collect)
    .option("-j, --json", "Output JSON")
    .addHelpText("after", `
Settings not named keep their current value. Machines already running keep
their runs; one started with other provider settings (another server type or
location) takes no new runs and is retired once its runs end. New machines use
the new settings. A runner whose last machine could not be provisioned is
tried again at once with new provider settings.

Examples:
  $ propr runner set hetzner --setting serverType=cpx41
  $ propr runner set hetzner --setting location=hel1 --max-machines 4 --idle-seconds 900
`)
    .action(async (id: string, options: RunnerSetOptions) => exitWith(await runRunnerSet(id, options, deps)));

  runner.command("limit")
    .addArgument(identifierArgument("<id>"))
    .argument("<limit>")
    .description("Set a runner's operator limit on concurrent runs, or 'none' to clear it")
    .option("-j, --json", "Output JSON")
    .action(async (id: string, limit: string, options: { json?: boolean }) => exitWith(await runRunnerLimit(id, limit, options, deps)));

  runner.command("rate")
    .addArgument(identifierArgument("<id>"))
    .description("Set a runner's compute rate (replaces the operator rate), or clear it with --clear")
    .option("--per-hour <usd>", "US dollars per hour of wall time")
    .option("--per-cpu-second <usd>", "US dollars per CPU-second")
    .option("--per-gib-hour <usd>", "US dollars per GiB-hour of memory")
    .option("--monthly <usd>", "Fixed monthly cost of an owned machine")
    .option("--billed-while-idle", "Report its idle cost too (default with --monthly)")
    .option("--no-billed-while-idle", "Do not report its idle cost")
    .option("--clear", "Remove the operator rate (the provider's price or PROPR_COMPUTE_RATES applies)")
    .option("-j, --json", "Output JSON")
    .action(async (id: string, options: RunnerRateOptions) => exitWith(await runRunnerRate(id, options, deps)));

  runner.command("enable")
    .addArgument(identifierArgument("<id>"))
    .description("Enable a runner: runs may be placed on it again")
    .option("-j, --json", "Output JSON")
    .action(async (id: string, options: { json?: boolean }) => exitWith(await runRunnerEnabled(id, true, options, deps)));

  runner.command("disable")
    .addArgument(identifierArgument("<id>"))
    .description("Disable a runner: no new runs are placed on it")
    .option("-j, --json", "Output JSON")
    .action(async (id: string, options: { json?: boolean }) => exitWith(await runRunnerEnabled(id, false, options, deps)));

  runner.command("revoke")
    .addArgument(identifierArgument("<id>"))
    .description("Revoke the enrolled machine of a listed runner: close its connections and fence its admission holders")
    .option("-y, --yes", "Skip the confirmation prompt")
    .option("-j, --json", "Output JSON")
    .action(async (id: string, options: { yes?: boolean; json?: boolean }) => exitWith(await runRunnerRevoke(id, options, deps)));

  runner.command("release")
    .addArgument(identifierArgument("<id>"))
    .description("Release the run slots a revoked runner still holds, once none of its runs is left on the machine")
    .option("-y, --yes", "Skip the confirmation prompt")
    .option("-j, --json", "Output JSON")
    .action(async (id: string, options: { yes?: boolean; json?: boolean }) => exitWith(await runRunnerRelease(id, options, deps)));

  return runner;
}
