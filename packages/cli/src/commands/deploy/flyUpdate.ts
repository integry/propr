/**
 * `propr deploy fly --update` (#4118): move a running Fly deployment's
 * control-plane Machine to a newer ProPR release without an env file or a
 * full redeploy. Only the ProPR image changes (Redis, the tunnel sidecar,
 * secrets, mounts and services stay as they are), through the Machines API,
 * with the same rules as the one-click update in Settings:
 *
 * - only a newer stable release (the latest, or --version), never a downgrade;
 * - right before the switch the instance holds new work back and reports
 *   what runs now (`/api/admin/updates/restart-hold`); running work, or an
 *   instance that cannot hold or report it, refuses the restart unless --yes;
 * - the target image must exist on Docker Hub, and is deployed by the digest
 *   its tag pointed to when checked (`propr/app:X.Y.Z@sha256:…`);
 * - the replaced image is recorded in the Machine metadata, pinned to the
 *   digest the Machine runs, and
 *   `--update --rollback` goes back to it without relying on anything in that
 *   (possibly much older) image: the Machine restarts on the image it runs now
 *   in a restore-only boot, which restores the database copy taken before that
 *   version migrated it (when it did), then switches the Machine to the
 *   previous image itself (packages/api/services/proprUpdate/rollbackRestore.ts).
 *   An image that does not ship that boot (published before it, or whose
 *   labels cannot be read) is not rolled back from: nothing could restore the
 *   database, and the previous image would refuse a migrated one;
 * - once the hold is in place the Machine is read again and the update is
 *   checked and built from that read: another update may have switched it
 *   since the first read (its hold had ended), and a snapshot from before
 *   would downgrade it and record the wrong previous image;
 * - the switch is made only while the hold has time left to outlast it; a
 *   hold that lapsed (or is about to) while the Machine was read is taken,
 *   and running work checked, again;
 * - a switch request that fails without Fly refusing it (a timeout, a lost
 *   connection) may have been applied: the Machine is read to tell, and while
 *   it may still switch, the hold stays (the restarted instance or its lease
 *   ends it);
 * - after an update's restart, /health must report the new version. A
 *   rollback's target may predate that field (and every update endpoint), so
 *   a rollback is confirmed from the Machines API instead: the Machine runs
 *   the previous image with its own command and is started, and /health
 *   answers; a restore-only boot that refused the database (the Machine is
 *   back on the image it ran) is reported as such;
 * - --dry-run prints the plan and changes nothing.
 */

import {
  FLY_UPDATE_PIN_NOTE,
  FLY_UPDATE_TOKEN_ENV,
  RESTART_HOLD_SWITCH_MARGIN_MS,
  FLY_ROLLBACK_RESTORE_ENTRY,
  buildFlyMachineImageUpdate,
  buildFlyRollbackRestoreBoot,
  flyMachineAppImage,
  flyMachinePreviousImage,
  flyPublicUrl,
  flyRollbackProgress,
  flyRollbackRestorePlan,
  isFlyUpdateGuardMachine,
  normalizeStableVersion,
  pinProprAppImage,
  proprAppImage,
  proprImageVersion,
  isFlyMachineStopped,
  reconcileFailedFlySwitch,
  startFlyMachineIfStopped,
  updateTargetProblem,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyRollbackRestoreToken,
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
  /**
   * Starts a stopped Machine (`POST …/machines/<id>/start`): Fly applies an
   * update to a Machine it stopped (its restarts used up) without starting
   * it, so a rollback's restore-only boot would never run (G6).
   */
  startMachine?(app: string, machineId: string): Promise<void>;
  latestRelease(): Promise<ProprRelease | null>;
  /** The digest `docker.io/propr/app:<version>` points to, or null when it does not exist: the update deploys that digest. */
  imageDigest(version: string): Promise<string | null>;
  /**
   * Whether `image` (the one the Machine runs) ships the restore-only boot a
   * rollback away from it needs; null when that cannot be told.
   */
  shipsRollbackRestore(machine: FlyMachineSnapshot, image: string): Promise<boolean | null>;
  /** The version /health reports, or null when it does not answer (or reports none). */
  healthVersion(url: string): Promise<string | null>;
  /** Whether /health answers OK, whatever it reports: every ProPR release has it. */
  healthy(url: string): Promise<boolean>;
  /** For --dry-run only: work a restart would interrupt, from the published status; null when it cannot be read. */
  runningWork(url: string): Promise<IdleBlocker[] | null>;
  /**
   * Hold new work back on the instance and read what runs now, right before
   * the switch; null when the instance cannot (an older release, or not
   * signed in as an administrator who manages the runtime).
   */
  holdRestart(url: string): Promise<RestartHoldResult | null>;
  /**
   * Make sure the app has the PROPR_FLY_UPDATE_TOKEN secret for one-click
   * updates from Settings; returns whether it is (or was already) set.
   */
  ensureUpdateTokenSecret?(app: string): Promise<"created" | "existing" | "unavailable">;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  log(line: string): void;
}

export interface RestartHoldResult {
  /** Whether new work is held back. */
  held: boolean;
  /** When the hold lapses on its own, on this machine's clock (epoch ms); null when nothing is held. */
  expiresAt: number | null;
  /** Work running now; null when (some of) it could not be read. */
  blockers: IdleBlocker[] | null;
  /** Let held work start again: the restart is not happening. */
  release(): Promise<void>;
}

/**
 * The instance refused the hold because another update or rollback holds the
 * restart. Not overridden by --yes: that one may be switching the Machine now.
 */
export class RestartInProgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestartInProgressError";
  }
}

export interface FlyUpdateCliResult {
  machineId: string;
  fromImage: string;
  toImage: string;
  confirmed: boolean;
}

/**
 * The control-plane Machine: the role metadata, else the only Machine running
 * the ProPR app image. An update's rollback guard runs that image too (the
 * previous one) and stays up exactly when a rollback is needed, so it never
 * counts; only `--machine` names it.
 */
export function selectControlPlaneMachine(machines: FlyMachineSnapshot[], machineId?: string): FlyMachineSnapshot {
  if (machineId) {
    const found = machines.find((machine) => machine.id === machineId);
    if (!found) throw new Error(`Machine ${machineId} is not in this app`);
    return found;
  }
  const tagged = machines.filter((machine) => (machine.config?.metadata as Record<string, unknown> | undefined)?.[FLY_CONTROL_PLANE_ROLE_KEY] === FLY_CONTROL_PLANE_ROLE);
  if (tagged.length === 1) return tagged[0];
  const running = machines.filter((machine) => flyMachineAppImage(machine.config) && !isFlyUpdateGuardMachine(machine.config));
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

/** How often a hold that lapsed before the switch is taken again. */
const RESTART_HOLD_ATTEMPTS = 3;

/** Why the restart is refused with this hold (unless --yes), or null when it may go ahead. */
function holdRefusal(options: FlyUpdateCliOptions, url: string, hold: RestartHoldResult | null): string | null {
  if (options.yes) return null;
  if (!hold || !hold.held) {
    return `New work on ${url} could not be held back for the restart (sign in with \`propr login\` as an instance administrator; an instance older than this CLI cannot), so the restart could interrupt work. Pass --yes to restart anyway.`;
  }
  if (hold.blockers === null) return `What is running on ${url} could not be read, so the restart could interrupt work. Pass --yes to restart anyway.`;
  if (hold.blockers.length > 0) return `The restart would interrupt running work (${hold.blockers.map((blocker) => blocker.detail).join("; ")}). Wait for it to finish, or pass --yes.`;
  return null;
}

/** Whether a hold no longer has the time left to outlast the switch (new work could start before Fly stops the instance). */
function holdLapsing(hold: RestartHoldResult | null, now: number): boolean {
  return !!hold?.held && (hold.expiresAt === null || hold.expiresAt - now < RESTART_HOLD_SWITCH_MARGIN_MS);
}

/** How long the CLI waits before it starts a Machine that is still stopped during a rollback again. */
const ROLLBACK_START_RETRY_MS = 15_000;

/**
 * Starts the Machine when it is stopped after the switch (G6): Fly applies an
 * update to a Machine it had stopped without starting it, and the wait for
 * it to start would then only time out.
 */
async function startIfStopped(deps: FlyUpdateCliDeps, app: string, machineId: string, what: string): Promise<void> {
  const start = deps.startMachine;
  if (!start) return;
  const result = await startFlyMachineIfStopped({
    getMachine: async () => (await deps.listMachines(app)).find((candidate) => candidate.id === machineId) ?? null,
    startMachine: () => start(app, machineId),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
  if (result.outcome === "started") deps.log(`Machine ${machineId} was stopped after the switch (Fly does not start a Machine it had stopped); started it so ${what} runs.`);
  else if (result.outcome === "failed") {
    deps.log(`Machine ${machineId} is stopped and could not be started (${result.error ?? "unknown error"}); start it with \`fly machine start ${machineId} --app ${app}\`.`);
  }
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

/**
 * Waits for a rollback to finish, from the Machines API and /health only:
 * nothing is asked of the image rolled back to beyond answering /health,
 * which every release does (the version in it, and the update endpoints, are
 * newer than the images a rollback may go back to). Throws when the
 * restore-only boot put the Machine back on the image it ran (it refused the
 * database), or when something else replaced the Machine's image.
 */
async function waitForRollback(
  deps: FlyUpdateCliDeps,
  input: { app: string; machineId: string; url: string; fromImage: string; toImage: string },
  timeoutMs: number,
): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + timeoutMs;
  let startedAt: number | null = null;
  for (;;) {
    const machine = await deps.listMachines(input.app)
      .then((machines) => machines.find((candidate) => candidate.id === input.machineId) ?? null)
      .catch(() => null);
    const progress = machine ? flyRollbackProgress(machine, input) : null;
    if (progress === "aborted") {
      throw new Error(`The rollback to ${input.toImage} was not made: the Machine's restore-only boot could not make the database fit it and put the Machine back on ${input.fromImage}. `
        + `\`fly logs --app ${input.app}\` says why; Settings → About/Updates shows it too.`);
    }
    if (progress === "changed") throw new Error(`Machine ${input.machineId} no longer runs ${input.fromImage} or ${input.toImage}: something else changed it during the rollback.`);
    if (progress === "switched" && machine?.state === "started" && await deps.healthy(input.url).catch(() => false)) return true;
    // Stopped mid-rollback (the restore-only boot, or the image it switched to, crashed until Fly gave up): nothing starts it again (G6).
    if (deps.startMachine && isFlyMachineStopped(machine) && (startedAt === null || now() - startedAt >= ROLLBACK_START_RETRY_MS)) {
      startedAt = now();
      deps.log(`Machine ${input.machineId} is ${machine?.state} during the rollback; starting it.`);
      await deps.startMachine(input.app, input.machineId).catch((error) => deps.log(`Starting Machine ${input.machineId} failed (${error instanceof Error ? error.message : String(error)}); retrying.`));
    }
    if (now() >= deadline) return false;
    await sleep(3_000);
  }
}

/**
 * Reads the Machine again once the hold is in place and builds the switch
 * from that read, so the image it replaces (and records as the previous one)
 * is the image the Machine runs now. An update is checked again against that
 * image: never a downgrade, and nothing to do when the target already runs
 * (null). A rollback is refused when its target changed since it was
 * announced.
 */
async function rereadForSwitch(
  options: FlyUpdateCliOptions,
  deps: FlyUpdateCliDeps,
  machineId: string,
  planned: FlyMachineImageUpdate,
  target: { version: string } | { rollback: FlyRollbackRestoreToken; requestedAt: string },
  withSecret: boolean,
): Promise<{ update: FlyMachineImageUpdate; body: FlyMachineImageUpdate["body"] } | null> {
  const machine = (await deps.listMachines(options.app)).find((candidate) => candidate.id === machineId);
  if (!machine) throw new Error(`Machine ${machineId} is no longer in ${options.app}; nothing was changed`);
  const fromImage = flyMachineAppImage(machine.config);
  if (!fromImage) throw new Error(`Machine ${machineId} no longer runs the ProPR app image; nothing was changed`);
  let update: FlyMachineImageUpdate;
  if ("rollback" in target) {
    const previous = flyMachinePreviousImage(machine.config);
    if (fromImage !== planned.fromImage || previous !== planned.toImage) {
      throw new Error(`Machine ${machineId} changed while the rollback was being prepared (it now runs ${fromImage} and would roll back to ${previous ?? "no recorded image"}); nothing was changed. Run the command again.`);
    }
    update = buildFlyRollbackRestoreBoot(machine, { toImage: planned.toImage, token: target.rollback, requestedAt: target.requestedAt });
  } else {
    const targetVersion = target.version;
    const problem = updateTargetProblem(proprImageVersion(fromImage), targetVersion);
    if (problem?.code === "same_version") {
      deps.log(`Machine ${machineId} was switched to ${fromImage} meanwhile; nothing to update.`);
      return null;
    }
    if (problem) throw new Error(`Machine ${machineId} was switched to ${fromImage} while the update was being prepared: ${problem.message}. Nothing was changed.`);
    update = buildFlyMachineImageUpdate(machine, planned.toImage);
    if (update.fromImage !== planned.fromImage) deps.log(`Machine ${machineId} now runs ${update.fromImage}; updating it from there to ${update.toImage}.`);
  }
  return { update, body: withSecret ? withUpdateTokenSecret(update.body) : update.body };
}

export async function runFlyUpdate(options: FlyUpdateCliOptions, deps: FlyUpdateCliDeps, healthTimeoutMs = 5 * 60_000): Promise<FlyUpdateCliResult> {
  const url = flyPublicUrl(options.app);
  const machine = selectControlPlaneMachine(await deps.listMachines(options.app), options.machine);
  const fromImage = flyMachineAppImage(machine.config);
  if (!fromImage) throw new Error(`Machine ${machine.id} does not run the ProPR app image`);
  const runningVersion = proprImageVersion(fromImage);

  let update: FlyMachineImageUpdate;
  /** The release an update installs; null for a rollback. */
  let targetVersion: string | null = null;
  const now = deps.now ?? Date.now;
  if (options.rollback) {
    const previous = flyMachinePreviousImage(machine.config);
    if (!previous) throw new Error(`Machine ${machine.id} has no recorded previous image to roll back to`);
    const leaving = proprImageVersion(fromImage) ?? fromImage;
    const ships = await deps.shipsRollbackRestore(machine, fromImage).catch(() => null);
    if (ships !== true) {
      throw new Error(`${fromImage} ${ships === false ? "does not ship" : "could not be confirmed to ship"} the restore-only boot a rollback runs first (${FLY_ROLLBACK_RESTORE_ENTRY}), `
        + `so nothing could restore the database ${leaving} may have migrated, and ${previous} refuses a migrated database. Nothing was changed. `
        + `To recover a deployment that does not start, update it forward instead with \`propr deploy fly --update --app ${options.app}\`.`);
    }
    // A placeholder token: the switch is built again, with the real one, once the Machine is read again.
    update = buildFlyRollbackRestoreBoot(machine, { toImage: previous, token: { secretName: FLY_UPDATE_TOKEN_ENV }, requestedAt: new Date(now()).toISOString() });
    deps.log(`${options.dryRun ? "Would roll" : "Rolling"} Machine ${machine.id} back from ${update.fromImage} to ${update.toImage}.`);
    deps.log(`The Machine first restarts on ${leaving} in a restore-only boot: if ${leaving} migrated the database, the copy taken before it did is restored (changes made since are discarded; the current database is kept on the volume), `
      + `then that boot switches the Machine to ${update.toImage}. If the database cannot be restored, nothing is switched and the Machine comes back on ${leaving}.`);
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
    const digest = await deps.imageDigest(version);
    if (!digest) throw new Error(`${proprAppImage(version)} does not exist on Docker Hub yet`);
    targetVersion = version;
    // Pinned to the digest checked now, so the tag being pushed again cannot change what is deployed.
    update = buildFlyMachineImageUpdate(machine, pinProprAppImage(proprAppImage(version), digest));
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

  let withSecret = false;
  if (deps.ensureUpdateTokenSecret) {
    // A staged secret: it restarts nothing, and the next run finds it.
    const secret = await deps.ensureUpdateTokenSecret(options.app).catch(() => "unavailable" as const);
    if (secret === "created") deps.log(`Created an app-scoped deploy token for one-click updates from Settings (secret ${FLY_UPDATE_TOKEN_ENV}).`);
    withSecret = secret !== "unavailable";
  }
  // The restore-only boot switches the Machine itself, with the app-scoped token secret (never the token this CLI was given).
  if (options.rollback && !withSecret) {
    throw new Error(`A rollback needs the app-scoped deploy token secret ${FLY_UPDATE_TOKEN_ENV} on ${options.app}: the Machine's restore-only boot switches it with that token. `
      + `Install flyctl (this command then creates it), or run \`fly secrets set --stage ${FLY_UPDATE_TOKEN_ENV}="$(fly tokens create deploy -a ${options.app})" -a ${options.app}\`. Nothing was changed.`);
  }
  const switchTarget = options.rollback
    ? { rollback: { secretName: FLY_UPDATE_TOKEN_ENV }, requestedAt: new Date(now()).toISOString() }
    : { version: targetVersion as string };

  let hold: RestartHoldResult | null = null;
  let fresh: { update: FlyMachineImageUpdate; body: FlyMachineImageUpdate["body"] } | null = null;
  for (let attempt = 1; ; attempt += 1) {
    // Last steps before the switch: the instance stops new work from starting, then reports what runs now.
    // An earlier status is no authorization: work may have started since it was published.
    hold = await deps.holdRestart(url).catch((error: unknown) => {
      if (error instanceof RestartInProgressError) throw error;
      return null;
    });
    const refusal = holdRefusal(options, url, hold);
    if (refusal) {
      await hold?.release().catch(() => undefined);
      throw new Error(refusal);
    }

    // The first read (and the checks made on it) predates the hold: another update may have switched the
    // Machine since, its hold already ended. Check and build the switch from the Machine as it is now.
    try {
      fresh = await rereadForSwitch(options, deps, machine.id, update, switchTarget, withSecret);
    } catch (error) {
      await hold?.release().catch(() => undefined);
      throw error;
    }
    if (!fresh) {
      await hold?.release().catch(() => undefined);
      return { machineId: machine.id, fromImage: update.toImage, toImage: update.toImage, confirmed: true };
    }
    // Right before the switch: the hold must still be in place, with time to outlast it.
    if (!holdLapsing(hold, now())) break;
    await hold?.release().catch(() => undefined);
    if (attempt < RESTART_HOLD_ATTEMPTS) {
      deps.log(`The hold on new work at ${url} lapsed (or was about to) before the switch; holding new work back and checking it again.`);
      continue;
    }
    // It could not be kept until the switch: no better than a hold that could not be taken.
    hold = null;
    if (!options.yes) {
      throw new Error(`New work on ${url} could not be held back until the switch (the hold lapsed ${RESTART_HOLD_ATTEMPTS} times before the Machine was switched), so the restart could interrupt work. Nothing was changed; run the command again, or pass --yes to restart anyway.`);
    }
    break;
  }
  update = fresh.update;

  let updated: FlyMachineSnapshot;
  try {
    updated = await deps.updateMachine(options.app, machine.id, fresh.body);
    // Accepted: the instance that boots after the restart lets held work start again.
    deps.log(options.rollback
      ? `Fly accepted the restore-only boot; the Machine restarts on ${update.fromImage}, restores the database if needed, then switches itself to ${update.toImage}.`
      : "Fly accepted the new config; the Machine is restarting (migrations run on boot).");
  } catch (error) {
    // A failed request is not a refusal by itself: Fly may have accepted the switch and the answer been lost.
    const requested = "requestedAt" in switchTarget ? switchTarget.requestedAt : null;
    const settled = await reconcileFailedFlySwitch(
      error,
      async () => (await deps.listMachines(options.app)).find((candidate) => candidate.id === machine.id),
      // A rollback shows as its restore-only boot set up, or as already switched by it.
      (shown) => flyMachineAppImage(shown.config) === update.toImage || (requested !== null && flyRollbackRestorePlan(shown.config)?.requestedAt === requested),
    );
    if (settled.outcome === "refused") {
      await hold?.release().catch(() => undefined);
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (settled.outcome === "unknown" || !settled.machine) {
      // It may still switch: the hold stays, and the restarted instance (or the hold's lease) lets held work start again.
      const recovery = options.rollback
        ? `check \`fly logs --app ${options.app}\``
        : `if it switched and does not come up, roll back with \`propr deploy fly --update --rollback --app ${options.app}\``;
      throw new Error(`Fly did not confirm the switch of Machine ${machine.id} to ${update.toImage} (${reason}), and the Machine does not show it yet: it may still restart on it. Check \`fly status --app ${options.app}\`; ${recovery}.`);
    }
    deps.log(options.rollback
      ? `Fly did not answer the switch request (${reason}), but Machine ${machine.id} shows the rollback; it is restarting for it.`
      : `Fly did not answer the switch request (${reason}), but Machine ${machine.id} now runs ${update.toImage}; it is restarting (migrations run on boot).`);
    updated = settled.machine;
  }
  await startIfStopped(deps, options.app, machine.id, options.rollback ? "the restore-only boot" : "the new version");
  await deps.waitStarted(options.app, updated);
  const expected = proprImageVersion(update.toImage);
  if (options.rollback) {
    if (!(await waitForRollback(deps, { app: options.app, machineId: machine.id, url, fromImage: update.fromImage, toImage: update.toImage }, healthTimeoutMs))) {
      throw new Error(`Machine ${machine.id} did not come up on ${update.toImage} with ${url}/health answering in time; check \`fly logs --app ${options.app}\` `
        + `(a rollback whose database could not be restored puts the Machine back on ${update.fromImage} and says why).`);
    }
    deps.log(`${url} now runs ${update.toImage}.`);
    return { machineId: machine.id, fromImage: update.fromImage, toImage: update.toImage, confirmed: true };
  }
  const confirmed = await waitForVersion(deps, url, expected, healthTimeoutMs);
  if (!confirmed) {
    throw new Error(`${url}/health did not report ${expected ?? update.toImage} in time; roll back with \`propr deploy fly --update --rollback --app ${options.app}\` and check \`fly logs --app ${options.app}\``);
  }
  deps.log(`${url} now runs ${update.toImage}.`);
  deps.log(`The previous image ${update.fromImage} is recorded; \`propr deploy fly --update --rollback --app ${options.app}\` switches back to it.`);
  deps.log(`Note: the repository's fly.toml may still pin an older image. ${FLY_UPDATE_PIN_NOTE}`);
  return { machineId: machine.id, fromImage: update.fromImage, toImage: update.toImage, confirmed };
}
