import {
  FLY_UPDATE_PIN_NOTE,
  FLY_UPDATE_TOKEN_ENV,
  IDLE_STATUS_REDIS_KEY,
  PROPR_AIR_GAPPED_ENV,
  PROPR_APP_IMAGE_REPOSITORY,
  PROPR_VERSION,
  FlyUpdateApiError,
  buildFlyMachineImageUpdate,
  buildFlyMachineRollback,
  compareStableVersions,
  createFlyMachineUpdateClient,
  flyMachineAppImage,
  flyMachinePreviousImage,
  isStableVersion,
  normalizeStableVersion,
  parseIdleShutdownStatus,
  proprAppImage,
  proprAppImageExists,
  proprImageVersion,
  updateTargetProblem,
  classifyUpdateRunningWork,
  type FlyMachineUpdateClient,
  type IdleBlocker,
} from '@propr/shared';
import type { ReleaseChecker } from './releaseChecker.js';
import type { FlyUpdateRecord, UpdateStore } from './updateStore.js';

/**
 * One-click update of a Fly deployment to a newer ProPR release (#4118). The
 * instance switches its own Machine's ProPR image through the Machines API
 * (`POST /v1/apps/<app>/machines/<id>`, `skip_launch: false`); Fly restarts
 * the Machine, migrations run on boot as on every deploy, and the new process
 * marks the update completed (see {@link reconcileFlyUpdateAtBoot}).
 *
 * Kept free of Express so the rules (stable only, no downgrade, running work,
 * token, registry check, rollback) are tested with a stubbed Machines API.
 */

/** Fly secret `propr deploy fly --idle-shutdown` stores: also an app-scoped deploy token. */
const FLY_MACHINE_STOP_TOKEN_ENV = 'PROPR_FLY_MACHINE_STOP_TOKEN';
/** The Machines API as seen from inside a Fly Machine (private network). */
export const FLY_INTERNAL_MACHINES_API_URL = 'http://_api.internal:4280';

/** The idle detector publishes every 30 s; older than this, the status no longer says what is running. */
const IDLE_STATUS_MAX_AGE_MS = 2 * 60 * 1000;

export interface FlyUpdateContext {
  app: string;
  machineId: string;
  imageRef: string | null;
  /** A Fly dashboard launch (one container, token stored on the volume) rather than `propr deploy fly`. */
  dashboardLaunch: boolean;
}

/** The Fly Machine this process runs on, or null off Fly. */
export function resolveFlyUpdateContext(env: NodeJS.ProcessEnv): FlyUpdateContext | null {
  const app = env.FLY_APP_NAME?.trim();
  const machineId = env.FLY_MACHINE_ID?.trim();
  if (!app || !machineId) return null;
  return {
    app,
    machineId,
    imageRef: env.FLY_IMAGE_REF?.trim() || null,
    dashboardLaunch: env.PROPR_FLY_LAUNCH?.trim() === '1',
  };
}

export type FlyTokenSource = 'fly_secret' | 'volume' | 'idle_stop_token';

export interface FlyTokenCandidate {
  source: FlyTokenSource;
  token: string;
}

/**
 * Tokens that may update this Machine, most specific first. The agent-runtime
 * token is never used: it is often org-wide. The idle-stop token is the
 * app-scoped deploy token `propr deploy fly` created, and every candidate is
 * verified against this app's Machine before it is used.
 */
export function flyTokenCandidates(env: NodeJS.ProcessEnv, store: Pick<UpdateStore, 'readToken'>): FlyTokenCandidate[] {
  const candidates: FlyTokenCandidate[] = [];
  const secret = env[FLY_UPDATE_TOKEN_ENV]?.trim();
  if (secret) candidates.push({ source: 'fly_secret', token: secret });
  const stored = store.readToken();
  if (stored) candidates.push({ source: 'volume', token: stored });
  const stop = env[FLY_MACHINE_STOP_TOKEN_ENV]?.trim();
  if (stop) candidates.push({ source: 'idle_stop_token', token: stop });
  return candidates;
}

export type FlyUpdateErrorCode =
  | 'NOT_FLY'
  | 'AIR_GAPPED'
  | 'NO_RELEASE'
  | 'INVALID_TARGET'
  | 'RUNNING_WORK'
  | 'TOKEN_REQUIRED'
  | 'TOKEN_INSUFFICIENT'
  | 'NOT_PROPR_IMAGE'
  | 'IMAGE_NOT_FOUND'
  | 'REGISTRY_UNAVAILABLE'
  | 'NO_ROLLBACK_IMAGE'
  | 'FLY_API_FAILED';

export class FlyUpdateError extends Error {
  constructor(
    readonly code: FlyUpdateErrorCode,
    readonly httpStatus: number,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FlyUpdateError';
  }
}

export interface RunningWorkCheck {
  /** Null when the idle detector's status is missing or stale, so what is running is unknown. */
  blockers: IdleBlocker[] | null;
  /** Work sources the detector failed to read in a fresh status: running work there is unknown too. */
  unreadable: IdleBlocker[];
}

interface StatusReader {
  get(key: string): Promise<string | null>;
}

/** Work a restart would interrupt, from the idle detector's status (the same signals idle shutdown drains on). */
export async function readRunningWork(redis: StatusReader, now: number = Date.now()): Promise<RunningWorkCheck> {
  try {
    const raw = await redis.get(IDLE_STATUS_REDIS_KEY);
    const status = raw ? parseIdleShutdownStatus(JSON.parse(raw)) : null;
    if (!status || now - Date.parse(status.checkedAt) > IDLE_STATUS_MAX_AGE_MS) return { blockers: null, unreadable: [] };
    const work = classifyUpdateRunningWork(status.blockers);
    return { blockers: work.running, unreadable: work.unreadable };
  } catch {
    return { blockers: null, unreadable: [] };
  }
}

/**
 * Refuses a restart (update or rollback) while work is running or cannot be
 * read, unless the administrator confirmed it. `action` names what is
 * confirmed, so the prompt and its retry stay on the same operation.
 */
export function requireRunningWorkConfirmed(work: RunningWorkCheck, confirmed: boolean, action: 'update' | 'rollback'): void {
  if (confirmed) return;
  const verb = action === 'rollback' ? 'roll back' : 'update';
  if (work.blockers === null) {
    throw new FlyUpdateError('RUNNING_WORK', 409, `What is running could not be read, so the restart could interrupt work. Confirm to ${verb} anyway.`, { blockers: null, action });
  }
  if (work.blockers.length === 0 && work.unreadable.length === 0) return;
  const parts: string[] = [];
  if (work.blockers.length > 0) parts.push(`the restart would interrupt running work (${work.blockers.map(blocker => blocker.detail).join('; ')})`);
  if (work.unreadable.length > 0) parts.push(`some activity could not be read (${work.unreadable.map(blocker => blocker.detail).join('; ')}), so the restart could interrupt work`);
  const sentence = parts.join(', and ');
  const message = `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}. Wait for it to finish, or confirm to ${verb} anyway.`;
  throw new FlyUpdateError('RUNNING_WORK', 409, message, { blockers: [...work.blockers, ...work.unreadable], action });
}

export interface FlySelfUpdateDeps {
  env?: NodeJS.ProcessEnv;
  currentVersion?: string;
  store: UpdateStore;
  releases: Pick<ReleaseChecker, 'status' | 'refresh'>;
  redis: StatusReader;
  /** Builds the Machines API client for a token (stubbed in tests). */
  createClient?: (context: FlyUpdateContext, token: string) => FlyMachineUpdateClient;
  imageExists?: (version: string) => Promise<boolean>;
  now?: () => number;
}

export interface FlyUpdateStatus {
  supported: boolean;
  /** Why one-click update is not offered here; null when it is. */
  reason: string | null;
  app: string | null;
  machineId: string | null;
  imageRef: string | null;
  dashboardLaunch: boolean;
  token: { configured: boolean; sources: FlyTokenSource[] };
  lastUpdate: FlyUpdateRecord | null;
  /** The image the last record still owes a rollback to (see {@link outstandingRollbackImage}); null when none. */
  rollbackImage: string | null;
  pinNote: string;
}

export interface StartFlyUpdateInput {
  version?: string;
  confirmRunningWork?: boolean;
}

export interface RollbackFlyUpdateInput {
  confirmRunningWork?: boolean;
}

export interface FlySelfUpdate {
  status(): FlyUpdateStatus;
  saveToken(token: string): Promise<{ source: FlyTokenSource }>;
  removeToken(): void;
  start(input: StartFlyUpdateInput): Promise<FlyUpdateRecord>;
  rollback(input?: RollbackFlyUpdateInput): Promise<FlyUpdateRecord>;
}

/**
 * The image a volume record still owes a rollback to, or null when it owes
 * none. An update (in progress or completed) owes its `fromImage`; a rollback
 * that has not been confirmed at boot (still `rolling_back`, or `failed`)
 * owes its `toImage`, so a retry keeps going to the same image. A completed
 * rollback (`rolled_back`) consumed the target, a failed update never left
 * its image, and `replaced` means a later deploy already moved the Machine.
 */
export function outstandingRollbackImage(record: FlyUpdateRecord | null): string | null {
  if (!record) return null;
  const action = record.action ?? (record.phase === 'rolling_back' || record.phase === 'rolled_back' ? 'rollback' : 'update');
  if (action === 'rollback') {
    return record.phase === 'rolling_back' || record.phase === 'failed' ? record.toImage : null;
  }
  return record.phase === 'restarting' || record.phase === 'completed' ? record.fromImage : null;
}

function apiFailure(error: unknown, action: string): FlyUpdateError {
  if (error instanceof FlyUpdateError) return error;
  if (error instanceof FlyUpdateApiError && (error.status === 401 || error.status === 403)) {
    return new FlyUpdateError('TOKEN_INSUFFICIENT', 403, error.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new FlyUpdateError('FLY_API_FAILED', 502, `${action}: ${message}`);
}

export function createFlySelfUpdate(deps: FlySelfUpdateDeps): FlySelfUpdate {
  const env = () => deps.env ?? process.env;
  const currentVersion = deps.currentVersion ?? PROPR_VERSION;
  const now = deps.now ?? Date.now;
  const createClient = deps.createClient ?? ((context, token) => createFlyMachineUpdateClient({
    app: context.app, machineId: context.machineId, token, baseUrl: FLY_INTERNAL_MACHINES_API_URL,
  }));
  const imageExists = deps.imageExists ?? (version => proprAppImageExists(version));

  const requireContext = (): FlyUpdateContext => {
    const context = resolveFlyUpdateContext(env());
    if (!context) throw new FlyUpdateError('NOT_FLY', 409, 'One-click update is only available on Fly (FLY_APP_NAME and FLY_MACHINE_ID are not set). Update the deployment the way it was installed.');
    if (/^(1|true|yes|on)$/i.test(env()[PROPR_AIR_GAPPED_ENV]?.trim() ?? '')) {
      throw new FlyUpdateError('AIR_GAPPED', 409, `${PROPR_AIR_GAPPED_ENV} is set: this deployment cannot reach the release registry.`);
    }
    return context;
  };

  /** The first candidate token the Machines API accepts for this Machine, with the Machine it read. */
  const authorize = async (context: FlyUpdateContext) => {
    const candidates = flyTokenCandidates(env(), deps.store);
    if (candidates.length === 0) {
      throw new FlyUpdateError('TOKEN_REQUIRED', 428, `A Fly deploy token for app ${context.app} is needed. Create one with \`fly tokens create deploy -a ${context.app}\` and paste it here.`);
    }
    let lastDenied: FlyUpdateApiError | null = null;
    for (const candidate of candidates) {
      const client = createClient(context, candidate.token);
      try {
        const machine = await client.getMachine();
        return { client, machine, source: candidate.source };
      } catch (error) {
        if (error instanceof FlyUpdateApiError && (error.status === 401 || error.status === 403)) {
          lastDenied = error;
          continue;
        }
        throw apiFailure(error, 'Reading this Machine failed');
      }
    }
    throw new FlyUpdateError('TOKEN_INSUFFICIENT', 403, lastDenied?.message
      ?? `No Fly token covers app ${context.app}. Create one with \`fly tokens create deploy -a ${context.app}\`.`);
  };

  const status = (): FlyUpdateStatus => {
    const context = resolveFlyUpdateContext(env());
    const sources = flyTokenCandidates(env(), { readToken: () => (deps.store.hasToken() ? 'stored' : null) }).map(candidate => candidate.source);
    const airGapped = /^(1|true|yes|on)$/i.test(env()[PROPR_AIR_GAPPED_ENV]?.trim() ?? '');
    const record = deps.store.readRecord();
    return {
      supported: Boolean(context) && !airGapped,
      reason: !context ? 'Not running on a Fly Machine.' : airGapped ? `${PROPR_AIR_GAPPED_ENV} is set.` : null,
      app: context?.app ?? null,
      machineId: context?.machineId ?? null,
      imageRef: context?.imageRef ?? null,
      dashboardLaunch: context?.dashboardLaunch ?? false,
      token: { configured: sources.length > 0, sources },
      lastUpdate: record,
      rollbackImage: outstandingRollbackImage(record),
      pinNote: FLY_UPDATE_PIN_NOTE,
    };
  };

  const saveToken = async (token: string) => {
    const context = requireContext();
    const trimmed = token.trim();
    if (!trimmed) throw new FlyUpdateError('TOKEN_REQUIRED', 400, 'Paste a Fly deploy token.');
    try {
      await createClient(context, trimmed).getMachine();
    } catch (error) {
      throw apiFailure(error, 'Checking the token failed');
    }
    deps.store.writeToken(trimmed);
    return { source: 'volume' as const };
  };

  const start = async (input: StartFlyUpdateInput): Promise<FlyUpdateRecord> => {
    const context = requireContext();
    let target = input.version?.trim() ? input.version.trim() : null;
    if (!target) {
      const latest = deps.releases.status().latest ?? (await deps.releases.refresh()).latest;
      if (!latest) throw new FlyUpdateError('NO_RELEASE', 503, 'The latest ProPR release could not be read. Try again, or give a version.');
      target = latest.version;
    }
    const problem = updateTargetProblem(currentVersion, target);
    if (problem) throw new FlyUpdateError('INVALID_TARGET', 400, problem.message, { reason: problem.code });
    const version = normalizeStableVersion(target) as string;

    requireRunningWorkConfirmed(await readRunningWork(deps.redis, now()), input.confirmRunningWork === true, 'update');

    const { client, machine } = await authorize(context);
    if (!flyMachineAppImage(machine.config)) {
      throw new FlyUpdateError('NOT_PROPR_IMAGE', 409, `Machine ${context.machineId} does not run ${PROPR_APP_IMAGE_REPOSITORY}; update it the way it was deployed.`);
    }
    let exists: boolean;
    try {
      exists = await imageExists(version);
    } catch (error) {
      throw new FlyUpdateError('REGISTRY_UNAVAILABLE', 502, `Docker Hub could not be asked whether ${proprAppImage(version)} exists: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!exists) throw new FlyUpdateError('IMAGE_NOT_FOUND', 409, `${proprAppImage(version)} does not exist in the registry yet.`);

    const update = buildFlyMachineImageUpdate(machine, proprAppImage(version));
    const record: FlyUpdateRecord = {
      phase: 'restarting',
      action: 'update',
      fromImage: update.fromImage,
      toImage: update.toImage,
      fromVersion: proprImageVersion(update.fromImage) ?? currentVersion,
      toVersion: version,
      startedAt: new Date(now()).toISOString(),
    };
    // Recorded before the switch: Fly stops this process right after it accepts the new config.
    deps.store.writeRecord(record);
    try {
      await client.updateMachine(update.body);
    } catch (error) {
      const failure = apiFailure(error, 'Switching the Machine image failed');
      deps.store.writeRecord({ ...record, phase: 'failed', finishedAt: new Date(now()).toISOString(), message: failure.message });
      throw failure;
    }
    return record;
  };

  const rollback = async (input: RollbackFlyUpdateInput = {}): Promise<FlyUpdateRecord> => {
    const context = requireContext();
    // A rollback restarts the Machine just like an update does.
    requireRunningWorkConfirmed(await readRunningWork(deps.redis, now()), input.confirmRunningWork === true, 'rollback');
    const { client, machine } = await authorize(context);
    const noTarget = () => new FlyUpdateError('NO_ROLLBACK_IMAGE', 409, 'No image from before an update is recorded for this Machine.');
    let update;
    if (flyMachinePreviousImage(machine.config)) {
      update = buildFlyMachineRollback(machine);
    } else {
      const target = outstandingRollbackImage(deps.store.readRecord());
      if (!target) throw noTarget();
      update = buildFlyMachineImageUpdate(machine, target, { recordPrevious: false });
      // Already on the recorded image: nothing is left to roll back.
      if (update.fromImage === update.toImage) throw noTarget();
    }
    const record: FlyUpdateRecord = {
      phase: 'rolling_back',
      action: 'rollback',
      fromImage: update.fromImage,
      toImage: update.toImage,
      fromVersion: proprImageVersion(update.fromImage),
      toVersion: proprImageVersion(update.toImage),
      startedAt: new Date(now()).toISOString(),
    };
    deps.store.writeRecord(record);
    try {
      await client.updateMachine(update.body);
    } catch (error) {
      const failure = apiFailure(error, 'Rolling back the Machine image failed');
      deps.store.writeRecord({ ...record, phase: 'failed', finishedAt: new Date(now()).toISOString(), message: failure.message });
      throw failure;
    }
    return record;
  };

  return { status, saveToken, removeToken: () => deps.store.removeToken(), start, rollback };
}

/**
 * Run once at boot: confirm an update (or rollback) the previous process
 * started, and notice when the Machine was put back on an older image, which
 * is what a Fly dashboard **Deploy** from a repository whose fly.toml still
 * pins the old release does. (A database a newer version migrated refuses to
 * start before this runs; see DatabaseNewerThanCodeError.)
 */
export function reconcileFlyUpdateAtBoot(
  store: Pick<UpdateStore, 'readRecord' | 'writeRecord'>,
  options: { currentVersion?: string; now?: () => number; log?: (message: string) => void } = {},
): FlyUpdateRecord | null {
  const record = store.readRecord();
  if (!record) return null;
  const currentVersion = options.currentVersion ?? PROPR_VERSION;
  const finishedAt = new Date((options.now ?? Date.now)()).toISOString();
  const log = options.log ?? (message => console.warn(message));
  const pending = record.phase === 'restarting' || record.phase === 'rolling_back';
  const target = record.toVersion;
  if (pending && target && target === currentVersion) {
    const next: FlyUpdateRecord = {
      ...record,
      phase: record.phase === 'restarting' ? 'completed' : 'rolled_back',
      finishedAt,
      message: record.phase === 'restarting' ? `Updated to ${currentVersion}.` : `Rolled back to ${currentVersion}.`,
    };
    store.writeRecord(next);
    return next;
  }
  if (record.phase === 'completed' && target && isStableVersion(target) && isStableVersion(currentVersion)
    && compareStableVersions(currentVersion, target) < 0) {
    const message = `This Machine was updated to ProPR ${target} from Settings, but now runs ${currentVersion}: `
      + 'a Deploy from the Fly dashboard (or fly deploy) used a fly.toml that pins an older image. '
      + FLY_UPDATE_PIN_NOTE;
    log(`[update] ${message}`);
    const next: FlyUpdateRecord = { ...record, phase: 'replaced', finishedAt, message };
    store.writeRecord(next);
    return next;
  }
  return record;
}
