/**
 * Real dependencies for `propr deploy fly --update` (see flyUpdate.ts for the
 * rules). The Machines API is called with --token / FLY_API_TOKEN, or with
 * the token of the current `fly auth login` session when flyctl is installed.
 */

import {
  FLY_UPDATE_TOKEN_ENV,
  PROPR_ROLLBACK_RESTORE_LABEL,
  classifyUpdateRunningWork,
  createFlyMachineUpdateClient,
  fetchLatestProprRelease,
  flyMachineShipsRollbackRestore,
  parseIdleShutdownStatus,
  resolveProprAppImageDigest,
  proprAppImageLabels,
  proprImageVersion,
  type FlyMachineSnapshot,
  type IdleBlocker,
} from "@propr/shared";
import { createConfigManager } from "../../config/index.js";
import { createFlyctlRunner, detectFlyctl, FlyctlBackend } from "./flyctlBackend.js";
import { FLY_MACHINES_API_URL, FlyMachinesApi } from "./flyMachinesApi.js";
import { RestartInProgressError, runFlyUpdate, type FlyUpdateCliDeps, type FlyUpdateCliOptions, type RestartHoldResult } from "./flyUpdate.js";

const MACHINES_API_ORIGIN = FLY_MACHINES_API_URL.replace(/\/v1$/, "");

export interface FlyUpdateCommandOptions extends FlyUpdateCliOptions {
  token?: string;
  backend?: string;
}

/**
 * For --dry-run: work a restart would interrupt, from the instance's published
 * idle status (administrators only). It says what ran when the detector last
 * looked, so it never authorizes a restart ({@link holdRestart} does). Null
 * when it is unknown: no status, a stale one, or a fresh one in which the
 * detector could not read a work source.
 */
export async function readRunningWork(
  url: string,
  githubToken: string | undefined,
  options: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<IdleBlocker[] | null> {
  if (!githubToken) return null;
  const response = await (options.fetchImpl ?? fetch)(`${url}/api/admin/idle-shutdown`, {
    headers: { Authorization: `Bearer ${githubToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return null;
  const body = await response.json() as { status?: unknown };
  const status = parseIdleShutdownStatus(body.status);
  if (!status || (options.now ?? Date.now()) - Date.parse(status.checkedAt) > 2 * 60_000) return null;
  const work = classifyUpdateRunningWork(status.blockers);
  if (work.unreadable.length > 0) return null;
  return work.running;
}

/**
 * When a hold the instance reports lapses, on this machine's clock: its
 * `expiresAt`, moved by how far the instance's clock (the response's `Date`)
 * is from this one, so a skewed local clock neither trusts a lapsed hold nor
 * gives up a live one. The header counts whole seconds, so the result is
 * taken a second early. Null when the instance reports no expiry.
 */
export function localHoldExpiry(expiresAt: unknown, serverDate: string | null, receivedAt: number): number | null {
  const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const server = serverDate ? Date.parse(serverDate) : Number.NaN;
  return Number.isFinite(server) ? at - (server - receivedAt) - 1_000 : at;
}

/**
 * The instance's restart hold (`POST /api/admin/updates/restart-hold`): new
 * work is held back, then what runs now is read. Null when the instance
 * cannot (not signed in, or a release without the endpoint). Throws
 * {@link RestartInProgressError} when another update or rollback holds the restart.
 */
export async function holdRestart(
  url: string,
  githubToken: string | undefined,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<RestartHoldResult | null> {
  if (!githubToken) return null;
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `${url}/api/admin/updates/restart-hold`;
  const headers = { Authorization: `Bearer ${githubToken}`, Accept: "application/json" };
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(60_000),
  });
  const receivedAt = (options.now ?? Date.now)();
  if (!response.ok) {
    const refusal = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    if (response.status === 409 && refusal?.code === "RESTART_IN_PROGRESS") {
      throw new RestartInProgressError(typeof refusal.error === "string" ? refusal.error : `Another update or rollback is restarting ${url}.`);
    }
    return null;
  }
  const body = await response.json() as { holdId?: unknown; held?: unknown; expiresAt?: unknown; blockers?: unknown; unreadable?: unknown };
  const unreadable = Array.isArray(body.unreadable) ? body.unreadable : [];
  return {
    held: body.held === true,
    expiresAt: body.held === true ? localHoldExpiry(body.expiresAt, response.headers.get("date"), receivedAt) : null,
    blockers: unreadable.length > 0 || !Array.isArray(body.blockers) ? null : body.blockers as IdleBlocker[],
    async release() {
      // Only this hold: a later one another update took is not this CLI's to release.
      if (typeof body.holdId !== "string" || !body.holdId) return;
      const released = await fetchImpl(`${endpoint}?holdId=${encodeURIComponent(body.holdId)}`, { method: "DELETE", headers, signal: AbortSignal.timeout(30_000) });
      await released.body?.cancel();
    },
  };
}

/**
 * Whether the image a Machine runs ships the restore-only boot a rollback
 * needs: the image labels the Machines API reports, else the labels of that
 * release on Docker Hub. Null when neither can be read.
 */
export async function shipsRollbackRestore(
  machine: FlyMachineSnapshot,
  image: string,
  labels: (version: string) => Promise<Record<string, string>> = (version) => proprAppImageLabels(version),
): Promise<boolean | null> {
  const reported = flyMachineShipsRollbackRestore(machine);
  if (reported !== null) return reported;
  const version = proprImageVersion(image);
  if (!version) return null;
  try {
    return (await labels(version))[PROPR_ROLLBACK_RESTORE_LABEL] === "1";
  } catch {
    return null;
  }
}

async function readHealthy(url: string): Promise<boolean> {
  const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
  await response.body?.cancel().catch(() => undefined);
  return response.ok;
}

async function readHealthVersion(url: string): Promise<string | null> {
  const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const body = await response.json().catch(() => ({})) as { version?: unknown };
  return typeof body.version === "string" ? body.version : null;
}

export async function runFlyUpdateCommand(options: FlyUpdateCommandOptions): Promise<void> {
  const backend = options.backend ?? "auto";
  if (!["auto", "flyctl", "api"].includes(backend)) throw new Error(`--backend must be auto, flyctl or api (got "${backend}")`);
  const flyctlBin = backend === "api" ? undefined : detectFlyctl();
  if (backend === "flyctl" && !flyctlBin) throw new Error("flyctl is not installed (looked for `flyctl` and `fly` on PATH)");
  const flyctl = flyctlBin ? new FlyctlBackend(createFlyctlRunner(flyctlBin)) : undefined;
  const token = options.token ?? process.env.FLY_API_TOKEN ?? process.env.FLY_ACCESS_TOKEN ?? flyctl?.authToken();
  if (!token) {
    throw new Error("No Fly token: install flyctl and run `fly auth login`, or pass --token (or set FLY_API_TOKEN) with a token from `fly tokens create deploy -a <app>`.");
  }
  const api = new FlyMachinesApi({ token });
  const configManager = await createConfigManager();
  const githubToken = process.env.GH_TOKEN || configManager.getGithubToken() || undefined;

  const deps: FlyUpdateCliDeps = {
    listMachines: async (app) => (await api.listMachines(app)) as unknown as FlyMachineSnapshot[],
    updateMachine: (app, machineId, body) => createFlyMachineUpdateClient({ app, machineId, token, baseUrl: MACHINES_API_ORIGIN }).updateMachine(body),
    startMachine: async (app, machineId) => {
      const client = createFlyMachineUpdateClient({ app, machineId, token, baseUrl: MACHINES_API_ORIGIN });
      await client.startMachine?.();
    },
    waitStarted: (app, machine) => api.waitForState(app, { id: machine.id, state: machine.state ?? "", region: machine.region ?? "", instance_id: machine.instance_id }, "started"),
    latestRelease: () => fetchLatestProprRelease(),
    imageDigest: (version) => resolveProprAppImageDigest(version),
    shipsRollbackRestore: (machine, image) => shipsRollbackRestore(machine, image),
    healthVersion: readHealthVersion,
    healthy: readHealthy,
    runningWork: (url) => readRunningWork(url, githubToken),
    holdRestart: (url) => holdRestart(url, githubToken),
    async ensureUpdateTokenSecret(app) {
      const names = await api.listSecretNames(app).catch(() => [] as string[]);
      if (names.includes(FLY_UPDATE_TOKEN_ENV)) return "existing";
      // Only flyctl can create an app-scoped token; never store the token given here, which may be org-wide.
      if (!flyctl) return "unavailable";
      const deployToken = flyctl.createDeployToken(app, "propr update");
      flyctl.setSecrets(app, { [FLY_UPDATE_TOKEN_ENV]: deployToken });
      return "created";
    },
    log: (line) => console.log(line),
  };
  await runFlyUpdate(options, deps);
}
