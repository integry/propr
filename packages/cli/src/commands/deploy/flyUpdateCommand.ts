/**
 * Real dependencies for `propr deploy fly --update` (see flyUpdate.ts for the
 * rules). The Machines API is called with --token / FLY_API_TOKEN, or with
 * the token of the current `fly auth login` session when flyctl is installed.
 */

import {
  FLY_UPDATE_TOKEN_ENV,
  classifyUpdateRunningWork,
  createFlyMachineUpdateClient,
  fetchLatestProprRelease,
  parseIdleShutdownStatus,
  proprAppImageExists,
  type FlyMachineSnapshot,
  type IdleBlocker,
} from "@propr/shared";
import { createConfigManager } from "../../config/index.js";
import { createFlyctlRunner, detectFlyctl, FlyctlBackend } from "./flyctlBackend.js";
import { FLY_MACHINES_API_URL, FlyMachinesApi } from "./flyMachinesApi.js";
import { runFlyUpdate, type FlyUpdateCliDeps, type FlyUpdateCliOptions } from "./flyUpdate.js";

const MACHINES_API_ORIGIN = FLY_MACHINES_API_URL.replace(/\/v1$/, "");

export interface FlyUpdateCommandOptions extends FlyUpdateCliOptions {
  token?: string;
  backend?: string;
}

/**
 * Work a restart would interrupt, from the instance's idle status
 * (administrators only). Null when it is unknown: no status, a stale one, or a
 * fresh one in which the detector could not read a work source.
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
    waitStarted: (app, machine) => api.waitForState(app, { id: machine.id, state: machine.state ?? "", region: machine.region ?? "", instance_id: machine.instance_id }, "started"),
    latestRelease: () => fetchLatestProprRelease(),
    imageExists: (version) => proprAppImageExists(version),
    healthVersion: readHealthVersion,
    runningWork: (url) => readRunningWork(url, githubToken),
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
