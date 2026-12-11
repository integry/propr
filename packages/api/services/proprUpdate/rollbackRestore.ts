import { readFlyTokenSecret } from './rollbackGuard.js';
import {
  FLY_ROLLBACK_RESTORE_ENV,
  proprRunningVersion,
  buildFlyMachineRollbackSwitch,
  buildFlyRollbackRestoreAbort,
  flyMachineAppImage,
  flyRollbackCliCommand,
  flyRollbackRestorePlan,
  proprImageVersion,
  reconcileFailedFlySwitch,
  type FlyMachineUpdateClient,
  type FlyRollbackRestorePlan,
} from '@propr/shared';
import type { RollbackRestoreOutcome } from '@propr/core';
import { createUpdateStore, type UpdateStore } from './updateStore.js';
import { flyMachineUpdateClient, flyMachines } from './flyMachines.js';
import { markUpdateRolledBack, recordFailure } from './rollbackRestoreRecord.js';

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
 *  2. switches the Machine, through the Machines API, to the earlier image
 *     with the app's own command: that image boots on a database it knows.
 *     When the running version failed before it migrated (no record of its
 *     own), the database is judged against the migrations the version rolled
 *     back to recorded on the volume, and fits it when nothing beyond them
 *     was applied (a version with no such record is unknown, and refused);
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
    const reason = refusalMessage(plan, database);
    recordFailure(deps, reason, now);
    log(reason);
    await client.updateMachine(buildFlyRollbackRestoreAbort(machine));
    return { status: 'aborted', reason };
  }
  log(database.status === 'restored'
    ? `database restored as ${proprImageVersion(plan.toImage) ?? plan.toImage} left it; switching to ${plan.toImage}`
    : `the database needs no restore; switching to ${plan.toImage}`);

  markUpdateRolledBack(deps, now, database.status === 'restored' ? database.kept : null);
  const update = buildFlyMachineRollbackSwitch(machine, plan.toImage);
  try {
    await client.updateMachine(update.body);
  } catch (error) {
    const { outcome } = await reconcileFailedFlySwitch(error, () => client.getMachine(), plan.toImage);
    if (outcome !== 'switched') throw error;
  }
  return { status: 'switched', database: database.status };
}

/** Why the restore-only boot switched nothing, and what to do: restore the database, then the CLI rollback. */
function refusalMessage(plan: FlyRollbackRestorePlan, database: Extract<RollbackRestoreOutcome, { status: 'refused' }>): string {
  const to = proprImageVersion(plan.toImage) ?? plan.toImage;
  const consequence = database.keepFailed
    ? 'so the restore, which would overwrite it, was not made'
    : database.unknown ? `so whether ${to} starts on the database cannot be told` : `so ${to} would not start on the database`;
  return `The rollback to ${plan.toImage} was not made: ${database.reason}, ${consequence}. `
    + `The database is unchanged and the Machine was put back on ${plan.fromImage}. `
    + `Restore the database, then roll back from a terminal with \`${flyRollbackCliCommand(process.env.FLY_APP_NAME?.trim() || null)}\`.`;
}

/** What a test replaces in {@link runRollbackRestoreFromEnv}: the Machines API, the database restore. */
export type RollbackRestoreOverrides = Partial<Pick<RollbackRestoreDeps, 'client' | 'restoreDatabase'>>;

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
  const client = overrides.client ?? flyMachineUpdateClient(flyMachines(app, token), machineId);
  const log = (message: string) => console.log(`[update-rollback] ${message}`);
  log(`rolling Machine ${machineId} back from ${plan.fromImage} to ${plan.toImage}`);
  const core = await import('@propr/core');
  const toVersion = proprImageVersion(plan.toImage);
  try {
    return await runRollbackRestore({
      plan, client, store: createUpdateStore(env), log,
      restoreDatabase: overrides.restoreDatabase ?? (() => core.restoreDatabaseForRollbackFrom(proprRunningVersion(), log, toVersion)),
    });
  } finally {
    await core.closeConnection().catch(() => undefined);
  }
}
