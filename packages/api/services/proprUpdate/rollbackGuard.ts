import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  FLY_ROLE_METADATA_KEY,
  FLY_UPDATE_GUARD_ROLE,
  FlyUpdateApiError,
  buildFlyMachineRollbackSwitch,
  buildFlyRollbackRestoreBoot,
  flyMachineAppImage,
  flyPublicUrl,
  flyRollbackProgress,
  flyRollbackRestorePlan,
  flyTokenAuthorization,
  reconcileFailedFlySwitch,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
  type FlyRollbackRestoreToken,
} from '@propr/shared';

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
 *  - answers 503 only when the instance cannot be reached (it is restarting);
 *  - tells the page how a rollback it ran (or watches) ended, on
 *    `POST /api/updates/fly/guard/rollback/status` with the same key, from
 *    the Machines API and the instance's /health answering: the image rolled
 *    back to may predate the version in /health and every update endpoint,
 *    so the page cannot ask it (#4118). A rollback from Settings starts a
 *    guard of its own on the image it leaves, for this alone;
 *  - takes the rollback over when the restore-only boot keeps failing (F3):
 *    after {@link RESTORE_BOOT_FAILED_EXITS} exits of it that nobody asked
 *    for, or once it has run {@link RESTORE_BOOT_STALL_MS} without switching
 *    (a rollback under way keeps the guard up until then), it switches the Machine to
 *    the previous image with its own command itself. Fly would otherwise
 *    restart that boot until it gives up, and the instance stays down;
 *  - exits once the instance reports the new version, a minute after a
 *    rollback it ran (or watches) ended, or at its deadline; `auto_destroy`
 *    then removes it.
 *
 * Only `@propr/shared` and Node built-ins are imported: the guard must start
 * in a few hundred milliseconds and needs neither the database nor Redis.
 */

export const ROLLBACK_GUARD_PATH = '/api/updates/fly/guard';
export const ROLLBACK_GUARD_ENV = 'PROPR_UPDATE_GUARD';
/** The compiled entry in the app image (see docker/Dockerfile.app.prod: dist/ under /usr/src/app). */
export const ROLLBACK_GUARD_ENTRY = '/usr/src/app/dist/packages/api/services/proprUpdate/rollbackGuardMain.js';
export const ROLLBACK_GUARD_ROLE = FLY_UPDATE_GUARD_ROLE;
/** The largest request body the Fly proxy replays (`fly-replay`); a larger one is forwarded by the guard itself. */
export const FLY_REPLAY_MAX_BODY_BYTES = 1024 * 1024;
/** How long the guard offers a rollback after the switch. The page gives up waiting after five minutes. */
export const ROLLBACK_GUARD_LIFETIME_MS = 30 * 60_000;

export interface RollbackGuardConfig {
  app: string;
  /** The Machine being updated. */
  machineId: string;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  /** sha256 (hex) of the one-time rollback key. */
  keyHash: string;
  /** The port the instance (and this guard) listens on. */
  port: number;
  /** Epoch ms after which the guard exits. */
  deadlineAt: number;
  /** The Fly secret holding the guard's token, which the rollback's restore-only boot reads too. */
  tokenSecret?: string | null;
  /** The image the guard runs; `fromImage` when not set. */
  image?: string;
  /**
   * A guard that only watches a rollback the instance itself starts (from
   * Settings) to `fromImage`: when it was asked for, and the Machine's
   * instance id before it, so a Machine back on `toImage` counts as a refused
   * rollback only once it restarted since.
   */
  watch?: { rollbackStartedAt: string; instanceId: string | null };
}

/** How a rollback a guard ran (or watches) stands, for the page. */
export type GuardRollbackStatus =
  | { phase: 'rolling_back'; image: string | null }
  /** The Machine runs the image rolled back to, with its own command, and the instance answers /health. */
  | { phase: 'rolled_back'; image: string }
  /** The restore-only boot refused the database (the Machine is back on the image it ran), or something else changed it. */
  | { phase: 'failed'; image: string | null; message: string };

/** What the update returns to the administrator's page: where the guard is, and the key it accepts. */
export interface RollbackGuardHandle {
  machineId: string;
  url: string;
  key: string;
  expiresAt: string;
}

export function hashRollbackKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function keyMatches(key: unknown, keyHash: string): boolean {
  if (typeof key !== 'string' || !key) return false;
  const given = Buffer.from(hashRollbackKey(key), 'hex');
  const expected = Buffer.from(keyHash, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The instance's HTTP services on the port the guard listens on, without
 * health checks or autostop, so the proxy routes to the guard while the
 * instance is down. A service on another port is left out: the guard could
 * not answer there, so it would only take traffic from the instance.
 */
export function rollbackGuardServices(config: JsonRecord | undefined): { services: JsonRecord[]; port: number } | null {
  const services = Array.isArray(config?.services) ? config.services.filter(isRecord) : [];
  const http = services.filter(service => typeof service.internal_port === 'number');
  if (http.length === 0) return null;
  const port = http[0].internal_port as number;
  return {
    port,
    services: http.filter(service => service.internal_port === port).map(service => {
      const rest: JsonRecord = { ...service };
      delete rest.checks;
      return { ...rest, autostop: 'off', autostart: false, min_machines_running: 0 };
    }),
  };
}

/**
 * The Fly token in the app secret `secretName`, from the env var Fly sets
 * from it in every Machine of the app (a container: when its `secrets` lists it).
 */
export function readFlyTokenSecret(env: NodeJS.ProcessEnv, secretName: string): string {
  const token = env[secretName]?.trim();
  if (!token) throw new Error(`The Fly secret ${secretName} is not set in this Machine's environment`);
  return token;
}

/** Body for `POST /v1/apps/<app>/machines`; null when the instance has no HTTP service to answer on. */
export function buildRollbackGuardMachine(input: {
  machine: FlyMachineSnapshot;
  config: Omit<RollbackGuardConfig, 'port'>;
  /**
   * The token the guard rolls back with: a Fly secret, by name. Its value is
   * never put in the guard's config, where `fly machine status -d` (or any
   * reader of the app's Machines) would show it. Fly sets every app secret as
   * an env var of each Machine, so the guard reads `process.env[secretName]`
   * ({@link readFlyTokenSecret}). It is never mounted with
   * `files[].secret_name`: Fly decodes such a secret as base64, and a raw
   * token is not, so Fly destroyed the guard before it started.
   */
  token: { secretName: string };
}): { body: JsonRecord; port: number } | null {
  const routed = rollbackGuardServices(input.machine.config);
  if (!routed) return null;
  if (!input.token?.secretName) throw new Error('The rollback guard reads its Fly token from a Fly secret; none was named');
  const config: RollbackGuardConfig = { ...input.config, port: routed.port, tokenSecret: input.token.secretName };
  return {
    port: routed.port,
    body: {
      ...(input.machine.region ? { region: input.machine.region } : {}),
      skip_launch: false,
      config: {
        image: input.config.image ?? input.config.fromImage,
        init: { exec: ['node', ROLLBACK_GUARD_ENTRY] },
        env: { [ROLLBACK_GUARD_ENV]: JSON.stringify(config), NODE_ENV: 'production' },
        services: routed.services,
        guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 },
        restart: { policy: 'no' },
        auto_destroy: true,
        metadata: { [FLY_ROLE_METADATA_KEY]: ROLLBACK_GUARD_ROLE, 'propr-update-guard-for': input.machine.id },
      },
    },
  };
}

/** The app-level Machines API calls the guard's lifecycle needs. */
export interface FlyAppMachinesClient {
  createMachine(body: JsonRecord): Promise<FlyMachineSnapshot>;
  waitStarted(machine: FlyMachineSnapshot, timeoutSeconds: number): Promise<void>;
  destroyMachine(machineId: string): Promise<void>;
  /**
   * Sets the app secret `name` (`POST /v1/apps/<app>/secrets/<name>`), without
   * a deploy: Machines created or updated later read it by name.
   */
  setAppSecret(name: string, value: string): Promise<void>;
  /** Removes the app secret `name`; nothing when there is none. */
  deleteAppSecret(name: string): Promise<void>;
}

export function createFlyAppMachinesClient(options: { app: string; token: string; baseUrl: string; fetchImpl?: typeof fetch }): FlyAppMachinesClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const authorization = flyTokenAuthorization(options.token);
  const app = `${options.baseUrl.replace(/\/+$/, '')}/v1/apps/${encodeURIComponent(options.app)}`;
  const base = `${app}/machines`;
  const call = async (method: string, path: string, body?: unknown, options: { timeoutMs?: number; root?: string } = {}): Promise<string> => {
    const { timeoutMs = 60_000, root = base } = options;
    const response = await fetchImpl(`${root}${path}`, {
      method,
      headers: { Authorization: authorization, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) throw new FlyUpdateApiError(response.status, `Fly Machines API ${method} ${root === base ? "machines" : ""}${path} failed with HTTP ${response.status}${text.trim() ? `: ${text.trim().slice(0, 200)}` : ''}`);
    return text;
  };
  return {
    async createMachine(body) {
      const parsed = JSON.parse(await call('POST', '', body)) as FlyMachineSnapshot;
      if (!parsed || typeof parsed.id !== 'string') throw new FlyUpdateApiError(200, 'Fly Machines API did not return the new Machine');
      return parsed;
    },
    async waitStarted(machine, timeoutSeconds) {
      const query = new URLSearchParams({ state: 'started', timeout: String(timeoutSeconds) });
      if (machine.instance_id) query.set('instance_id', machine.instance_id);
      await call('GET', `/${encodeURIComponent(machine.id)}/wait?${query}`, undefined, { timeoutMs: (timeoutSeconds + 10) * 1000 });
    },
    async destroyMachine(machineId) {
      await call('DELETE', `/${encodeURIComponent(machineId)}?force=true`);
    },
    async setAppSecret(name, value) {
      // The value goes in the request body only; the error message never carries it (Fly does not echo it).
      await call('POST', `/secrets/${encodeURIComponent(name)}`, { value }, { timeoutMs: 30_000, root: app });
    },
    async deleteAppSecret(name) {
      try {
        await call('DELETE', `/secrets/${encodeURIComponent(name)}`, undefined, { timeoutMs: 30_000, root: app });
      } catch (error) {
        if (!(error instanceof FlyUpdateApiError && error.status === 404)) throw error;
      }
    },
  };
}

/** Starts the guard Machine for an update; null when the instance has no HTTP service it could answer on. */
export async function launchRollbackGuard(input: {
  client: FlyAppMachinesClient;
  app: string;
  machine: FlyMachineSnapshot;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  token: { secretName: string };
  now: number;
  /** Only watch the rollback to `fromImage` the instance is about to start, from the image it runs (`toImage`). */
  watchRollback?: boolean;
}): Promise<RollbackGuardHandle | null> {
  const key = randomBytes(32).toString('base64url');
  const deadlineAt = input.now + ROLLBACK_GUARD_LIFETIME_MS;
  const built = buildRollbackGuardMachine({
    machine: input.machine,
    token: input.token,
    config: {
      app: input.app, machineId: input.machine.id, fromImage: input.fromImage, toImage: input.toImage,
      fromVersion: input.fromVersion, toVersion: input.toVersion, keyHash: hashRollbackKey(key), deadlineAt,
      ...(input.watchRollback
        ? { image: input.toImage, watch: { rollbackStartedAt: new Date(input.now).toISOString(), instanceId: input.machine.instance_id ?? null } }
        : {}),
    },
  });
  if (!built) return null;
  const guard = await input.client.createMachine(built.body);
  try {
    // The rollback must be reachable before the instance goes down.
    await input.client.waitStarted(guard, 60);
  } catch (error) {
    await input.client.destroyMachine(guard.id).catch(() => undefined);
    throw error;
  }
  return { machineId: guard.id, url: flyPublicUrl(input.app), key, expiresAt: new Date(deadlineAt).toISOString() };
}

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
  now?: () => number;
  exit?: () => void;
  log?: (message: string) => void;
}

export interface RollbackGuardAnswer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface RollbackGuard {
  /** Guard requests are answered here; every other request is replayed to the instance. */
  handle(req: { method: string; path: string; body: unknown }): Promise<RollbackGuardAnswer>;
  /** One watch step; resolves true when the guard is done. */
  watch(): Promise<boolean>;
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

/** Unrequested exits of a restore-only boot after which the guard switches the Machine itself (F3). */
export const RESTORE_BOOT_FAILED_EXITS = 3;
/** How long a restore-only boot may run without switching before the guard switches the Machine itself. */
export const RESTORE_BOOT_STALL_MS = 10 * 60_000;
/**
 * How long a guard stays after it could take a stuck rollback over, to see
 * how it ends: a rollback started near the deadline moves the deadline out.
 */
export const RESTORE_BOOT_TAKEOVER_MARGIN_MS = 5 * 60_000;

/**
 * The exits since `sinceMs` that nobody asked for (a crash, an exit code
 * other than 0, an OOM kill), from the events the Machines API lists with a
 * Machine. A stop Fly made for an update, or an exit 0, is not one.
 */
export function flyMachineFailedExitsSince(machine: FlyMachineSnapshot, sinceMs: number): number {
  const events = Array.isArray(machine.events) ? machine.events : [];
  return events.filter(event => {
    if (!isRecord(event) || event.type !== 'exit' || typeof event.timestamp !== 'number' || event.timestamp < sinceMs) return false;
    const exit = isRecord(event.request) && isRecord(event.request.exit_event) ? event.request.exit_event : null;
    if (!exit || exit.requested_stop === true) return false;
    const code = typeof exit.exit_code === 'number' ? exit.exit_code : exit.guest_exit_code;
    return exit.oom_killed === true || (typeof code === 'number' && code !== 0);
  }).length;
}

/** The guard's decisions, without the HTTP server (tested directly). */
export function createRollbackGuard(deps: RollbackGuardDeps): RollbackGuard {
  const { config } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (message => console.log(`[update-guard] ${message}`));
  let rollback: { startedAt: string } | null = config.watch ? { startedAt: config.watch.rollbackStartedAt } : null;
  /** The restore-only boot was seen set up (or this guard's own switch to it was accepted). */
  let restoreSeen = false;
  /** How the rollback ended, once it did. */
  let ended: { status: GuardRollbackStatus; at: number } | null = null;
  const instanceHealthy = deps.instanceHealthy ?? (async () => (await deps.instanceVersion()) !== null);
  /** A rollback request Fly never answered: the Machine may have been rolled back all the same. */
  let unconfirmed = false;
  let inFlight: Promise<{ status: number; body: unknown }> | null = null;
  /** Why the guard switched the Machine itself, once it did (the restore-only boot kept failing). */
  let tookOver: string | null = null;
  let takingOver: Promise<void> | null = null;

  /**
   * Whether a restore-only boot set up since `startedAt` is stuck: it keeps
   * exiting, or it has run long enough (and always before the deadline)
   * without switching. Null when it is not (yet).
   */
  const restoreBootStuck = (machine: FlyMachineSnapshot, startedAt: string): string | null => {
    const since = Date.parse(startedAt);
    const exits = Number.isFinite(since) ? flyMachineFailedExitsSince(machine, since) : 0;
    if (exits >= RESTORE_BOOT_FAILED_EXITS) return `the restore-only boot failed ${exits} times`;
    if (Number.isFinite(since) && now() >= since + RESTORE_BOOT_STALL_MS) {
      return `the restore-only boot did not switch the Machine within ${Math.round(RESTORE_BOOT_STALL_MS / 60_000)} minutes`;
    }
    return null;
  };

  /**
   * Switches the Machine to the previous image with its own command (no
   * PROPR_UPDATE_ROLLBACK), as the restore-only boot would have: left alone,
   * Fly restarts that boot until it gives up, and the instance serves nothing.
   * The database is left as it is; the copy taken before the update migrated
   * it stays on the volume.
   */
  const takeOver = async (machine: FlyMachineSnapshot, reason: string): Promise<void> => {
    log(`${reason}; switching Machine ${config.machineId} to ${config.fromImage} without it`);
    const update = buildFlyMachineRollbackSwitch(machine, config.fromImage);
    try {
      await deps.client.updateMachine(update.body);
    } catch (error) {
      const { outcome } = await reconcileFailedFlySwitch(error, () => deps.client.getMachine(),
        shown => !flyRollbackRestorePlan(shown.config) && flyMachineAppImage(shown.config) === config.fromImage);
      if (outcome !== 'switched') {
        log(`switching Machine ${config.machineId} to ${config.fromImage} failed (${(error as Error).message}); retrying`);
        return;
      }
    }
    tookOver = reason;
  };

  const rollbackRecord = (startedAt: string) => ({
    phase: 'rolling_back', action: 'rollback',
    fromImage: config.toImage, toImage: config.fromImage,
    fromVersion: config.toVersion, toVersion: config.fromVersion,
    startedAt,
  });

  const rolledBack = (): { status: number; body: unknown } => {
    rollback = { startedAt: new Date(now()).toISOString() };
    restoreSeen = true;
    log(`rolled Machine ${config.machineId} back from ${config.toImage} to ${config.fromImage}`);
    return { status: 202, body: { update: rollbackRecord(rollback.startedAt) } };
  };

  const rollBack = async (): Promise<{ status: number; body: unknown }> => {
    if (rollback) return { status: 202, body: { update: rollbackRecord(rollback.startedAt) } };
    if (config.toVersion && await deps.instanceVersion().catch(() => null) === config.toVersion) {
      return { status: 409, body: { code: 'UPDATE_RUNNING', error: `The instance came up on ${config.toVersion}: roll back from Settings instead.` } };
    }
    let machine: FlyMachineSnapshot;
    try {
      machine = await deps.client.getMachine();
    } catch (error) {
      return { status: 502, body: { code: 'FLY_API_FAILED', error: `Reading the Machine failed: ${(error as Error).message}` } };
    }
    const image = flyMachineAppImage(machine.config);
    // A rollback to the previous image is already under way (an earlier request Fly did not confirm, or the CLI's).
    if (flyRollbackRestorePlan(machine.config)?.toImage === config.fromImage) return rolledBack();
    if (unconfirmed && image === config.fromImage) return rolledBack();
    if (image !== config.toImage) {
      return { status: 409, body: { code: 'MACHINE_CHANGED', error: `Machine ${config.machineId} no longer runs ${config.toImage}; nothing was changed.` } };
    }
    // The update's image restores the database (if it migrated it) in a restore-only boot, then switches to the previous image.
    const requestedAt = new Date(now()).toISOString();
    const update = buildFlyRollbackRestoreBoot(machine, { toImage: config.fromImage, token: deps.token, requestedAt });
    try {
      await deps.client.updateMachine(update.body);
    } catch (error) {
      // Not a refusal by itself: Fly may have applied it and the answer been lost.
      const { outcome } = await reconcileFailedFlySwitch(error, () => deps.client.getMachine(),
        shown => flyRollbackRestorePlan(shown.config)?.requestedAt === requestedAt || flyMachineAppImage(shown.config) === config.fromImage);
      if (outcome === 'switched') return rolledBack();
      const reason = (error as Error).message;
      if (outcome === 'refused') return { status: 502, body: { code: 'FLY_API_FAILED', error: `Rolling back the Machine image failed: ${reason}` } };
      unconfirmed = true;
      return { status: 502, body: { code: 'FLY_API_FAILED', error: `Fly did not confirm the rollback (${reason}); the Machine may still switch back. Retry to check.` } };
    }
    return rolledBack();
  };

  /** Where the rollback stands, from the Machines API and the instance's /health only; null without one. */
  const rollbackStatus = async (): Promise<GuardRollbackStatus | null> => {
    if (!rollback) return null;
    if (ended) return ended.status;
    const machine = await deps.client.getMachine();
    const image = flyMachineAppImage(machine.config);
    const progress = flyRollbackProgress(machine, { fromImage: config.toImage, toImage: config.fromImage });
    if (progress === 'restoring') {
      restoreSeen = true;
      const stuck = tookOver ? null : restoreBootStuck(machine, rollback.startedAt);
      if (stuck) {
        takingOver ??= takeOver(machine, stuck).finally(() => { takingOver = null; });
        await takingOver;
      }
    }
    // Before the instance's own switch (a watching guard starts first), the Machine still runs toImage as it did.
    const restarted = restoreSeen || (!!config.watch?.instanceId && !!machine.instance_id && machine.instance_id !== config.watch.instanceId);
    let status: GuardRollbackStatus | null = null;
    if (progress === 'switched' && machine.state === 'started' && await instanceHealthy().catch(() => false)) {
      status = { phase: 'rolled_back', image: config.fromImage };
    } else if (progress === 'aborted' && restarted) {
      status = { phase: 'failed', image, message: `The rollback to ${config.fromImage} was not made: the restore-only boot could not make the database fit it and put the Machine back on ${config.toImage}. Settings → About/Updates and \`fly logs\` say why.` };
    } else if (progress === 'changed') {
      status = { phase: 'failed', image, message: `Machine ${config.machineId} no longer runs ${config.toImage} or ${config.fromImage}: something else changed it during the rollback.` };
    }
    if (status) {
      ended = { status, at: now() };
      log(status.phase === 'rolled_back' ? `Machine ${config.machineId} is back on ${config.fromImage} and answers` : status.message);
      return status;
    }
    return { phase: 'rolling_back', image };
  };

  return {
    async handle(req) {
      if (req.path === `${ROLLBACK_GUARD_PATH}/rollback/status` && req.method === 'POST') {
        const key = isRecord(req.body) ? req.body.key : undefined;
        if (!keyMatches(key, config.keyHash)) return { status: 403, body: { code: 'GUARD_KEY_INVALID', error: 'The rollback key is not the one this update issued.' } };
        try {
          return { status: 200, body: { rollback: await rollbackStatus() } };
        } catch (error) {
          return { status: 502, body: { code: 'FLY_API_FAILED', error: `Reading the Machine failed: ${(error as Error).message}` } };
        }
      }
      if (req.path === ROLLBACK_GUARD_PATH && req.method === 'GET') {
        return { status: 200, body: { guard: true, machineId: config.machineId, fromImage: config.fromImage, toImage: config.toImage, rolledBack: rollback !== null } };
      }
      if (req.path === `${ROLLBACK_GUARD_PATH}/rollback` && req.method === 'POST') {
        const key = isRecord(req.body) ? req.body.key : undefined;
        if (!keyMatches(key, config.keyHash)) return { status: 403, body: { code: 'GUARD_KEY_INVALID', error: 'The rollback key is not the one this update issued.' } };
        // One rollback at a time; a retry while it runs gets the same answer.
        inFlight ??= rollBack().finally(() => { inFlight = null; });
        return inFlight;
      }
      // Not the guard's: the proxy replays it to the instance. The 503 is only seen if it does not.
      return { ...RESTARTING_ANSWER, headers: { ...RESTARTING_ANSWER.headers, 'fly-replay': `instance=${config.machineId}` } };
    },
    async watch() {
      // A rollback under way keeps the guard until it could take it over and see how that ended.
      const started = rollback ? Date.parse(rollback.startedAt) : NaN;
      const deadlineAt = rollback && !ended && Number.isFinite(started)
        ? Math.max(config.deadlineAt, started + RESTORE_BOOT_STALL_MS + RESTORE_BOOT_TAKEOVER_MARGIN_MS)
        : config.deadlineAt;
      if (now() >= deadlineAt) {
        log('deadline reached; exiting');
        return true;
      }
      if (rollback) {
        // The image rolled back to may report no version: the Machine and /health tell instead.
        await rollbackStatus().catch(() => null);
        if (ended && now() - ended.at >= ROLLBACK_GUARD_LINGER_MS) {
          log('the rollback ended; exiting');
          return true;
        }
        return false;
      }
      const version = await deps.instanceVersion().catch(() => null);
      if (version && config.toVersion && version === config.toVersion) {
        log(`instance came up on ${version}; exiting`);
        return true;
      }
      return false;
    },
  };
}
