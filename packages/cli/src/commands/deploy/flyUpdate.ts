/**
 * `propr deploy fly --update` (#4118): move a running Fly deployment's
 * control-plane Machine to a newer ProPR release without an env file or a
 * full redeploy. Only the ProPR image changes (Redis, the tunnel sidecar,
 * secrets, mounts and services stay as they are), through the Machines API,
 * with the same rules as the one-click update in Settings:
 *
 * - only a newer stable release (the latest, or --version), never a downgrade;
 * - running work refuses the restart unless --yes;
 * - the target image must exist on Docker Hub;
 * - the replaced image is recorded in the Machine metadata, and
 *   `--update --rollback` switches back to it;
 * - after the restart, /health must report the new version;
 * - --dry-run prints the plan and changes nothing.
 */

import {
  FLY_UPDATE_PIN_NOTE,
  FLY_UPDATE_TOKEN_ENV,
  buildFlyMachineImageUpdate,
  buildFlyMachineRollback,
  flyMachineAppImage,
  flyPublicUrl,
  normalizeStableVersion,
  proprAppImage,
  proprImageVersion,
  updateTargetProblem,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type IdleBlocker,
  type ProprRelease,
} from "@propr/shared";
import { FLY_CONTROL_PLANE_ROLE, FLY_CONTROL_PLANE_ROLE_KEY } from "./flyMachineConfig.js";

export interface FlyUpdateCliOptions {
  app: string;
  /** Target release; the latest stable release when omitted. */
  version?: string;
  rollback?: boolean;
  /** Restart even when work is running, or when it cannot be read. */
  yes?: boolean;
  machine?: string;
  /** Print what the update (or rollback) would do and change nothing: no secret, no Machine update. */
  dryRun?: boolean;
}

export interface FlyUpdateCliDeps {
  listMachines(app: string): Promise<FlyMachineSnapshot[]>;
  updateMachine(app: string, machineId: string, body: FlyMachineImageUpdate["body"]): Promise<FlyMachineSnapshot>;
  waitStarted(app: string, machine: FlyMachineSnapshot): Promise<void>;
  latestRelease(): Promise<ProprRelease | null>;
  imageExists(version: string): Promise<boolean>;
  /** The version /health reports, or null when it does not answer. */
  healthVersion(url: string): Promise<string | null>;
  /** Work a restart would interrupt; null when it cannot be read. */
  runningWork(url: string): Promise<IdleBlocker[] | null>;
  /**
   * Make sure the app has the PROPR_FLY_UPDATE_TOKEN secret for one-click
   * updates from Settings; returns whether it is (or was already) set.
   */
  ensureUpdateTokenSecret?(app: string): Promise<"created" | "existing" | "unavailable">;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  log(line: string): void;
}

export interface FlyUpdateCliResult {
  machineId: string;
  fromImage: string;
  toImage: string;
  confirmed: boolean;
}

/** The control-plane Machine: the role metadata, else the only Machine running the ProPR app image. */
export function selectControlPlaneMachine(machines: FlyMachineSnapshot[], machineId?: string): FlyMachineSnapshot {
  if (machineId) {
    const found = machines.find((machine) => machine.id === machineId);
    if (!found) throw new Error(`Machine ${machineId} is not in this app`);
    return found;
  }
  const tagged = machines.filter((machine) => (machine.config?.metadata as Record<string, unknown> | undefined)?.[FLY_CONTROL_PLANE_ROLE_KEY] === FLY_CONTROL_PLANE_ROLE);
  if (tagged.length === 1) return tagged[0];
  const running = machines.filter((machine) => flyMachineAppImage(machine.config));
  if (running.length === 1) return running[0];
  if (running.length === 0) throw new Error("No Machine in this app runs the ProPR app image (docker.io/propr/app)");
  throw new Error(`Several Machines run the ProPR app image (${running.map((machine) => machine.id).join(", ")}); pick one with --machine <id>`);
}

/** Adds the update-token secret to the app container's secret list (multi-container Machines only see listed secrets). */
export function withUpdateTokenSecret(body: FlyMachineImageUpdate["body"]): FlyMachineImageUpdate["body"] {
  const containers = body.config.containers;
  if (!Array.isArray(containers)) return body;
  return {
    ...body,
    config: {
      ...body.config,
      containers: containers.map((container: Record<string, unknown>) => {
        if (container?.name !== "app") return container;
        const secrets = Array.isArray(container.secrets) ? container.secrets as Array<{ name?: string }> : [];
        if (secrets.some((secret) => secret?.name === FLY_UPDATE_TOKEN_ENV)) return container;
        return { ...container, secrets: [...secrets, { env_var: FLY_UPDATE_TOKEN_ENV, name: FLY_UPDATE_TOKEN_ENV }] };
      }),
    },
  };
}

async function waitForVersion(deps: FlyUpdateCliDeps, url: string, version: string | null, timeoutMs: number): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + timeoutMs;
  for (;;) {
    const reported = await deps.healthVersion(url).catch(() => null);
    if (reported && (!version || reported === version)) return true;
    if (now() >= deadline) return false;
    await sleep(3_000);
  }
}

export async function runFlyUpdate(options: FlyUpdateCliOptions, deps: FlyUpdateCliDeps, healthTimeoutMs = 5 * 60_000): Promise<FlyUpdateCliResult> {
  const url = flyPublicUrl(options.app);
  const machine = selectControlPlaneMachine(await deps.listMachines(options.app), options.machine);
  const fromImage = flyMachineAppImage(machine.config);
  if (!fromImage) throw new Error(`Machine ${machine.id} does not run the ProPR app image`);
  const runningVersion = proprImageVersion(fromImage);

  let update: FlyMachineImageUpdate;
  if (options.rollback) {
    update = buildFlyMachineRollback(machine);
    deps.log(`${options.dryRun ? "Would roll" : "Rolling"} Machine ${machine.id} back from ${update.fromImage} to ${update.toImage}.`);
  } else {
    let target = options.version?.trim();
    if (!target) {
      const latest = await deps.latestRelease();
      if (!latest) throw new Error("The latest ProPR release could not be read from GitHub; pass --version");
      target = latest.version;
      deps.log(`Latest ProPR release: ${target} (${latest.releaseNotesUrl}).`);
    }
    const problem = updateTargetProblem(runningVersion, target);
    if (problem) {
      if (problem.code === "same_version") {
        deps.log(`${options.app} already runs ${runningVersion}; nothing to update.`);
        return { machineId: machine.id, fromImage, toImage: fromImage, confirmed: true };
      }
      throw new Error(problem.message);
    }
    const version = normalizeStableVersion(target) as string;
    if (!(await deps.imageExists(version))) throw new Error(`${proprAppImage(version)} does not exist on Docker Hub yet`);
    update = buildFlyMachineImageUpdate(machine, proprAppImage(version));
    deps.log(`${options.dryRun ? "Would update" : "Updating"} Machine ${machine.id} from ${fromImage} to ${update.toImage}.`);
  }

  if (options.dryRun) {
    const work = await deps.runningWork(url).catch(() => null);
    deps.log(work === null
      ? `Running work on ${url} could not be read; the restart would need --yes.`
      : work.length > 0
        ? `The restart would interrupt running work (${work.map((blocker) => blocker.detail).join("; ")}); it would need --yes.`
        : "No running work would be interrupted.");
    deps.log(`Dry run: Machine ${machine.id} was not changed${deps.ensureUpdateTokenSecret ? ` and no ${FLY_UPDATE_TOKEN_ENV} secret was created` : ""}.`);
    return { machineId: machine.id, fromImage: update.fromImage, toImage: update.toImage, confirmed: false };
  }

  if (!options.yes) {
    const work = await deps.runningWork(url).catch(() => null);
    if (work === null) {
      throw new Error(`What is running on ${url} could not be read (sign in with \`propr login\` as an instance administrator), so the restart could interrupt work. Pass --yes to restart anyway.`);
    }
    if (work.length > 0) {
      throw new Error(`The restart would interrupt running work (${work.map((blocker) => blocker.detail).join("; ")}). Wait for it to finish, or pass --yes.`);
    }
  }

  let body = update.body;
  if (deps.ensureUpdateTokenSecret) {
    const secret = await deps.ensureUpdateTokenSecret(options.app).catch(() => "unavailable" as const);
    if (secret === "created") deps.log(`Created an app-scoped deploy token for one-click updates from Settings (secret ${FLY_UPDATE_TOKEN_ENV}).`);
    if (secret !== "unavailable") body = withUpdateTokenSecret(body);
  }

  const updated = await deps.updateMachine(options.app, machine.id, body);
  deps.log("Fly accepted the new config; the Machine is restarting (migrations run on boot).");
  await deps.waitStarted(options.app, updated);
  const expected = proprImageVersion(update.toImage);
  const confirmed = await waitForVersion(deps, url, expected, healthTimeoutMs);
  if (!confirmed) {
    const recovery = options.rollback
      ? `check \`fly logs --app ${options.app}\``
      : `roll back with \`propr deploy fly --update --rollback --app ${options.app}\` and check \`fly logs --app ${options.app}\``;
    throw new Error(`${url}/health did not report ${expected ?? update.toImage} in time; ${recovery}`);
  }
  deps.log(`${url} now runs ${update.toImage}.`);
  if (!options.rollback) {
    deps.log(`The previous image ${update.fromImage} is recorded; \`propr deploy fly --update --rollback --app ${options.app}\` switches back to it.`);
    deps.log(`Note: the repository's fly.toml may still pin an older image. ${FLY_UPDATE_PIN_NOTE}`);
  }
  return { machineId: machine.id, fromImage: update.fromImage, toImage: update.toImage, confirmed };
}
