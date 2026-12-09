import { proprImageVersion, type FlyRollbackRestorePlan } from '@propr/shared';
import type { FlyUpdateRecord, UpdateStore } from './updateStore.js';

/**
 * What a rollback's restore-only boot (rollbackRestore.ts) and a rollback the
 * guard took over (rollbackTakeover.ts) write to the volume's update record.
 * Only `@propr/shared` is imported: the taken-over boot loads nothing else.
 */

interface RecordDeps {
  plan: FlyRollbackRestorePlan;
  store?: Pick<UpdateStore, 'readRecord' | 'writeRecord'>;
  log?: (message: string) => void;
}

/**
 * Marks the update this rollback undoes (a `restarting` update to the image
 * the Machine leaves), so the next boot reports a rollback, not a switch that
 * never happened. Best effort: the switch goes ahead either way.
 */
export function markUpdateRolledBack(
  deps: RecordDeps,
  now: () => number,
  keptDatabase: string | null = null,
): void {
  if (!deps.store) return;
  try {
    const record = deps.store.readRecord();
    if (!record || record.phase !== 'restarting' || (record.action ?? 'update') !== 'update' || record.rolledBackAt) return;
    const leaving = proprImageVersion(deps.plan.fromImage);
    if (record.toImage !== deps.plan.fromImage && (!leaving || record.toVersion !== leaving)) return;
    const at = new Date(now()).toISOString();
    deps.store.writeRecord({
      ...record,
      rolledBackAt: at,
      ...(keptDatabase ? { keptDatabase } : {}),
      // An automatic rollback is told to administrators by the boot of the version rolled back to.
      ...(deps.plan.automatic ? { automaticRollback: { reason: deps.plan.automatic.reason, at }, notifyPending: true } : {}),
    });
  } catch (error) {
    (deps.log ?? console.warn)(`could not note the rollback on the update's record: ${(error as Error).message}`);
  }
}

/** The refusal, on the rollback's record (or a new one: a rollback from the CLI wrote none). */
export function recordFailure(deps: RecordDeps, message: string, now: () => number): void {
  if (!deps.store) return;
  try {
    const record = deps.store.readRecord();
    const finishedAt = new Date(now()).toISOString();
    const ours = record && record.phase === 'rolling_back' && record.toImage === deps.plan.toImage;
    // A rollback nobody watches (automatic, or taken over by the guard) is told to administrators too.
    const notify = deps.plan.automatic || deps.plan.takeover ? { notifyPending: true } : {};
    const automatic = deps.plan.automatic ? { automaticRollback: { reason: deps.plan.automatic.reason, at: finishedAt } } : {};
    const next: FlyUpdateRecord = ours
      ? { ...record, phase: 'failed', action: 'rollback', finishedAt, message, ...automatic, ...notify }
      : {
        phase: 'failed', action: 'rollback', fromImage: deps.plan.fromImage, toImage: deps.plan.toImage,
        fromVersion: proprImageVersion(deps.plan.fromImage), toVersion: proprImageVersion(deps.plan.toImage),
        startedAt: deps.plan.requestedAt, finishedAt, message, ...automatic, ...notify,
      };
    deps.store.writeRecord(next);
  } catch (error) {
    (deps.log ?? console.warn)(`could not record the refused rollback: ${(error as Error).message}`);
  }
}

