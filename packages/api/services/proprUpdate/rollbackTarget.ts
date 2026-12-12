import { flyMachineAppImage, flyMachinePreviousImage, proprImageVersion } from '@propr/shared';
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
 * Either way, never the image, or the version, the Machine already runs
 * (`currentVersion`, this process's, when the Machine is not read): that
 * target was consumed.
 */
export function selectRollbackTarget(
  config: Record<string, unknown> | undefined | null,
  record: FlyUpdateRecord | null,
  currentVersion: string | null = null,
): string | null {
  const running = config ? flyMachineAppImage(config) : null;
  // The version the Machine runs: from its image when it is read, else this process's own.
  const runningVersion = config ? proprImageVersion(running) : currentVersion;
  // A target the Machine already runs is consumed: a rollback that finished, then a deploy of the
  // same version (whatever its tag or digest), must not offer a rollback to the version running.
  const consumed = (image: string | null) => !image || image === running
    || (runningVersion !== null && proprImageVersion(image) === runningVersion);
  if (!config) {
    const owed = outstandingRollbackImage(record);
    return consumed(owed) ? null : owed;
  }
  const previous = flyMachinePreviousImage(config);
  if (previous && !consumed(previous)) return previous;
  const owed = outstandingRollbackImage(record);
  return consumed(owed) ? null : owed;
}
