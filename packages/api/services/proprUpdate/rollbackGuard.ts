import type { IncomingHttpHeaders } from 'node:http';
import {
  FLY_ROLLBACK_REFUSED_METADATA_KEY,
  buildFlyRollbackRestoreBoot,
  flyMachineAppImage,
  flyRollbackCliCommand,
  flyRollbackProgress,
  flyRollbackRestorePlan,
  isFlyMachineStopped,
  reconcileFailedFlySwitch,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
  type FlyRollbackRestoreToken,
} from '@propr/shared';
import { renderRollbackGuardPage } from './rollbackGuardPage.js';
import { AUTO_ROLLBACK_RETRY_MS, createAutoRollback, createFlyExitLedger } from './rollbackGuardAutoRollback.js';
import {
  FLY_REPLAY_MAX_BODY_BYTES,
  ROLLBACK_GUARD_PATH,
  isRecord,
  keyMatches,
  type GuardRollbackStatus,
  type RollbackGuardConfig,
} from './rollbackGuardConfig.js';

export * from './rollbackGuardConfig.js';
export * from './rollbackGuardMachine.js';
export * from './rollbackGuardAutoRollback.js';

/**
 * The rollback guard (#4118): the one-click rollback for an update whose new
 * image never comes up. The rollback endpoint inside the instance cannot help
 * then: it runs on the Machine being replaced. So before switching, the
 * instance starts a small, short-lived Machine in the same app from the image
 * it runs now (known to boot), which:
 *
 *  - joins the app's HTTP service (the one on the instance's port) without
 *    health checks, so the Fly proxy can reach it while the instance is down;
 *    the page addresses it directly with the `fly-force-instance-id` header,
 *    at the app's public address;
 *  - sends every other request on to the instance: joining the service makes
 *    the proxy balance ordinary traffic onto the guard too, also while the
 *    instance is healthy (before the switch, or when the update is refused).
 *    The guard answers with `fly-replay: instance=<id>`, so the proxy replays
 *    it to the instance as if it had gone there (WebSocket upgrades included);
 *    a body too large to replay is forwarded over the private network;
 *  - rolls the instance back to the previous image on
 *    `POST /api/updates/fly/guard/rollback` with the one-time key the
 *    administrator's prepare request returned, before the switch (only its
 *    hash is stored here). The rollback restarts the Machine on the update's
 *    image in a restore-only boot (rollbackRestore.ts): if that image
 *    migrated the database before failing, it restores the copy it took
 *    before it did, then switches the Machine to the previous image itself.
 *    Nothing is asked of the previous image but to boot;
 *  - refuses when the update came up (the rollback in Settings applies then)
 *    or the Machine no longer runs the update's image;
 *  - reads the Machine when its rollback request fails, since Fly may have
 *    applied it and the answer been lost: a rollback the Machine shows is
 *    reported as done, also to a retry after an unconfirmed attempt;
 *  - rolls the update back by itself when the new version is unhealthy after
 *    the switch: it exits {@link AUTO_ROLLBACK_FAILED_EXITS} times without
 *    being asked to (Fly's own stop for the switch is not counted), or does not
 *    report the new version within {@link AUTO_ROLLBACK_HEALTH_MS}, whichever
 *    comes first. A page polling the guard sees the countdown first (a crash
 *    waits {@link AUTO_ROLLBACK_CRASH_GRACE_MS} for it) and may ask once, on
 *    `POST /api/updates/fly/guard/keep-waiting`, to move it
 *    {@link AUTO_ROLLBACK_EXTENSION_MS} later; with no page, the guard acts at
 *    the deadline. The rollback is the same as the page's (the restore-only
 *    boot restores the database, then switches);
 *  - while the instance cannot be reached (restarting, or hanging), replays
 *    nothing to it, since the proxy would wait on it: a top-level page load
 *    gets a standalone rollback page (rollbackGuardPage.ts) that reads the key
 *    from the tab's session storage, an API request a JSON 503 and anything
 *    else an empty 503, at once. Reachability is probed in the background, so
 *    no request waits on a probe once the first has answered;
 *  - tells the page how a rollback it ran (or watches) ended, on
 *    `POST /api/updates/fly/guard/rollback/status` with the same key, from
 *    the Machines API and the instance's /health answering: the image rolled
 *    back to may predate the version in /health and every update endpoint,
 *    so the page cannot ask it (#4118). A rollback from Settings starts a
 *    guard of its own on the image it leaves, for this alone;
 *  - takes the rollback over when the restore-only boot keeps failing (F3):
 *    after {@link RESTORE_BOOT_FAILED_EXITS} exits of it that nobody asked
 *    for, or once it has run {@link RESTORE_BOOT_STALL_MS} without switching
 *    (a rollback under way keeps the guard up until then). Fly would
 *    otherwise restart that boot until it gives up, and the instance stays
 *    down. The database is always restored before switching back: the guard
 *    restarts the Machine in a boot that restores the copy from before the
 *    update with the file system alone, keeps the database it replaces as
 *    `rolled-back-database-*.sqlite`, then switches to the previous image
 *    (rollbackTakeover.ts). With the copy missing or unreadable, nothing is
 *    switched and the guard reports why;
 *  - starts the Machine when a rollback leaves it stopped (G6): Fly stops a
 *    crash-looping Machine once its restarts are used up, and applies a later
 *    update to it without starting it, so nothing would run the restore-only
 *    boot. Right after each rollback update, and on every watch step until
 *    the rollback ended, a stopped Machine is started again;
 *  - exits once the instance reports the new version, a minute after a
 *    rollback it ran (or watches) ended, or at its deadline; `auto_destroy`
 *    then removes it.
 *
 * Only `@propr/shared` and Node built-ins are imported: the guard must start
 * in a few hundred milliseconds and needs neither the database nor Redis.
 */

// ---------------------------------------------------------------------------
// The guard process
// ---------------------------------------------------------------------------

export interface RollbackGuardDeps {
  config: RollbackGuardConfig;
  /** Machines API client for the instance's Machine. */
  client: FlyMachineUpdateClient;
  /** The token the rollback's restore-only boot switches the Machine with. */
  token: FlyRollbackRestoreToken;
  /** The version the instance's /health reports, or null while it does not answer. */
  instanceVersion(): Promise<string | null>;
  /** Whether the instance's /health answers OK, whatever version it is (one older than the version field included). */
  instanceHealthy?(): Promise<boolean>;
  /** Whether the instance answers HTTP at all, quickly (a page load waits for it); `instanceHealthy` when not given. */
  instanceReachable?(): Promise<boolean>;
  /** The guard's own Machine id (FLY_MACHINE_ID), shown in its page's config. */
  guardMachineId?: string | null;
  now?: () => number;
  exit?: () => void;
  log?: (message: string) => void;
}

export interface RollbackGuardAnswer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** A page to answer with instead of `body` (the standalone rollback page). */
  html?: string;
  /** Answer with no body at all (an asset or other non-API request while the instance is down). */
  empty?: boolean;
}

export interface RollbackGuard {
  /** Guard requests are answered here; every other request is replayed to the instance. */
  handle(req: { method: string; path: string; body: unknown; navigation?: boolean }): Promise<RollbackGuardAnswer>;
  /** One watch step; resolves true when the guard is done. */
  watch(): Promise<boolean>;
  /** Whether the instance answers at all (believed for a few seconds; see `handle`). */
  reachable(): Promise<boolean>;
  /**
   * One read of the Machine between watch steps, so no exit leaves the
   * Machines API's short event list unseen (see FLY_EXIT_SAMPLE_INTERVAL_MS).
   */
  sample(): Promise<void>;
}

/** Whether a request is for the guard itself; every other one belongs to the instance. */
export function isRollbackGuardPath(path: string): boolean {
  return path === ROLLBACK_GUARD_PATH || path.startsWith(`${ROLLBACK_GUARD_PATH}/`);
}

/** The Fly proxy cannot replay a body over 1 MB, or one of unknown length. */
export function exceedsFlyReplayBody(headers: IncomingHttpHeaders): boolean {
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = Number(headers['content-length'] ?? 0);
  return !Number.isFinite(length) || length > FLY_REPLAY_MAX_BODY_BYTES;
}

export const RESTARTING_ANSWER: RollbackGuardAnswer = {
  status: 503,
  body: { error: 'ProPR is restarting for an update; retry shortly.' },
  headers: { 'Retry-After': '5' },
};

/** How long a guard stays up after a rollback ended, so the page polling it reads how. */
export const ROLLBACK_GUARD_LINGER_MS = 60_000;

/** Unrequested exits of a restore-only boot after which the guard takes the rollback over (F3). */
export const RESTORE_BOOT_FAILED_EXITS = 3;
/** How long a restore-only boot may run without switching before the guard takes the rollback over. */
export const RESTORE_BOOT_STALL_MS = 10 * 60_000;
/**
 * How long a guard stays after it could take a stuck rollback over, to see
 * how it ends: a rollback started near the deadline moves the deadline out.
 */
export const RESTORE_BOOT_TAKEOVER_MARGIN_MS = 5 * 60_000;

/** How long the guard waits before it starts a Machine a rollback left stopped again (G6). */
export const ROLLBACK_START_RETRY_MS = 10_000;

/** A page that polled the guard this recently counts as open. */
const PAGE_PRESENT_MS = 20_000;
/** How long the instance being reachable (or not) is believed before it is probed again (in the background). */
const REACHABLE_TTL_MS = 5_000;
/** How long a request waits for a probe of a stale answer before it uses that answer. */
const REACHABLE_STALE_WAIT_MS = 250;

/** While the instance cannot be reached: a 503 at once, JSON for the API and nothing for anything else. */
export function unreachableAnswer(path: string): RollbackGuardAnswer {
  if (path === '/api' || path.startsWith('/api/') || path.startsWith('/socket.io')) return RESTARTING_ANSWER;
  return { status: 503, body: null, empty: true, headers: { 'Retry-After': '5' } };
}

/** The refusal a taken-over rollback noted on the Machine (see rollbackTakeover.ts), or null. */
function takeoverRefusal(machine: FlyMachineSnapshot): string | null {
  const metadata = isRecord(machine.config?.metadata) ? machine.config.metadata : {};
  const value = metadata[FLY_ROLLBACK_REFUSED_METADATA_KEY];
  return typeof value === 'string' && value.trim() ? value : null;
}

/** The guard's decisions, without the HTTP server (tested directly). */
export function createRollbackGuard(deps: RollbackGuardDeps): RollbackGuard {
  const { config } = deps;
  const exitLedger = createFlyExitLedger();
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (message => console.log(`[update-guard] ${message}`));
  const cli = `\`${flyRollbackCliCommand(config.app)}\``;
  let rollback: { startedAt: string } | null = config.watch ? { startedAt: config.watch.rollbackStartedAt } : null;
  /**
   * The restore-only boot was seen set up on the Machine. A Machine read just
   * after the rollback was accepted may still show the config before it (Fly
   * had not applied it yet): that is not a rollback put back (G2).
   */
  let restoreSeen = false;
  /** How the rollback ended, once it did. */
  let ended: { status: GuardRollbackStatus; at: number } | null = null;
  const instanceHealthy = deps.instanceHealthy ?? (async () => (await deps.instanceVersion()) !== null);
  const instanceReachable = deps.instanceReachable ?? instanceHealthy;
  /** A rollback request Fly never answered: the Machine may have been rolled back all the same. */
  let unconfirmed = false;
  let inFlight: Promise<{ status: number; body: unknown }> | null = null;
  /** Why and when the guard took the rollback over, once it did (the restore-only boot kept failing). */
  let tookOver: { reason: string; at: number } | null = null;
  let takingOver: Promise<void> | null = null;
  /** When the guard last asked Fly to start the Machine (G6). */
  let startedAt: number | null = null;

  /**
   * Starts the Machine when the rollback left it stopped (G6): `machine` is a
   * read of it, or it is read now. Tried again on later watch steps, at most
   * every {@link ROLLBACK_START_RETRY_MS} (unless `force`, right after an update).
   */
  const startIfStopped = async (machine: FlyMachineSnapshot | null, force = false): Promise<void> => {
    if (!deps.client.startMachine) return;
    if (!force && startedAt !== null && now() - startedAt < ROLLBACK_START_RETRY_MS) return;
    const shown = machine ?? await getMachine().catch(() => null);
    if (!shown || !isFlyMachineStopped(shown)) return;
    startedAt = now();
    log(`Machine ${config.machineId} is ${shown.state} after the rollback update; starting it so the restore-only boot runs`);
    try {
      await deps.client.startMachine();
    } catch (error) {
      log(`starting Machine ${config.machineId} failed (${(error as Error).message}); retrying`);
    }
  };

  /** Every read of the Machine records its exits, and whether the rollback's restore-only boot is set up on it. */
  const getMachine = async (): Promise<FlyMachineSnapshot> => {
    const machine = await deps.client.getMachine();
    exitLedger.observe(machine);
    if (rollback && flyRollbackRestorePlan(machine.config)?.toImage === config.fromImage) restoreSeen = true;
    return machine;
  };

  /** Why the guard rolled the update back by itself, once it did. */
  let automatic: { reason: string } | null = null;
  /** When a page last polled with the key: a page counts as open for {@link PAGE_PRESENT_MS}. */
  let pageSeenAt: number | null = null;
  let reachable: { at: number; value: boolean } | null = null;

  const pagePresent = () => pageSeenAt !== null && now() - pageSeenAt < PAGE_PRESENT_MS;

  /**
   * Whether a restore-only boot set up since `startedAt` is stuck: it keeps
   * exiting, or it has run long enough (and always before the deadline)
   * without switching. Null when it is not (yet).
   */
  const restoreBootStuck = (machine: FlyMachineSnapshot, startedAt: string): string | null => {
    const since = Date.parse(startedAt);
    const failed = Number.isFinite(since) ? exitLedger.countSince(since) : 0;
    if (failed >= RESTORE_BOOT_FAILED_EXITS) return `the restore-only boot failed ${failed} times`;
    if (Number.isFinite(since) && now() >= since + RESTORE_BOOT_STALL_MS) {
      return `the restore-only boot did not switch the Machine within ${Math.round(RESTORE_BOOT_STALL_MS / 60_000)} minutes`;
    }
    return null;
  };

  /**
   * Takes over a restore-only boot that keeps failing: left alone, Fly
   * restarts it until it gives up, and the instance serves nothing. The
   * database is always restored before switching back (the previous image
   * would refuse a migrated one), so the Machine is restarted, still on the
   * update's image, in a boot that restores the copy from before the update
   * with the file system alone, then switches to `fromImage` with its own
   * command (rollbackTakeover.ts). When the copy is missing or unreadable it
   * switches nothing and says so on the Machine, which this guard reports.
   */
  const takeOver = async (machine: FlyMachineSnapshot, reason: string): Promise<void> => {
    log(`${reason}; restarting Machine ${config.machineId} to restore the database from the volume itself, then switch to ${config.fromImage}`);
    const requestedAt = new Date(now()).toISOString();
    const update = buildFlyRollbackRestoreBoot(machine, {
      toImage: config.fromImage, token: deps.token, requestedAt, takeover: { reason },
      ...(automatic ? { automatic } : {}),
    });
    try {
      await deps.client.updateMachine(update.body);
    } catch (error) {
      const { outcome } = await reconcileFailedFlySwitch(error, getMachine,
        shown => flyRollbackRestorePlan(shown.config)?.requestedAt === requestedAt || flyMachineAppImage(shown.config) === config.fromImage);
      if (outcome !== 'switched') {
        log(`taking the rollback of Machine ${config.machineId} over failed (${(error as Error).message}); retrying`);
        return;
      }
    }
    tookOver = { reason, at: now() };
    await startIfStopped(null, true);
  };

  const rollbackRecord = (startedAt: string) => ({
    phase: 'rolling_back', action: 'rollback',
    fromImage: config.toImage, toImage: config.fromImage,
    fromVersion: config.toVersion, toVersion: config.fromVersion,
    startedAt,
    ...(automatic ? { automaticRollback: { reason: automatic.reason, at: startedAt } } : {}),
  });

  const rolledBack = (): { status: number; body: unknown } => {
    rollback = { startedAt: new Date(now()).toISOString() };
    log(`rolling Machine ${config.machineId} back from ${config.toImage} to ${config.fromImage}${automatic ? ` automatically, because ${automatic.reason}` : ''}`);
    return { status: 202, body: { update: rollbackRecord(rollback.startedAt) } };
  };

  const rollBack = async (why: { reason: string } | null = null): Promise<{ status: number; body: unknown }> => {
    if (rollback) return { status: 202, body: { update: rollbackRecord(rollback.startedAt) } };
    if (config.toVersion && await deps.instanceVersion().catch(() => null) === config.toVersion) {
      return { status: 409, body: { code: 'UPDATE_RUNNING', error: `The instance came up on ${config.toVersion}: roll back from Settings instead.` } };
    }
    let machine: FlyMachineSnapshot;
    try {
      machine = await getMachine();
    } catch (error) {
      return { status: 502, body: { code: 'FLY_API_FAILED', error: `Reading the Machine failed: ${(error as Error).message}` } };
    }
    const image = flyMachineAppImage(machine.config);
    // A rollback to the previous image is already under way (an earlier request Fly did not confirm, or the CLI's).
    if (flyRollbackRestorePlan(machine.config)?.toImage === config.fromImage) {
      restoreSeen = true;
      return rolledBack();
    }
    if (unconfirmed && image === config.fromImage) return rolledBack();
    if (image !== config.toImage) {
      return { status: 409, body: { code: 'MACHINE_CHANGED', error: `Machine ${config.machineId} no longer runs ${config.toImage}; nothing was changed.` } };
    }
    // The update's image restores the database (if it migrated it) in a restore-only boot, then switches to the previous image.
    const requestedAt = new Date(now()).toISOString();
    const update = buildFlyRollbackRestoreBoot(machine, { toImage: config.fromImage, token: deps.token, requestedAt, ...(why ? { automatic: why } : {}) });
    const accepted = async () => {
      if (why) automatic = why;
      const answer = rolledBack();
      // A Machine Fly had stopped stays stopped after the update: nothing would run the restore-only boot (G6).
      await startIfStopped(null, true);
      return answer;
    };
    try {
      await deps.client.updateMachine(update.body);
    } catch (error) {
      // Not a refusal by itself: Fly may have applied it and the answer been lost.
      const { outcome } = await reconcileFailedFlySwitch(error, getMachine,
        shown => flyRollbackRestorePlan(shown.config)?.requestedAt === requestedAt || flyMachineAppImage(shown.config) === config.fromImage);
      if (outcome === 'switched') return accepted();
      const reason = (error as Error).message;
      if (outcome === 'refused') return { status: 502, body: { code: 'FLY_API_FAILED', error: `Rolling back the Machine image failed: ${reason}. Retry, or roll back from a terminal with ${cli}.` } };
      unconfirmed = true;
      return { status: 502, body: { code: 'FLY_API_FAILED', error: `Fly did not confirm the rollback (${reason}); the Machine may still switch back. Retry to check, or roll back from a terminal with ${cli}.` } };
    }
    return accepted();
  };

  /** A restore-only boot that keeps failing is taken over (once). */
  const watchRestoring = async (machine: FlyMachineSnapshot, startedAt: string): Promise<void> => {
    const stuck = tookOver ? null : restoreBootStuck(machine, startedAt);
    if (!stuck) return;
    takingOver ??= takeOver(machine, stuck).finally(() => { takingOver = null; });
    await takingOver;
  };

  /** How the rollback ended, from the Machine (and /health), or null while it runs. */
  const endedAs = async (machine: FlyMachineSnapshot, progress: ReturnType<typeof flyRollbackProgress>): Promise<GuardRollbackStatus | null> => {
    const image = flyMachineAppImage(machine.config);
    const because = automatic ? { automatic: automatic.reason } : {};
    const refusal = progress === 'restoring' ? takeoverRefusal(machine) : null;
    if (refusal) return { phase: 'failed', image, message: refusal, ...because };
    if (tookOver && progress === 'restoring' && exitLedger.countSince(tookOver.at + 1) >= RESTORE_BOOT_FAILED_EXITS) {
      return {
        phase: 'failed', image, ...because,
        message: `The rollback to ${config.fromVersion ?? config.fromImage} could not be finished: the restore-only boot failed, and so did the guard's own restore of the database. `
          + `The Machine was left as it is. See \`fly logs --app ${config.app}\`, then roll back from a terminal with ${cli}.`,
      };
    }
    if (progress === 'switched' && machine.state === 'started' && await instanceHealthy().catch(() => false)) {
      return { phase: 'rolled_back', image: config.fromImage, ...because };
    }
    // Back on toImage counts as put back only once the restore-only boot was seen set up and then left: a read
    // before Fly applied it still shows toImage as it was (G2). Before the instance's own switch (a watching
    // guard starts first) likewise, until the Machine restarted since.
    const restarted = restoreSeen || (!!config.watch?.instanceId && !!machine.instance_id && machine.instance_id !== config.watch.instanceId);
    if (progress === 'aborted' && restarted) {
      return {
        phase: 'failed', image, ...because,
        message: `The rollback to ${config.fromImage} was not made: the restore-only boot could not make the database fit it and put the Machine back on ${config.toImage}. `
          + `Settings → About/Updates and \`fly logs\` say why; once the database is restored, roll back from a terminal with ${cli}.`,
      };
    }
    if (progress === 'changed') {
      return { phase: 'failed', image, message: `Machine ${config.machineId} no longer runs ${config.toImage} or ${config.fromImage}: something else changed it during the rollback.`, ...because };
    }
    return null;
  };

  /** Where the rollback stands, from the Machines API and the instance's /health only; null without one. */
  const rollbackStatus = async (): Promise<GuardRollbackStatus | null> => {
    if (!rollback) return null;
    if (ended) return ended.status;
    const machine = await getMachine();
    const progress = flyRollbackProgress(machine, { fromImage: config.toImage, toImage: config.fromImage });
    if (progress === 'restoring' && !takeoverRefusal(machine)) await watchRestoring(machine, rollback.startedAt);
    const status = await endedAs(machine, progress);
    // Under way, with the Machine stopped: Fly will not start it by itself (G6).
    if (!status && isFlyMachineStopped(machine)) await startIfStopped(machine);
    if (!status) return { phase: 'rolling_back', image: flyMachineAppImage(machine.config), ...(automatic ? { automatic: automatic.reason } : {}) };
    ended = { status, at: now() };
    log(status.phase === 'failed' ? status.message : `Machine ${config.machineId} is back on ${config.fromImage} and answers`);
    return status;
  };

  let probing: Promise<boolean> | null = null;
  const probe = (): Promise<boolean> => {
    probing ??= instanceReachable().catch(() => false).then(value => {
      reachable = { at: now(), value };
      return value;
    }).finally(() => { probing = null; });
    return probing;
  };
  /**
   * Whether the instance answers at all. Only the first request waits for the
   * probe (a few seconds at most, and one probe for every request waiting);
   * after that a stale answer is probed again, but waited for only briefly
   * before the last answer is used, so no request waits on an instance that
   * hangs (G5). The guard's sampling keeps it fresh in between.
   */
  const isReachable = async (): Promise<boolean> => {
    if (!reachable) return probe();
    if (now() - reachable.at < REACHABLE_TTL_MS) return reachable.value;
    const last = reachable.value;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(last), REACHABLE_STALE_WAIT_MS); });
    try {
      return await Promise.race([probe(), waited]);
    } finally {
      clearTimeout(timer);
    }
  };

  const keyed = (body: unknown): boolean => {
    const ok = keyMatches(isRecord(body) ? body.key : undefined, config.keyHash);
    if (ok) pageSeenAt = now();
    return ok;
  };
  const guardPage = () => renderRollbackGuardPage({ ...config, guardMachineId: deps.guardMachineId ?? null });
  const KEY_INVALID: RollbackGuardAnswer = { status: 403, body: { code: 'GUARD_KEY_INVALID', error: 'The rollback key is not the one this update issued.' } };

  const auto = createAutoRollback({
    config, client: { getMachine }, exits: exitLedger, now, log, pagePresent,
    rollingBack: () => rollback !== null,
    rollBack: why => rollBack(why),
  });

  const routes: Record<string, (req: { body: unknown }) => Promise<RollbackGuardAnswer> | RollbackGuardAnswer> = {
    [`POST ${ROLLBACK_GUARD_PATH}/rollback/status`]: async req => {
      if (!keyed(req.body)) return KEY_INVALID;
      try {
        return { status: 200, body: { rollback: await rollbackStatus(), update: auto.status() } };
      } catch (error) {
        return { status: 502, body: { code: 'FLY_API_FAILED', error: `Reading the Machine failed: ${(error as Error).message}` } };
      }
    },
    [`GET ${ROLLBACK_GUARD_PATH}`]: () => ({
      status: 200, body: { guard: true, machineId: config.machineId, fromImage: config.fromImage, toImage: config.toImage, rolledBack: rollback !== null },
    }),
    [`POST ${ROLLBACK_GUARD_PATH}/rollback`]: req => {
      if (!keyed(req.body)) return KEY_INVALID;
      // One rollback at a time; a retry while it runs gets the same answer.
      inFlight ??= rollBack().finally(() => { inFlight = null; });
      return inFlight;
    },
    [`POST ${ROLLBACK_GUARD_PATH}/keep-waiting`]: req => (keyed(req.body) ? auto.keepWaiting() : KEY_INVALID),
    [`GET ${ROLLBACK_GUARD_PATH}/page`]: () => ({ status: 200, body: null, html: guardPage() }),
  };

  /** How long the guard stays: a rollback under way, or an update not up yet, keeps it past its own deadline. */
  const deadline = (): number => {
    const started = rollback ? Date.parse(rollback.startedAt) : NaN;
    if (rollback && !ended && Number.isFinite(started)) {
      // Until it could take a stuck rollback over and see how that ended.
      return Math.max(config.deadlineAt, started + RESTORE_BOOT_STALL_MS + RESTORE_BOOT_TAKEOVER_MARGIN_MS, (tookOver?.at ?? 0) + RESTORE_BOOT_TAKEOVER_MARGIN_MS);
    }
    const due = auto.due();
    return due ? Math.max(config.deadlineAt, due.at + AUTO_ROLLBACK_RETRY_MS * 4) : config.deadlineAt;
  };

  return {
    async handle(req): Promise<RollbackGuardAnswer> {
      const route = routes[`${req.method} ${req.path}`];
      if (route) return route(req);
      // While the instance cannot answer, nothing is replayed to it (the proxy would wait on it, and a page,
      // its service worker and its scripts with it): a page load gets the rollback page, and every other
      // request a 503 at once.
      if (!isRollbackGuardPath(req.path) && !await isReachable()) {
        if (req.navigation && req.method === 'GET') {
          return { status: 503, body: null, html: guardPage(), headers: { 'Retry-After': '10' } };
        }
        return unreachableAnswer(req.path);
      }
      // Not the guard's: the proxy replays it to the instance. The 503 is only seen if it does not.
      return { ...RESTARTING_ANSWER, headers: { ...RESTARTING_ANSWER.headers, 'fly-replay': `instance=${config.machineId}` } };
    },
    reachable: isReachable,
    async sample() {
      if (!reachable || now() - reachable.at >= REACHABLE_TTL_MS) void probe();
      await getMachine().catch(() => undefined);
    },
    async watch() {
      if (now() >= deadline()) {
        log('deadline reached; exiting');
        return true;
      }
      if (!rollback) {
        const version = await deps.instanceVersion().catch(() => null);
        if (version && config.toVersion && version === config.toVersion) {
          auto.markUp();
          log(`instance came up on ${version}; exiting`);
          return true;
        }
        await auto.watch().catch(error => log(`watching the update failed: ${(error as Error).message}`));
      }
      if (!rollback) return false;
      // The image rolled back to may report no version: the Machine and /health tell instead.
      await rollbackStatus().catch(() => null);
      if (ended && now() - ended.at >= ROLLBACK_GUARD_LINGER_MS) {
        log('the rollback ended; exiting');
        return true;
      }
      return false;
    },
  };
}
