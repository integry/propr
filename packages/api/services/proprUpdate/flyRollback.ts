import type { RollbackDatabaseState } from '@propr/core';
import {
  buildFlyRollbackRestoreBoot,
  flyMachineAppImage,
  flyRollbackRestorePlan,
  proprImageVersion,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import type { FlyUpdateContext, RollbackGuardLauncher } from './flySelfUpdate.js';
import { flyTokenFileSource, type FlyTokenCandidate } from './flyTokens.js';
import { FlyUpdateError } from './flyUpdateError.js';
import {
  createPreparedUpdates,
  type FlyRollbackPlan,
  type PreparedFlyRollback,
  type PreparedGuard,
  type PreparedOperation,
  type PrepareFlyRollbackInput,
  type RollbackFlyUpdateInput,
  type StartedFlyRollback,
} from './preparedUpdates.js';
import { requireRollbackDatabase } from './rollbackDatabase.js';
import type { FlyUpdateRecord } from './updateStore.js';

/** A prepared rollback: what it switches, and whether the administrator confirmed restoring the database. */
type PreparedRollbackPlan = FlyRollbackPlan & { restoreDatabase: boolean };

/** What the rollback takes from the self-update it belongs to (see flySelfUpdate.ts). */
export interface FlyRollbackDeps {
  currentVersion: string;
  now: () => number;
  /** How long a prepared rollback waits for its start; then its guard is removed. */
  ttlMs: number;
  requireContext: () => FlyUpdateContext;
  authorize: (context: FlyUpdateContext) => Promise<{ client: FlyMachineUpdateClient; machine: FlyMachineSnapshot; candidate: FlyTokenCandidate }>;
  launchGuard: RollbackGuardLauncher;
  /** Makes the token available to Machines as a Fly secret, by name (a token pasted in Settings is copied to one). */
  ensureTokenSecret: (context: FlyUpdateContext, candidate: FlyTokenCandidate) => Promise<void>;
  /** What a rollback to the image `target` does to the database. */
  rollbackDatabase: (target: string) => Promise<RollbackDatabaseState>;
  /** The image the Machine rolls back to (see selectRollbackTarget), or null when it owes none. */
  target: (machine: FlyMachineSnapshot) => string | null;
  /** Holds new work back, records the operation and switches the Machine (see flySelfUpdate.ts). */
  switchMachine: (input: {
    client: FlyMachineUpdateClient;
    record: FlyUpdateRecord;
    /** The switch, built once the hold is in place (see flySelfUpdate.ts). */
    body: () => Promise<FlyMachineImageUpdate['body']>;
    applied?: (machine: FlyMachineSnapshot) => boolean;
    confirmed: boolean;
    action: 'update' | 'rollback';
    failure: string;
    onRequest?: () => void;
    onRefused?: () => void;
  }) => Promise<FlyUpdateRecord>;
}

/**
 * A rollback from Settings (#4118), in two requests like an update: `prepare`
 * checks it and starts the guard Machine that watches it, and answers with
 * that guard; `rollback` then switches the Machine. Fly stops this process as
 * soon as it accepts the switch, so the answer to `rollback` may never arrive,
 * and the image rolled back to may predate every endpoint the page could ask:
 * the page already holds the guard that tells it how the rollback ended.
 */
export function createFlyRollbacks(deps: FlyRollbackDeps) {
  const preparedRollbacks = createPreparedUpdates<PreparedRollbackPlan>({ ttlMs: deps.ttlMs, now: deps.now });

  /**
   * The rollback this Machine owes now: back to the image the last update
   * replaced, through a restore-only boot on the image it runs now, which
   * restores the database (when this version migrated it) and then switches
   * the Machine to that image itself: the image rolled back to needs nothing
   * it does not have (see rollbackRestore.ts).
   */
  const planRollback = (machine: FlyMachineSnapshot, candidate: FlyTokenCandidate) => {
    const target = deps.target(machine);
    if (!target) throw new FlyUpdateError('NO_ROLLBACK_IMAGE', 409, 'No image from before an update is recorded for this Machine.');
    const requestedAt = new Date(deps.now()).toISOString();
    let update: ReturnType<typeof buildFlyRollbackRestoreBoot>;
    try {
      update = buildFlyRollbackRestoreBoot(machine, { toImage: target, token: flyTokenFileSource(candidate), requestedAt });
    } catch (error) {
      throw new FlyUpdateError('NOT_PROPR_IMAGE', 409, (error as Error).message);
    }
    const plan: FlyRollbackPlan = {
      fromImage: update.fromImage, toImage: update.toImage, fromVersion: proprImageVersion(update.fromImage), toVersion: proprImageVersion(update.toImage),
    };
    return { target, requestedAt, update, plan };
  };

  /**
   * Checks a rollback (a target, the database it leaves) and starts the guard
   * Machine that watches it on the image this instance runs: the image rolled
   * back to may predate every endpoint and field the page could ask it (see
   * rollbackGuard.ts). Nothing restarts. The page keeps the guard before it
   * asks for the switch, whose answer the restart may cut off. A guard that
   * cannot start leaves the page with the instance's own version to wait for.
   */
  const prepareRollback = async (input: PrepareFlyRollbackInput = {}): Promise<PreparedFlyRollback> => {
    const context = deps.requireContext();
    const { machine, candidate } = await deps.authorize(context);
    const restoreDatabase = input.restoreDatabase === true;
    const { target, plan } = planRollback(machine, candidate);
    requireRollbackDatabase(await deps.rollbackDatabase(target), { currentVersion: deps.currentVersion, target, confirmed: restoreDatabase });
    await deps.ensureTokenSecret(context, candidate);
    let guard: PreparedGuard | null = null;
    try {
      guard = await deps.launchGuard({
        context, machine, token: candidate, fromImage: plan.toImage, toImage: plan.fromImage,
        fromVersion: plan.toVersion, toVersion: plan.fromVersion, watchRollback: true,
      });
    } catch (error) {
      console.warn(`[update] The guard that watches the rollback could not be started (${error instanceof Error ? error.message : String(error)}); the page waits for the instance's version instead.`);
    }
    const operation = preparedRollbacks.open({ ...plan, restoreDatabase }, guard);
    return { operationId: operation.id, plan, guard: guard?.handle ?? null, expiresAt: new Date(operation.expiresAt).toISOString() };
  };

  /**
   * Switches the Machine into the restore-only boot of a prepared rollback,
   * read again first: it must still owe the same rollback. Refusals before
   * the switch (running work or a database restore to confirm, another
   * restart, the token) keep it prepared, guard included, for a retry; a
   * switch Fly refused, or a Machine that changed, drops it and its guard. A
   * switch Fly accepted, or may have, keeps the guard: it watches the rollback.
   */
  const startRollback = async (operation: PreparedOperation<PreparedRollbackPlan>, input: RollbackFlyUpdateInput): Promise<StartedFlyRollback> => {
    if (operation.starting) throw new FlyUpdateError('RESTART_IN_PROGRESS', 409, 'This rollback is already being started.');
    if (deps.now() >= operation.expiresAt) {
      await preparedRollbacks.settle(operation, false);
      throw new FlyUpdateError('UPDATE_NOT_PREPARED', 409, 'This rollback was prepared too long ago and lapsed. Start it again.');
    }
    operation.starting = true;
    // 'requested': Fly may apply the switch, so the guard must stay to watch it; 'refused': nothing will happen to watch.
    let sent = 'no' as 'no' | 'requested' | 'refused';
    try {
      const context = deps.requireContext();
      const { client, machine, candidate } = await deps.authorize(context);
      let planned: ReturnType<typeof planRollback> | null = null;
      try {
        planned = planRollback(machine, candidate);
      } catch {
        planned = null;
      }
      if (!planned || planned.plan.fromImage !== operation.plan.fromImage || planned.plan.toImage !== operation.plan.toImage) {
        await preparedRollbacks.settle(operation, false);
        throw new FlyUpdateError('MACHINE_CHANGED', 409, `Machine ${context.machineId} no longer rolls back from ${operation.plan.fromImage} to ${operation.plan.toImage} as when the rollback was prepared; nothing was changed. Start the rollback again.`);
      }
      const { target, requestedAt, plan } = planned;
      const restoreDatabase = operation.plan.restoreDatabase || input.restoreDatabase === true;
      requireRollbackDatabase(await deps.rollbackDatabase(target), { currentVersion: deps.currentVersion, target, confirmed: restoreDatabase });
      // The restore-only boot reads the token by name (the token may have changed since the rollback was prepared).
      await deps.ensureTokenSecret(context, candidate);
      // A rollback restarts the Machine just like an update does.
      const record: FlyUpdateRecord = { phase: 'rolling_back', action: 'rollback', ...plan, startedAt: requestedAt };
      const switched = await deps.switchMachine({
        client, record, confirmed: input.confirmRunningWork === true, action: 'rollback', failure: 'Rolling back the Machine image failed',
        // Either the restore-only boot is set up, or it already ran and switched the Machine.
        applied: shown => flyRollbackRestorePlan(shown.config)?.requestedAt === requestedAt || flyMachineAppImage(shown.config) === target,
        onRequest: () => { sent = 'requested'; }, onRefused: () => { sent = 'refused'; },
        // Read again once the hold is in place, so a change made to the Machine meanwhile is kept.
        body: async () => {
          let fresh: FlyMachineSnapshot;
          try {
            fresh = await client.getMachine();
          } catch (error) {
            throw new FlyUpdateError('FLY_API_FAILED', 502, `Reading this Machine again before the rollback failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          const again = (() => {
            try {
              return planRollback(fresh, candidate);
            } catch {
              return null;
            }
          })();
          if (!again || again.plan.fromImage !== plan.fromImage || again.plan.toImage !== plan.toImage) {
            await preparedRollbacks.settle(operation, false);
            throw new FlyUpdateError('MACHINE_CHANGED', 409, `Machine ${context.machineId} changed while the restart was held: it no longer rolls back from ${plan.fromImage} to ${plan.toImage}; nothing was changed. Start the rollback again.`);
          }
          return buildFlyRollbackRestoreBoot(fresh, { toImage: target, token: flyTokenFileSource(candidate), requestedAt }).body;
        },
      });
      // Also when Fly did not confirm the switch: the guard watches whatever follows.
      await preparedRollbacks.settle(operation, true);
      return { record: switched, guard: operation.guard?.handle ?? null };
    } catch (error) {
      operation.starting = false;
      // Refused by Fly: the Machine keeps its image, so there is nothing to watch.
      if (sent === 'refused') await preparedRollbacks.settle(operation, false);
      // Sent and not refused: Fly may still switch, so the guard stays to watch it.
      else if (sent === 'requested') await preparedRollbacks.settle(operation, true);
      else if (deps.now() >= operation.expiresAt) await preparedRollbacks.settle(operation, false);
      throw error;
    }
  };

  /**
   * Starts the rollback `operationId` names (see {@link prepareRollback}).
   * Without one, prepares it and starts it in the same request, for a caller
   * that does not need the guard before the switch: its answer then carries
   * the guard, unless the restart cuts that answer off.
   */
  const rollback = async (input: RollbackFlyUpdateInput = {}): Promise<StartedFlyRollback> => {
    if (input.operationId === undefined) {
      const { operationId } = await prepareRollback({ restoreDatabase: input.restoreDatabase });
      const operation = preparedRollbacks.get(operationId) as PreparedOperation<PreparedRollbackPlan>;
      try {
        return await startRollback(operation, input);
      } catch (error) {
        // Nobody else holds this operation to retry it: a rollback that did not start leaves nothing to watch.
        await preparedRollbacks.settle(operation, false);
        throw error;
      }
    }
    const operation = preparedRollbacks.get(input.operationId);
    if (!operation) {
      throw new FlyUpdateError('UPDATE_NOT_PREPARED', 409, 'This rollback is no longer prepared: it lapsed, was cancelled or was already started. Start it again.');
    }
    return startRollback(operation, input);
  };

  /** Drops a prepared rollback that will not be started, and its guard; nothing when none is prepared under that id. */
  const cancel = async (operationId: string): Promise<void> => {
    const operation = preparedRollbacks.get(operationId);
    if (!operation) return;
    if (operation.starting) throw new FlyUpdateError('RESTART_IN_PROGRESS', 409, 'The rollback is being started and can no longer be cancelled.');
    await preparedRollbacks.settle(operation, false);
  };

  return { prepare: prepareRollback, rollback, cancel };
}
