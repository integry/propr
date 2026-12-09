import { readFlyTokenSecret } from './rollbackGuard.js';
import {
  FLY_ROLLBACK_RESTORE_ENV,
  PROPR_VERSION,
  buildFlyMachineRollbackSwitch,
  buildFlyRollbackRestoreAbort,
  createFlyMachineUpdateClient,
  flyMachineAppImage,
  flyRollbackRestorePlan,
  proprImageVersion,
  reconcileFailedFlySwitch,
  type FlyMachineUpdateClient,
  type FlyRollbackRestorePlan,
} from '@propr/shared';
import type { RollbackRestoreOutcome } from '@propr/core';
import { Redis } from 'ioredis';
import { createDefaultRestartGate, type RestartGate } from './restartGate.js';
import { createUpdateStore, type FlyUpdateRecord, type UpdateStore } from './updateStore.js';

/**
 * A rollback's restore-only boot (#4118). A rollback never relies on the image
 * it goes back to: that image may have been published before any of this
 * existed, and it refuses a database a newer version migrated. So the Machine
 * first restarts on the image it runs (the newer one) with this entry in
 * place of its command (see buildFlyRollbackRestoreBoot in @propr/shared),
 * and this boot:
 *
 *  1. puts the database back as the earlier image left it, from the copy the
 *     running version took before it migrated (nothing to do when it applied
 *     no migration; the database it replaces is kept on the volume);
 *  2. lets the work the rollback's restart hold paused start again (an
 *     earlier image may not know about that hold, so it would never resume
 *     the queues), then switches the Machine, through the Machines API, to the
 *     earlier image with the app's own command: that image boots on a
 *     database it knows. The switch waits for every held queue to be
 *     resumed: a queue still paused, a hold that cannot be read, or Redis
 *     not answering fails this boot (Fly restarts it, and it tries again),
 *     because once the earlier image runs nothing resumes them;
 *     When the running version failed before it migrated (no record of its
 *     own), the database is judged against the version rolled back to, and
 *     fits it when nothing beyond that version's migrations was applied;
 *  3. when the database cannot be made to fit (the copy is missing, or what
 *     the running version applied is unknown), switches nothing: the Machine
 *     is put back as it was before the rollback, and the refusal is recorded
 *     on the volume for Settings to show.
 *
 * A switch request that fails is retried by the next boot (this one exits
 * non-zero and Fly restarts it): the database is already restored then, so
 * that boot goes straight to the switch.
 */

export interface RollbackRestoreDeps {
  plan: FlyRollbackRestorePlan;
  /** The Machines API for this Machine. */
  client: FlyMachineUpdateClient;
  restoreDatabase(): Promise<RollbackRestoreOutcome>;
  /**
   * Resume the queues a restart hold paused before this restart. Resolves
   * only when none is left paused; rejects otherwise (a queue whose resume
   * failed, an unreadable hold, no answer), and the switch is not made.
   */
  releaseHeldWork?(): Promise<void>;
  store?: Pick<UpdateStore, 'readRecord' | 'writeRecord'>;
  now?: () => number;
  log?: (message: string) => void;
}

export type RollbackRestoreResult =
  /** The database fits the earlier image and the Machine was switched to it. */
  | { status: 'switched'; database: RollbackRestoreOutcome['status'] }
  /** The database could not be made to fit: the Machine was put back as it was. */
  | { status: 'aborted'; reason: string }
  /** The Machine no longer asks for this boot (a later change replaced it): nothing was done. */
  | { status: 'stale' };

export async function runRollbackRestore(deps: RollbackRestoreDeps): Promise<RollbackRestoreResult> {
  const { plan, client } = deps;
  const log = deps.log ?? (message => console.log(`[update-rollback] ${message}`));
  const now = deps.now ?? Date.now;
  const machine = await client.getMachine();
  const current = flyRollbackRestorePlan(machine.config);
  if (!current || current.requestedAt !== plan.requestedAt || current.toImage !== plan.toImage || flyMachineAppImage(machine.config) !== plan.fromImage) {
    log('the Machine no longer asks for this rollback; nothing was changed');
    return { status: 'stale' };
  }

  const database = await deps.restoreDatabase();
  if (database.status === 'refused') {
    const to = proprImageVersion(plan.toImage) ?? plan.toImage;
    const consequence = database.keepFailed
      ? 'so the restore, which would overwrite it, was not made'
      : database.unknown ? `so whether ${to} starts on the database cannot be told` : `so ${to} would not start on the database`;
    const reason = `The rollback to ${plan.toImage} was not made: ${database.reason}, ${consequence}. `
      + `The database is unchanged and the Machine was put back on ${plan.fromImage}.`;
    recordFailure(deps, reason, now);
    log(reason);
    await client.updateMachine(buildFlyRollbackRestoreAbort(machine));
    return { status: 'aborted', reason };
  }
  log(database.status === 'restored'
    ? `database restored as ${proprImageVersion(plan.toImage) ?? plan.toImage} left it; switching to ${plan.toImage}`
    : `the database needs no restore; switching to ${plan.toImage}`);

  if (deps.releaseHeldWork) {
    try {
      await deps.releaseHeldWork();
    } catch (error) {
      // The earlier image may not know about the hold: switched now, the held queues would stay paused for good.
      throw new Error(`the work held for the restart could not be resumed (${error instanceof Error ? error.message : String(error)}), `
        + `so the Machine was not switched to ${plan.toImage}; this boot is retried`);
    }
  }
  markUpdateRolledBack(deps, now);
  const update = buildFlyMachineRollbackSwitch(machine, plan.toImage);
  try {
    await client.updateMachine(update.body);
  } catch (error) {
    const { outcome } = await reconcileFailedFlySwitch(error, () => client.getMachine(), plan.toImage);
    if (outcome !== 'switched') throw error;
  }
  return { status: 'switched', database: database.status };
}

/**
 * Marks the update this rollback undoes (a `restarting` update to the image
 * the Machine leaves), so the next boot reports a rollback, not a switch that
 * never happened. Best effort: the switch goes ahead either way.
 */
function markUpdateRolledBack(deps: RollbackRestoreDeps, now: () => number): void {
  if (!deps.store) return;
  try {
    const record = deps.store.readRecord();
    if (!record || record.phase !== 'restarting' || (record.action ?? 'update') !== 'update' || record.rolledBackAt) return;
    const leaving = proprImageVersion(deps.plan.fromImage);
    if (record.toImage !== deps.plan.fromImage && (!leaving || record.toVersion !== leaving)) return;
    deps.store.writeRecord({ ...record, rolledBackAt: new Date(now()).toISOString() });
  } catch (error) {
    (deps.log ?? console.warn)(`could not note the rollback on the update's record: ${(error as Error).message}`);
  }
}

/** The refusal, on the rollback's record (or a new one: a rollback from the CLI wrote none). */
function recordFailure(deps: RollbackRestoreDeps, message: string, now: () => number): void {
  if (!deps.store) return;
  try {
    const record = deps.store.readRecord();
    const finishedAt = new Date(now()).toISOString();
    const ours = record && record.phase === 'rolling_back' && record.toImage === deps.plan.toImage;
    const next: FlyUpdateRecord = ours
      ? { ...record, phase: 'failed', action: 'rollback', finishedAt, message }
      : {
        phase: 'failed', action: 'rollback', fromImage: deps.plan.fromImage, toImage: deps.plan.toImage,
        fromVersion: proprImageVersion(deps.plan.fromImage), toVersion: proprImageVersion(deps.plan.toImage),
        startedAt: deps.plan.requestedAt, finishedAt, message,
      };
    deps.store.writeRecord(next);
  } catch (error) {
    (deps.log ?? console.warn)(`could not record the refused rollback: ${(error as Error).message}`);
  }
}

/** What a test replaces in {@link runRollbackRestoreFromEnv}: the Machines API, the database restore, the release of held work. */
export type RollbackRestoreOverrides = Partial<Pick<RollbackRestoreDeps, 'client' | 'restoreDatabase' | 'releaseHeldWork'>>;

/**
 * The restore-only boot process: the plan and the token (a Fly secret, by
 * name) from its env, the database from @propr/core. Started by
 * rollbackRestoreEnv.ts once the environment is prepared (F3): this module
 * loads @propr/core, which reads that environment when it loads.
 */
export async function runRollbackRestoreFromEnv(env: NodeJS.ProcessEnv = process.env, overrides: RollbackRestoreOverrides = {}): Promise<RollbackRestoreResult> {
  let plan: FlyRollbackRestorePlan | null = null;
  try {
    plan = JSON.parse(env[FLY_ROLLBACK_RESTORE_ENV] ?? '') as FlyRollbackRestorePlan;
  } catch {
    plan = null;
  }
  if (!plan || typeof plan.toImage !== 'string' || typeof plan.fromImage !== 'string') throw new Error(`${FLY_ROLLBACK_RESTORE_ENV} is not set to a rollback plan`);
  const app = env.FLY_APP_NAME?.trim();
  const machineId = env.FLY_MACHINE_ID?.trim();
  if (!app || !machineId) throw new Error('FLY_APP_NAME and FLY_MACHINE_ID are not set');
  if (!plan.tokenSecret) throw new Error(`${FLY_ROLLBACK_RESTORE_ENV} names no Fly secret for the token`);
  const token = readFlyTokenSecret(env, plan.tokenSecret);
  const client = overrides.client ?? createFlyMachineUpdateClient({ app, machineId, token, baseUrl: 'http://_api.internal:4280' });
  const log = (message: string) => console.log(`[update-rollback] ${message}`);
  log(`rolling Machine ${machineId} back from ${plan.fromImage} to ${plan.toImage}`);
  const core = await import('@propr/core');
  let redis: Redis | null = null;
  const connectRedis = (): Redis => {
    if (redis) return redis;
    const redisConfig = core.buildRedisRuntimeConfig(env);
    redis = redisConfig.url
      ? new Redis(redisConfig.url, { ...redisConfig.options, maxRetriesPerRequest: 2, connectTimeout: 5_000 })
      : new Redis({ ...redisConfig.options, maxRetriesPerRequest: 2, connectTimeout: 5_000 });
    redis.on('error', () => undefined);
    return redis;
  };
  const toVersion = proprImageVersion(plan.toImage);
  try {
    return await runRollbackRestore({
      plan, client, store: createUpdateStore(env), log,
      restoreDatabase: overrides.restoreDatabase ?? (() => core.restoreDatabaseForRollbackFrom(PROPR_VERSION, log, toVersion)),
      releaseHeldWork: overrides.releaseHeldWork
        ?? (() => releaseHeldWorkBeforeSwitch(createDefaultRestartGate({ redis: connectRedis, database: core.db }), log)),
    });
  } finally {
    (redis as Redis | null)?.disconnect();
    await core.closeConnection().catch(() => undefined);
  }
}

/** How long the restore-only boot waits for Redis to resume held work; then this boot fails, and is retried. */
const HOLD_RELEASE_TIMEOUT_MS = 30_000;

/**
 * Resumes what the restart hold paused, for the switch to an image that may
 * not know about the hold: resolves only when nothing it held is left
 * paused. A queue whose resume failed, a hold that cannot be read, and a
 * timeout all reject: the gate's own retry would not outlive this boot.
 */
export async function releaseHeldWorkBeforeSwitch(
  gate: Pick<RestartGate, 'releaseLeftoverHold'>,
  log: (message: string) => void,
  timeoutMs = HOLD_RELEASE_TIMEOUT_MS,
): Promise<void> {
  const released = await withTimeout(gate.releaseLeftoverHold(), timeoutMs, 'Redis did not answer');
  if (released.resumed.length > 0) log(`resumed the queues held for the restart: ${released.resumed.join(', ')}`);
  if (released.pending.length > 0) throw new Error(`the queues ${released.pending.join(', ')} are still paused`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
