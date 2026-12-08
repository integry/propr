import {
  FLY_UPDATE_PIN_NOTE,
  FLY_UPDATE_TOKEN_ENV,
  PROPR_AIR_GAPPED_ENV,
  PROPR_APP_IMAGE_REPOSITORY,
  PROPR_VERSION,
  RESTART_HOLD_SWITCH_MARGIN_MS,
  FlyUpdateApiError,
  buildFlyMachineImageUpdate,
  buildFlyMachineRollback,
  createFlyMachineUpdateClient,
  flyMachineAppImage,
  flyMachinePreviousImage,
  normalizeStableVersion,
  proprAppImage,
  proprAppImageExists,
  proprImageVersion,
  reconcileFailedFlySwitch,
  updateTargetProblem,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import type { ReleaseChecker } from './releaseChecker.js';
import { RestartHoldActiveError, type RestartGate, type RestartHold, type RunningWorkCheck } from './restartGate.js';
import {
  createFlyAppMachinesClient,
  launchRollbackGuard,
  type RollbackGuardHandle,
} from './rollbackGuard.js';
import type { FlyUpdateRecord, UpdateStore } from './updateStore.js';

export type { RunningWorkCheck } from './restartGate.js';
export { reconcileFlyUpdateAtBoot } from './reconcileAtBoot.js';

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

/** How long a read of this Machine's config (for the rollback target shown in Settings) is reused. */
const MACHINE_READ_TTL_MS = 60_000;
/** How often a restart hold that lapsed before the switch is taken again. */
const RESTART_HOLD_ATTEMPTS = 2;
/** A hold that could not be kept until the switch: no better than one that could not be taken. */
const UNHELD: RestartHold = {
  id: null, work: { blockers: null, unreadable: [] }, held: false, expiresAt: null, remainingMs: () => 0, release: async () => undefined,
};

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
  | 'RESTART_IN_PROGRESS'
  | 'TOKEN_REQUIRED'
  | 'TOKEN_INSUFFICIENT'
  | 'NOT_PROPR_IMAGE'
  | 'IMAGE_NOT_FOUND'
  | 'REGISTRY_UNAVAILABLE'
  | 'NO_ROLLBACK_IMAGE'
  | 'ROLLBACK_GUARD_FAILED'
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

/** Starts the rollback guard Machine for an update (see rollbackGuard.ts); stubbed in tests. */
export type RollbackGuardLauncher = (input: {
  context: FlyUpdateContext;
  machine: FlyMachineSnapshot;
  token: FlyTokenCandidate;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
}) => Promise<{ handle: RollbackGuardHandle; destroy(): Promise<void> } | null>;

export interface FlySelfUpdateDeps {
  env?: NodeJS.ProcessEnv;
  currentVersion?: string;
  store: UpdateStore;
  releases: Pick<ReleaseChecker, 'status' | 'refresh'>;
  /** Holds new work back and reads what runs now, right before a restart. */
  gate: Pick<RestartGate, 'hold'>;
  /** Builds the Machines API client for a token (stubbed in tests). */
  createClient?: (context: FlyUpdateContext, token: string) => FlyMachineUpdateClient;
  launchGuard?: RollbackGuardLauncher;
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
  /**
   * The image a rollback switches to, chosen as the rollback itself chooses it
   * ({@link selectRollbackTarget}): the previous image recorded in this
   * Machine's metadata (by an update from Settings or `propr deploy fly
   * --update`), else what the volume record still owes. Null when none.
   */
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

export interface StartedFlyUpdate {
  record: FlyUpdateRecord;
  /** Where the page rolls back if the new image never comes up; null when the instance has no HTTP service. */
  guard: RollbackGuardHandle | null;
}

export interface FlySelfUpdate {
  status(): Promise<FlyUpdateStatus>;
  saveToken(token: string): Promise<{ source: FlyTokenSource }>;
  removeToken(): void;
  start(input: StartFlyUpdateInput): Promise<StartedFlyUpdate>;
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

/**
 * The image a rollback switches to, the one rule for both the rollback and the
 * status shown in Settings. With the Machine's config known: the previous
 * image in its metadata (an update from Settings or from the CLI wrote it),
 * else the volume record's outstanding target unless the Machine already runs
 * it. Without (no token, the Machines API unreachable): the record alone.
 */
export function selectRollbackTarget(config: Record<string, unknown> | undefined | null, record: FlyUpdateRecord | null): string | null {
  if (!config) return outstandingRollbackImage(record);
  const previous = flyMachinePreviousImage(config);
  if (previous) return previous;
  const owed = outstandingRollbackImage(record);
  return owed && owed !== flyMachineAppImage(config) ? owed : null;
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
  const launchGuard: RollbackGuardLauncher = deps.launchGuard ?? (async input => {
    const client = createFlyAppMachinesClient({ app: input.context.app, token: input.token.token, baseUrl: FLY_INTERNAL_MACHINES_API_URL });
    const secretName = input.token.source === 'fly_secret' ? FLY_UPDATE_TOKEN_ENV : input.token.source === 'idle_stop_token' ? FLY_MACHINE_STOP_TOKEN_ENV : null;
    const handle = await launchRollbackGuard({
      client, app: input.context.app, machine: input.machine, now: now(),
      fromImage: input.fromImage, toImage: input.toImage, fromVersion: input.fromVersion, toVersion: input.toVersion,
      token: secretName ? { secretName } : { value: input.token.token },
    });
    return handle ? { handle, destroy: () => client.destroyMachine(handle.machineId) } : null;
  });
  /** The last read of this Machine, for the rollback target in Settings. */
  let machineRead: { at: number; config: Record<string, unknown> | null } | null = null;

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
        machineRead = { at: now(), config: machine.config ?? null };
        return { client, machine, candidate };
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

  /** This Machine's config, read at most once a minute; null when no token reads it. */
  const currentMachineConfig = async (context: FlyUpdateContext | null): Promise<Record<string, unknown> | null> => {
    if (!context || flyTokenCandidates(env(), deps.store).length === 0) return null;
    if (machineRead && now() - machineRead.at < MACHINE_READ_TTL_MS) return machineRead.config;
    try {
      return (await authorize(context)).machine.config ?? null;
    } catch {
      machineRead = { at: now(), config: null };
      return null;
    }
  };

  const status = async (): Promise<FlyUpdateStatus> => {
    const context = resolveFlyUpdateContext(env());
    const sources = flyTokenCandidates(env(), { readToken: () => (deps.store.hasToken() ? 'stored' : null) }).map(candidate => candidate.source);
    const airGapped = /^(1|true|yes|on)$/i.test(env()[PROPR_AIR_GAPPED_ENV]?.trim() ?? '');
    const record = deps.store.readRecord();
    const config = context && !airGapped ? await currentMachineConfig(context) : null;
    return {
      supported: Boolean(context) && !airGapped,
      reason: !context ? 'Not running on a Fly Machine.' : airGapped ? `${PROPR_AIR_GAPPED_ENV} is set.` : null,
      app: context?.app ?? null,
      machineId: context?.machineId ?? null,
      imageRef: context?.imageRef ?? null,
      dashboardLaunch: context?.dashboardLaunch ?? false,
      token: { configured: sources.length > 0, sources },
      lastUpdate: record,
      rollbackImage: selectRollbackTarget(config, record),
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
    machineRead = null;
    return { source: 'volume' as const };
  };

  /**
   * Holds new work back, then checks what runs now (after every other await of
   * the operation, right before the switch). A refusal releases the hold.
   * Refused while another update or rollback holds the restart: that one may
   * be switching the Machine right now. A hold without the time left to
   * outlast the switch (it lapsed, or is about to) no longer keeps new work
   * from starting: it is taken, and work checked, again; one that cannot be
   * kept counts as a hold that could not be taken (the restart needs confirming).
   */
  const holdForRestart = async (confirmed: boolean, action: 'update' | 'rollback'): Promise<RestartHold> => {
    for (let attempt = 1; ; attempt += 1) {
      let hold: RestartHold;
      try {
        hold = await deps.gate.hold();
      } catch (error) {
        if (error instanceof RestartHoldActiveError) throw new FlyUpdateError('RESTART_IN_PROGRESS', 409, error.message);
        throw error;
      }
      if (hold.held && hold.remainingMs() < RESTART_HOLD_SWITCH_MARGIN_MS) {
        await hold.release();
        if (attempt < RESTART_HOLD_ATTEMPTS) continue;
        hold = UNHELD;
      }
      try {
        requireRunningWorkConfirmed(hold.work, confirmed, action);
      } catch (error) {
        await hold.release();
        throw error;
      }
      return hold;
    }
  };

  /**
   * Holds new work back and checks it, records the operation, then switches
   * the Machine. Nothing is awaited between the hold's check and the switch
   * request, so the hold checked is the one in place when Fly is asked.
   *
   * A failed request is not a refusal by itself: Fly may have accepted the
   * switch and the answer been lost (this process is the one Fly stops). The
   * Machine is read to tell. A switch Fly refused is recorded as failed and
   * lets held work start again (throws). A switch the Machine shows, or one
   * that may still happen, keeps the pending record (confirmed at boot) and
   * the hold (released by the restarted process, or by its lease when no
   * restart follows); the record is returned, with a message when unconfirmed.
   */
  const switchMachine = async ({ client, record, body, confirmed, action, failure }: {
    client: FlyMachineUpdateClient;
    record: FlyUpdateRecord;
    body: Parameters<FlyMachineUpdateClient['updateMachine']>[0];
    confirmed: boolean;
    action: 'update' | 'rollback';
    failure: string;
  }): Promise<FlyUpdateRecord> => {
    const hold = await holdForRestart(confirmed, action);
    // Recorded before the switch: Fly stops this process right after it accepts the new config.
    deps.store.writeRecord(record);
    machineRead = null;
    try {
      await client.updateMachine(body);
      return record;
    } catch (error) {
      const { outcome } = await reconcileFailedFlySwitch(error, () => client.getMachine(), record.toImage);
      if (outcome === 'switched') return record;
      if (outcome === 'refused') {
        const refused = apiFailure(error, failure);
        deps.store.writeRecord({ ...record, phase: 'failed', finishedAt: new Date(now()).toISOString(), message: refused.message });
        await hold.release();
        throw refused;
      }
      const reason = error instanceof Error ? error.message : String(error);
      const pending: FlyUpdateRecord = { ...record, message: `Fly did not confirm the switch (${reason}); the Machine may still restart on ${record.toImage}.` };
      deps.store.writeRecord(pending);
      return pending;
    }
  };

  const start = async (input: StartFlyUpdateInput): Promise<StartedFlyUpdate> => {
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

    const { client, machine, candidate } = await authorize(context);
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
    const fromVersion = proprImageVersion(update.fromImage) ?? currentVersion;

    // The rollback for an image that never comes up runs outside this Machine; it must be up before the switch.
    let guard: Awaited<ReturnType<RollbackGuardLauncher>>;
    try {
      guard = await launchGuard({ context, machine, token: candidate, fromImage: update.fromImage, toImage: update.toImage, fromVersion, toVersion: version });
    } catch (error) {
      throw new FlyUpdateError('ROLLBACK_GUARD_FAILED', 502, `The rollback guard Machine could not be started, so the update was not started: ${error instanceof Error ? error.message : String(error)}`);
    }
    const planned: FlyUpdateRecord = {
      phase: 'restarting', action: 'update', fromImage: update.fromImage, toImage: update.toImage,
      fromVersion, toVersion: version, startedAt: new Date(now()).toISOString(),
    };
    let record: FlyUpdateRecord;
    try {
      const confirmed = input.confirmRunningWork === true;
      record = await switchMachine({ client, record: planned, body: update.body, confirmed, action: 'update', failure: 'Switching the Machine image failed' });
    } catch (error) {
      // Not started, or refused by Fly: the Machine keeps its image, so the guard has nothing to roll back.
      await guard?.destroy().catch(() => undefined);
      throw error;
    }
    // Also when Fly did not confirm the switch: the guard stays, so a new image that never comes up can still be rolled back.
    return { record, guard: guard?.handle ?? null };
  };

  const rollback = async (input: RollbackFlyUpdateInput = {}): Promise<FlyUpdateRecord> => {
    const context = requireContext();
    const { client, machine } = await authorize(context);
    const target = selectRollbackTarget(machine.config, deps.store.readRecord());
    if (!target) throw new FlyUpdateError('NO_ROLLBACK_IMAGE', 409, 'No image from before an update is recorded for this Machine.');
    const update = flyMachinePreviousImage(machine.config) === target
      ? buildFlyMachineRollback(machine)
      : buildFlyMachineImageUpdate(machine, target, { recordPrevious: false });
    // A rollback restarts the Machine just like an update does.
    const record: FlyUpdateRecord = {
      phase: 'rolling_back', action: 'rollback', fromImage: update.fromImage, toImage: update.toImage,
      fromVersion: proprImageVersion(update.fromImage), toVersion: proprImageVersion(update.toImage), startedAt: new Date(now()).toISOString(),
    };
    const confirmed = input.confirmRunningWork === true;
    return switchMachine({ client, record, body: update.body, confirmed, action: 'rollback', failure: 'Rolling back the Machine image failed' });
  };

  return { status, saveToken, removeToken: () => deps.store.removeToken(), start, rollback };
}
