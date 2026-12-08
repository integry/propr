import { flyMachineAppImage, flyMachinePreviousImage } from '@propr/shared';
import type { FlyUpdateRecord } from './updateStore.js';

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
