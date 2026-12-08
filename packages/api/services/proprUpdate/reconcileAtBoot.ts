import { FLY_UPDATE_PIN_NOTE, PROPR_VERSION, compareStableVersions, isStableVersion } from '@propr/shared';
import type { FlyUpdateRecord, UpdateStore } from './updateStore.js';

/** The record the previous process left, settled against the version now running; null when nothing changes. */
function settleRecord(record: FlyUpdateRecord, currentVersion: string, log: (message: string) => void): Omit<FlyUpdateRecord, 'finishedAt'> | null {
  const target = record.toVersion;
  const pending = record.phase === 'restarting' || record.phase === 'rolling_back';
  if (pending && target && target === currentVersion) {
    const updated = record.phase === 'restarting';
    return {
      ...record,
      phase: updated ? 'completed' : 'rolled_back',
      message: updated ? `Updated to ${currentVersion}.` : `Rolled back to ${currentVersion}.`,
    };
  }
  // Still (or again) on the image the update replaced.
  if (record.phase === 'restarting' && record.fromVersion && record.fromVersion === currentVersion && target !== currentVersion) {
    // A rollback's restore-only boot marks the update it undoes; without that mark, nothing was rolled back:
    // the process stopped after recording the update, before Fly applied (or was even sent) the switch.
    return {
      ...record,
      phase: 'failed',
      message: record.rolledBackAt
        ? `The update to ${target ?? record.toImage} did not come up; the Machine was rolled back to ${currentVersion}.`
        : `The update to ${target ?? record.toImage} never took effect: the Machine still runs ${currentVersion}, and no rollback was made (the switch was not applied). Start the update again.`,
    };
  }
  const downgraded = record.phase === 'completed' && target && isStableVersion(target) && isStableVersion(currentVersion)
    && compareStableVersions(currentVersion, target) < 0;
  if (!downgraded) return null;
  const message = `This Machine was updated to ProPR ${target} from Settings, but now runs ${currentVersion}: `
    + 'a Deploy from the Fly dashboard (or fly deploy) used a fly.toml that pins an older image. '
    + FLY_UPDATE_PIN_NOTE;
  log(`[update] ${message}`);
  return { ...record, phase: 'replaced', message };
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
  const settled = settleRecord(record, options.currentVersion ?? PROPR_VERSION, options.log ?? (message => console.warn(message)));
  if (!settled) return record;
  const next: FlyUpdateRecord = { ...settled, finishedAt: new Date((options.now ?? Date.now)()).toISOString() };
  store.writeRecord(next);
  return next;
}
