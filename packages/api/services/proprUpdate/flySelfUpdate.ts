import type { RollbackDatabaseState } from '@propr/core';
import {
  FLY_UPDATE_PIN_NOTE,
  PROPR_AIR_GAPPED_ENV,
  PROPR_APP_IMAGE_REPOSITORY,
  PROPR_DEV_BUILD_WARNING,
  describeProprVersion,
  isChannelMove,
  isProprDevVersion,
  normalizeProprImageVersion,
  proprRunningVersion,
  buildFlyMachineImageUpdate,
  FlyPreviousImageUnpinnedError,
  flyApiErrorStatus,
  flyMachineAppImage,
  isFlyTokenDenied,
  flyMachineRunningImage,
  pinProprAppImage,
  proprAppImage,
  resolveProprAppImageDigest,
  proprImageVersion,
  reconcileFailedFlySwitch,
  updateTargetProblem,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import type { ReleaseChecker } from './releaseChecker.js';
import { createDevChannelChecker, type DevChannelChecker } from './devChannel.js';
import { flyTokenCandidates, flyTokenFileSource, flyTokenFormatProblem, type FlyTokenCandidate, type FlyTokenSource } from './flyTokens.js';
import { createFlyTokenSecret, machinesApiTokenSecrets, type FlyTokenSecrets } from './flyTokenSecret.js';
import { launchRollbackGuard } from './rollbackGuard.js';
import { flyMachineUpdateClient, flyMachines, flyTokenDeniedMessage } from './flyMachines.js';
import type { FlyUpdateRecord, UpdateStore } from './updateStore.js';
import { FlyUpdateError, flyApiFailure as apiFailure } from './flyUpdateError.js';
import { createPreparedUpdates, type FlyUpdatePlan, type PreparedFlyRollback, type PreparedFlyUpdate, type PreparedGuard, type PrepareFlyRollbackInput, type PrepareFlyUpdateInput, type RollbackFlyUpdateInput, type StartedFlyRollback, type StartedFlyUpdate, type StartFlyUpdateInput } from './preparedUpdates.js';
import { createFlyRollbacks } from './flyRollback.js';
import { selectRollbackTarget } from './rollbackTarget.js';

export { outstandingRollbackImage, selectRollbackTarget } from './rollbackTarget.js';

export { FLY_SETTINGS_TOKEN_SECRET, flyTokenCandidates, flyTokenFileSource, flyTokenFormatProblem, type FlyTokenCandidate, type FlyTokenSource } from './flyTokens.js';
export { FlyUpdateError, type FlyUpdateErrorCode } from './flyUpdateError.js';
export type { FlyRollbackPlan, FlyUpdatePlan, PreparedFlyRollback, PreparedFlyUpdate, PrepareFlyRollbackInput, PrepareFlyUpdateInput, RollbackFlyUpdateInput, StartedFlyUpdate, StartFlyUpdateInput } from './preparedUpdates.js';
export { notifyFlyUpdateOutcome, reconcileFlyUpdateAtBoot, type FlyUpdateNotifier } from './reconcileAtBoot.js';

/**
 * One-click update of a Fly deployment to a newer ProPR release (#4118). The
 * instance switches its own Machine's ProPR image through the Machines API
 * (`POST /v1/apps/<app>/machines/<id>`, `skip_launch: false`); Fly restarts
 * the Machine, migrations run on boot as on every deploy, and the new process
 * marks the update completed (see {@link reconcileFlyUpdateAtBoot}).
 *
 * An update takes two requests. `prepare` checks it and starts the rollback
 * guard, and answers with the guard and its key; `start` then switches the
 * Machine. Fly stops this process as soon as it accepts the switch, so the
 * answer to `start` may never arrive: the page already holds what it needs to
 * wait for the new version and to roll back through the guard.
 *
 * The restart interrupts whatever runs, like any Fly deploy: the page warns
 * about it beforehand from the idle detector's status, and nothing here
 * checks or holds work back.
 *
 * Kept free of Express so the rules (stable only, no downgrade, token,
 * registry check, rollback) are tested with a stubbed Machines API.
 */

/** The Machines API as seen from inside a Fly Machine (private network). */
export const FLY_INTERNAL_MACHINES_API_URL = 'http://_api.internal:4280';

/** How long a read of this Machine's config (for the rollback target shown in Settings) is reused. */
const MACHINE_READ_TTL_MS = 60_000;
/**
 * How long a prepared update waits for its start; then its guard is removed.
 * Well inside the guard's own lifetime, so a started update keeps its guard
 * for as long as the page waits for the new version, and longer.
 */
export const PREPARED_UPDATE_TTL_MS = 10 * 60_000;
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

/** Starts the rollback guard Machine for an update (see rollbackGuard.ts); stubbed in tests. */
export type RollbackGuardLauncher = (input: {
  context: FlyUpdateContext;
  machine: FlyMachineSnapshot;
  token: FlyTokenCandidate;
  fromImage: string;
  toImage: string;
  fromVersion: string | null;
  toVersion: string | null;
  /**
   * Only watch the rollback to `fromImage` this instance is about to start
   * from `toImage` (the guard then runs `toImage`), for the page to learn how
   * it ended when the image rolled back to cannot say (see rollbackGuard.ts).
   */
  watchRollback?: boolean;
}) => Promise<PreparedGuard | null>;

export interface FlySelfUpdateDeps {
  env?: NodeJS.ProcessEnv;
  currentVersion?: string;
  store: UpdateStore;
  releases: Pick<ReleaseChecker, 'status' | 'refresh'>;
  /**
   * The development channel (#4119): the latest nightly build and whether a
   * move that involves a dev build is allowed by git ancestry. Built from the
   * release checker when not given.
   */
  devChannel?: Pick<DevChannelChecker, 'status' | 'refresh' | 'checkMove'>;
  /** Builds the Machines API client for a token (stubbed in tests). */
  createClient?: (context: FlyUpdateContext, token: string) => FlyMachineUpdateClient;
  launchGuard?: RollbackGuardLauncher;
  /**
   * The digest `docker.io/propr/app:<version>` points to, or null when it
   * does not exist (stubbed in tests). The update deploys that digest.
   */
  imageDigest?: (version: string) => Promise<string | null>;
  /** The app secret a token pasted in Settings is copied to, for Machines to read it by name (stubbed in tests). */
  tokenSecrets?: FlyTokenSecrets;
  /** What a rollback from the running version to the image `target` does to the database (stubbed in tests). */
  rollbackDatabase?: (target: string) => Promise<RollbackDatabaseState>;
  /** How long a prepared update waits for its start (default {@link PREPARED_UPDATE_TTL_MS}). */
  preparedTtlMs?: number;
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
  /**
   * What rolling back to `rollbackImage` does to the database: nothing
   * (`compatible`), restore the copy taken before the running version
   * migrated it (`restore`, confirmed with `restoreDatabase`), or nothing it
   * can (`unavailable`: that copy is missing). Null without a rollback image,
   * or when it could not be read.
   */
  rollbackDatabase: RollbackDatabaseState | null;
  pinNote: string;
}

export interface FlySelfUpdate {
  status(): Promise<FlyUpdateStatus>;
  saveToken(token: string): Promise<{ source: FlyTokenSource }>;
  removeToken(): Promise<void>;
  /** Checks an update and starts its rollback guard; nothing restarts yet. */
  prepare(input: PrepareFlyUpdateInput): Promise<PreparedFlyUpdate>;
  /** Switches the Machine for a prepared update. */
  start(input: StartFlyUpdateInput): Promise<StartedFlyUpdate>;
  /** Drops a prepared update or rollback that was not started, and its guard. */
  cancel(operationId: string): Promise<void>;
  /** Checks a rollback and starts the guard that watches it; nothing restarts yet. */
  prepareRollback(input?: PrepareFlyRollbackInput): Promise<PreparedFlyRollback>;
  /** Switches the Machine for a prepared rollback (prepared first when no `operationId` is given). */
  rollback(input?: RollbackFlyUpdateInput): Promise<StartedFlyRollback>;
}


export function createFlySelfUpdate(deps: FlySelfUpdateDeps): FlySelfUpdate {
  const env = () => deps.env ?? process.env;
  const currentVersion = deps.currentVersion ?? proprRunningVersion(env());
  const now = deps.now ?? Date.now;
  const createClient = deps.createClient
    ?? ((context, token) => flyMachineUpdateClient(flyMachines(context.app, token, FLY_INTERNAL_MACHINES_API_URL), context.machineId));
  const imageDigest = deps.imageDigest ?? (version => resolveProprAppImageDigest(version));
  const launchGuard: RollbackGuardLauncher = deps.launchGuard ?? (async input => {
    const client = flyMachines(input.context.app, input.token.token, FLY_INTERNAL_MACHINES_API_URL);
    const handle = await launchRollbackGuard({
      client, app: input.context.app, machine: input.machine, now: now(),
      fromImage: input.fromImage, toImage: input.toImage, fromVersion: input.fromVersion, toVersion: input.toVersion,
      token: flyTokenFileSource(input.token), watchRollback: input.watchRollback,
    });
    return handle ? { handle, destroy: () => client.destroy(handle.machineId) } : null;
  });
  const tokenSecret = createFlyTokenSecret(deps.tokenSecrets ?? machinesApiTokenSecrets(FLY_INTERNAL_MACHINES_API_URL));
  const ensureTokenSecret = (context: FlyUpdateContext, candidate: FlyTokenCandidate) => tokenSecret.ensure(context.app, candidate);
  const rollbackDatabase = deps.rollbackDatabase
    ?? (async (target: string) => (await import('@propr/core')).describeDatabaseForRollback(currentVersion, proprImageVersion(target)));
  const devChannel = deps.devChannel
    ?? createDevChannelChecker({ env: deps.env, currentVersion, latestRelease: () => deps.releases.status().latest });
  const prepared = createPreparedUpdates({ ttlMs: deps.preparedTtlMs ?? PREPARED_UPDATE_TTL_MS, now });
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
    let lastDenied: number | null = null;
    for (const candidate of candidates) {
      const client = createClient(context, candidate.token);
      try {
        const machine = await client.getMachine();
        machineRead = { at: now(), config: machine.config ?? null };
        return { client, machine, candidate };
      } catch (error) {
        if (isFlyTokenDenied(error)) {
          lastDenied = flyApiErrorStatus(error);
          continue;
        }
        throw apiFailure(error, 'Reading this Machine failed', context.app);
      }
    }
    throw new FlyUpdateError('TOKEN_INSUFFICIENT', 403, lastDenied !== null
      ? flyTokenDeniedMessage(context.app, lastDenied)
      : `No Fly token covers app ${context.app}. Create one with \`fly tokens create deploy -a ${context.app}\`.`);
  };

  /** This Machine, read again with a client that already read it (a failure is the Machines API's, not a refusal). */
  const readMachine = async (client: FlyMachineUpdateClient): Promise<FlyMachineSnapshot> => {
    try {
      const machine = await client.getMachine();
      machineRead = { at: now(), config: machine.config ?? null };
      return machine;
    } catch (error) {
      throw apiFailure(error, 'Reading this Machine again before the switch failed', resolveFlyUpdateContext(env())?.app ?? '');
    }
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
    const rollbackImage = selectRollbackTarget(config, record, currentVersion);
    const database = rollbackImage ? await rollbackDatabase(rollbackImage).catch(() => null) : null;
    return {
      supported: Boolean(context) && !airGapped,
      reason: !context ? 'Not running on a Fly Machine.' : airGapped ? `${PROPR_AIR_GAPPED_ENV} is set.` : null,
      app: context?.app ?? null,
      machineId: context?.machineId ?? null,
      imageRef: context?.imageRef ?? null,
      dashboardLaunch: context?.dashboardLaunch ?? false,
      token: { configured: sources.length > 0, sources },
      lastUpdate: record,
      rollbackImage,
      rollbackDatabase: database,
      pinNote: FLY_UPDATE_PIN_NOTE,
    };
  };

  const saveToken = async (token: string) => {
    const context = requireContext();
    const trimmed = token.trim();
    if (!trimmed) throw new FlyUpdateError('TOKEN_REQUIRED', 400, 'Paste a Fly deploy token.');
    const problem = flyTokenFormatProblem(trimmed, context.app);
    if (problem) throw new FlyUpdateError('TOKEN_INSUFFICIENT', 400, problem);
    // Proves the token reaches this Machine, not that it reaches nothing else: an organization
    // token passes too. The prompt warns about that before saving (FLY_TOKEN_SCOPE_WARNING).
    try {
      await createClient(context, trimmed).getMachine();
    } catch (error) {
      throw apiFailure(error, 'Checking the token failed', context.app);
    }
    // Checked now, so a token that cannot be handed to the guard by name is refused before it is relied on.
    await ensureTokenSecret(context, { source: 'volume', token: trimmed });
    deps.store.writeToken(trimmed);
    machineRead = null;
    return { source: 'volume' as const };
  };

  /** Forgets the token saved in Settings, and the Fly secret it was copied to (best effort: the volume copy goes either way). */
  const removeToken = async (): Promise<void> => {
    const stored = deps.store.readToken();
    deps.store.removeToken();
    machineRead = null;
    const context = resolveFlyUpdateContext(env());
    if (!stored || !context) return;
    await tokenSecret.forget(context.app, stored);
  };

  /**
   * Builds the switch from a Machine read made now, records the operation,
   * then switches the Machine.
   *
   * A failed request is not a refusal by itself: Fly may have accepted the
   * switch and the answer been lost (this process is the one Fly stops). The
   * Machine is read to tell. A switch Fly refused is recorded as failed
   * (throws). A switch the Machine shows, or one that may still happen, keeps
   * the pending record (confirmed at boot); the record is returned, with a
   * message when unconfirmed. Writing that message is best-effort: the switch
   * was sent either way, and a failed write must not read as a refusal to the
   * caller.
   */
  const switchMachine = async ({ client, record, body: build, applied, action, failure, onRequest, onRefused }: {
    client: FlyMachineUpdateClient;
    record: FlyUpdateRecord;
    /**
     * The switch, built from a Machine read made right before it: a change
     * made to the Machine meanwhile (`fly machine update`) would otherwise be
     * reverted by the full config sent. Throws when the Machine no longer
     * allows the switch.
     */
    body: () => Promise<Parameters<FlyMachineUpdateClient['updateMachine']>[0]>;
    /** Whether a Machine read after a failed request shows the change; by default, it runs `record.toImage`. */
    applied?: (machine: FlyMachineSnapshot) => boolean;
    action: 'update' | 'rollback';
    failure: string;
    /** Called right before the switch request: from then on Fly may apply it, unless it refused it. */
    onRequest?: () => void;
    /** Called once Fly is known to have refused the switch: only then may the caller drop the guard. */
    onRefused?: () => void;
  }): Promise<FlyUpdateRecord> => {
    const body = await build();
    // Recorded before the switch: Fly stops this process right after it accepts the new config.
    deps.store.writeRecord(record);
    machineRead = null;
    onRequest?.();
    try {
      await client.updateMachine(body);
      return record;
    } catch (error) {
      const { outcome } = await reconcileFailedFlySwitch(error, () => client.getMachine(), applied ?? record.toImage);
      if (outcome === 'switched') return record;
      if (outcome === 'refused') {
        onRefused?.();
        const refused = apiFailure(error, failure, resolveFlyUpdateContext(env())?.app ?? '');
        try {
          deps.store.writeRecord({ ...record, phase: 'failed', finishedAt: new Date(now()).toISOString(), message: refused.message });
        } catch (writeError) {
          console.warn(`[update] The refused ${action} could not be recorded (${writeError instanceof Error ? writeError.message : String(writeError)}).`);
        }
        throw refused;
      }
      const reason = error instanceof Error ? error.message : String(error);
      const pending: FlyUpdateRecord = { ...record, message: `Fly did not confirm the switch (${reason}); the Machine may still restart on ${record.toImage}.` };
      try {
        deps.store.writeRecord(pending);
      } catch (writeError) {
        // The record written before the switch still says it is pending; only the message is lost.
        console.warn(`[update] The unconfirmed ${action} could not be noted (${writeError instanceof Error ? writeError.message : String(writeError)}); its pending record stays.`);
      }
      return pending;
    }
  };

  /** The version an update asks for: the one given, else the latest of its channel. */
  const resolveTarget = async (input: PrepareFlyUpdateInput): Promise<string> => {
    const requested = input.version?.trim() || null;
    const channel = input.channel ?? (isProprDevVersion(requested) ? 'dev' : 'stable');
    if (channel === 'dev' && requested && !isProprDevVersion(requested)) {
      throw new FlyUpdateError('INVALID_TARGET', 400, `${requested} is not a development build (dev-<full commit sha>).`, { reason: 'not_dev' });
    }
    if (requested) return requested;
    if (channel === 'dev') {
      const latest = devChannel.status().latest ?? (await devChannel.refresh()).latest;
      if (!latest) throw new FlyUpdateError('NO_RELEASE', 503, 'No development build could be read: none was published yet, or Docker Hub did not answer. Try again later.');
      return latest.version;
    }
    const latest = deps.releases.status().latest ?? (await deps.releases.refresh()).latest;
    if (!latest) throw new FlyUpdateError('NO_RELEASE', 503, 'The latest ProPR release could not be read. Try again, or give a version.');
    return latest.version;
  };

  /** A move that involves a development build: allowed only when the target contains the running commit (git ancestry, read now). */
  const requireAncestry = async (target: string): Promise<void> => {
    if (!normalizeProprImageVersion(target)) {
      throw new FlyUpdateError('INVALID_TARGET', 400, `${target} is not a stable ProPR release or a development build.`, { reason: 'not_stable' });
    }
    let move: Awaited<ReturnType<DevChannelChecker['checkMove']>>;
    try {
      move = await devChannel.checkMove(target);
    } catch (error) {
      throw new FlyUpdateError('ANCESTRY_UNAVAILABLE', 502, `Whether ${describeProprVersion(target)} includes the running ${describeProprVersion(currentVersion)} could not be read from GitHub, so nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (move.problem) throw new FlyUpdateError('INVALID_TARGET', 400, move.problem.message, { reason: move.problem.code });
  };

  /**
   * The version an update installs, checked against the running one. A stable
   * release over a stable release must be newer (semver). Any move that
   * involves a development build (#4119) follows git ancestry instead: the
   * target must contain the running commit (see `channelMoveProblem`). A move
   * to a development build needs the administrator's confirmation.
   */
  const checkTarget = async (input: PrepareFlyUpdateInput): Promise<string> => {
    const target = await resolveTarget(input);
    if (isChannelMove(currentVersion, target)) await requireAncestry(target);
    else {
      const problem = updateTargetProblem(currentVersion, target);
      if (problem) throw new FlyUpdateError('INVALID_TARGET', 400, problem.message, { reason: problem.code });
    }
    const version = normalizeProprImageVersion(target) as string;
    if (isProprDevVersion(version) && input.confirmDevelopment !== true) {
      throw new FlyUpdateError('DEVELOPMENT_CONFIRMATION_REQUIRED', 409, PROPR_DEV_BUILD_WARNING, { reason: 'development_build' });
    }
    return version;
  };

  /**
   * Checks the update (a newer stable release, a token covering the app, a
   * ProPR image, the target image in the registry) and starts the rollback
   * guard for it, which must be up before the switch: it runs outside this
   * Machine. Nothing restarts. The page keeps the guard and its key before
   * it asks for the switch, whose answer the restart may cut off.
   */
  const prepare = async (input: PrepareFlyUpdateInput): Promise<PreparedFlyUpdate> => {
    const context = requireContext();
    const version = await checkTarget(input);

    const { machine, candidate } = await authorize(context);
    if (!flyMachineAppImage(machine.config)) {
      throw new FlyUpdateError('NOT_PROPR_IMAGE', 409, `Machine ${context.machineId} does not run ${PROPR_APP_IMAGE_REPOSITORY}; update it the way it was deployed.`);
    }
    let digest: string | null;
    try {
      digest = await imageDigest(version);
    } catch (error) {
      throw new FlyUpdateError('REGISTRY_UNAVAILABLE', 502, `Docker Hub could not be asked whether ${proprAppImage(version)} exists: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!digest) throw new FlyUpdateError('IMAGE_NOT_FOUND', 409, `${proprAppImage(version)} does not exist in the registry yet.`);

    // Pinned to the digest checked now: start deploys these bits even if the tag is pushed again meanwhile.
    let update: ReturnType<typeof buildFlyMachineImageUpdate>;
    try {
      update = buildFlyMachineImageUpdate(machine, pinProprAppImage(proprAppImage(version), digest));
    } catch (error) {
      // The image to roll back to must be the bits that run now: never recorded as a tag that may move.
      if (error instanceof FlyPreviousImageUnpinnedError) throw new FlyUpdateError('PREVIOUS_IMAGE_UNPINNED', 409, error.message, { image: error.image });
      throw error;
    }
    const plan: FlyUpdatePlan = {
      fromImage: update.fromImage, toImage: update.toImage, fromVersion: proprImageVersion(update.fromImage) ?? currentVersion, toVersion: version,
    };
    // The guard reads the token by name: a token pasted in Settings becomes a Fly secret first.
    await ensureTokenSecret(context, candidate);
    // The rollback for an image that never comes up runs outside this Machine; it must be up before the switch.
    let guard: Awaited<ReturnType<RollbackGuardLauncher>>;
    try {
      guard = await launchGuard({ context, machine, token: candidate, ...plan });
    } catch (error) {
      throw new FlyUpdateError('ROLLBACK_GUARD_FAILED', 502, `The rollback guard Machine could not be started, so the update was not started: ${error instanceof Error ? error.message : String(error)}`);
    }
    const operation = prepared.open(plan, guard);
    return { operationId: operation.id, plan, guard: guard?.handle ?? null, expiresAt: new Date(operation.expiresAt).toISOString() };
  };

  /**
   * Switches the Machine for a prepared update. The Machine is read again
   * first: a prepared update may have waited, and another update or a deploy
   * moved it meanwhile. A refusal before the switch (another start in
   * progress, the token) leaves the update prepared, guard included, for a retry. A switch Fly refused, or a Machine
   * that changed, drops it and its guard: the Machine keeps its image. A
   * switch Fly accepted, or may have, keeps the guard (it ends on its own).
   */
  const start = async (input: StartFlyUpdateInput): Promise<StartedFlyUpdate> => {
    const operation = prepared.get(input.operationId);
    if (!operation) {
      throw new FlyUpdateError('UPDATE_NOT_PREPARED', 409, 'This update is no longer prepared: it lapsed, was cancelled or was already started. Start it again.');
    }
    if (operation.starting) throw new FlyUpdateError('RESTART_IN_PROGRESS', 409, 'This update is already being started.');
    if (now() >= operation.expiresAt) {
      await prepared.settle(operation, false);
      throw new FlyUpdateError('UPDATE_NOT_PREPARED', 409, 'This update was prepared too long ago and lapsed. Start it again.');
    }
    operation.starting = true;
    // 'requested': Fly may apply the switch, so the guard must stay; 'refused': Fly said no, so it has nothing to roll back.
    let sent = 'no' as 'no' | 'requested' | 'refused';
    try {
      const context = requireContext();
      const { client, machine } = await authorize(context);
      /** The switch from a read of the Machine, which must still run the image the update was prepared from. */
      const switchFrom = async (read: FlyMachineSnapshot) => {
        const running = flyMachineRunningImage(read);
        if (running !== operation.plan.fromImage) {
          await prepared.settle(operation, false);
          throw new FlyUpdateError('MACHINE_CHANGED', 409, `Machine ${context.machineId} now runs ${running ?? 'another image'}, not ${operation.plan.fromImage} as when the update was prepared; nothing was changed. Start the update again.`);
        }
        return buildFlyMachineImageUpdate(read, operation.plan.toImage).body;
      };
      await switchFrom(machine);
      const planned: FlyUpdateRecord = {
        phase: 'restarting', action: 'update', ...operation.plan, startedAt: new Date(now()).toISOString(),
      };
      const record = await switchMachine({
        client, record: planned,
        // Read again right before the switch: a change made to the Machine meanwhile is kept.
        body: async () => switchFrom(await readMachine(client)),
        action: 'update', failure: 'Switching the Machine image failed',
        onRequest: () => { sent = 'requested'; }, onRefused: () => { sent = 'refused'; },
      });
      // Also when Fly did not confirm the switch: the guard stays, so a new image that never comes up can still be rolled back.
      await prepared.settle(operation, true);
      return { record, guard: operation.guard?.handle ?? null };
    } catch (error) {
      operation.starting = false;
      // Refused by Fly: the Machine keeps its image, so the guard has nothing to roll back.
      if (sent === 'refused') await prepared.settle(operation, false);
      // Sent and not refused: Fly may still switch, so the guard stays (and the update cannot be started or cancelled again).
      else if (sent === 'requested') await prepared.settle(operation, true);
      else if (now() >= operation.expiresAt) await prepared.settle(operation, false);
      throw error;
    }
  };

  const cancel = async (operationId: string): Promise<void> => {
    const operation = prepared.get(operationId);
    // Not a prepared update: maybe a prepared rollback (same endpoint for both).
    if (!operation) return rollbacks.cancel(operationId);
    if (operation.starting) throw new FlyUpdateError('RESTART_IN_PROGRESS', 409, 'The update is being started and can no longer be cancelled.');
    await prepared.settle(operation, false);
  };

  const rollbacks = createFlyRollbacks({
    currentVersion, now, ttlMs: deps.preparedTtlMs ?? PREPARED_UPDATE_TTL_MS, requireContext, authorize, launchGuard, rollbackDatabase, switchMachine, ensureTokenSecret,
    target: machine => selectRollbackTarget(machine.config, deps.store.readRecord(), currentVersion),
  });

  return { status, saveToken, removeToken, prepare, start, cancel, prepareRollback: rollbacks.prepare, rollback: rollbacks.rollback };
}
