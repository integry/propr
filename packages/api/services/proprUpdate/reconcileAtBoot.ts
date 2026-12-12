import { FLY_UPDATE_PIN_NOTE, compareStableVersions, isStableVersion, proprRunningVersion } from '@propr/shared';
import type { FlyUpdateRecord, UpdateStore } from './updateStore.js';

/** What Settings says about an update a rollback undid: why (when the guard rolled it back by itself), and where the database it left is kept. */
function rolledBackMessage(record: FlyUpdateRecord, currentVersion: string): string {
  const from = record.toVersion ?? record.toImage;
  const head = record.automaticRollback
    ? `Automatically rolled back from ${from} to ${currentVersion} because ${record.automaticRollback.reason}.`
    : `The update to ${from} did not come up; the Machine was rolled back to ${currentVersion}.`;
  const kept = record.keptDatabase
    ? ` The database was restored from the copy taken before the update; the one ${from} left (with its migrations) is kept at ${record.keptDatabase}.`
    : '';
  return `${head}${kept}`;
}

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
        ? rolledBackMessage(record, currentVersion)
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
  const settled = settleRecord(record, options.currentVersion ?? proprRunningVersion(), options.log ?? (message => console.warn(message)));
  if (!settled) return record;
  const next: FlyUpdateRecord = { ...settled, finishedAt: new Date((options.now ?? Date.now)()).toISOString() };
  store.writeRecord(next);
  return next;
}

/** Sends a system-failure notification to administrators; false when nobody could be told (the record stays pending). */
export type FlyUpdateNotifier = (notice: { key: string; title: string; body: string }) => Promise<boolean | void>;

/** Which notification a record owes: the operation (when it started, what it did, between which images) and its outcome. */
function notificationIdentity(record: FlyUpdateRecord): string {
  return JSON.stringify([
    record.action ?? 'update', record.startedAt, record.fromImage, record.toImage,
    record.phase, record.automaticRollback?.at ?? null, record.finishedAt ?? null,
  ]);
}

/**
 * Run at boot after {@link reconcileFlyUpdateAtBoot}: tells administrators
 * about an update rolled back by itself (or a rollback nobody watched that
 * was refused) once, then clears the record's `notifyPending`. A failure, or nobody
 * to tell (the notifier returns false), is retried by the next boot.
 */
export async function notifyFlyUpdateOutcome(
  store: Pick<UpdateStore, 'readRecord' | 'writeRecord'>,
  notify: FlyUpdateNotifier,
): Promise<boolean> {
  const record = store.readRecord();
  if (!record?.notifyPending) return false;
  const from = record.action === 'rollback' ? (record.fromVersion ?? record.fromImage) : (record.toVersion ?? record.toImage);
  // An update a rollback undid settles as `failed` with `rolledBackAt`; a failed rollback has no `rolledBackAt`.
  const rolledBack = record.action !== 'rollback' && Boolean(record.rolledBackAt);
  const title = rolledBack
    ? record.automaticRollback ? `ProPR was rolled back automatically from ${from}` : `ProPR was rolled back from ${from}`
    : `The rollback from ProPR ${from} needs attention`;
  const delivered = await notify({
    key: `fly-update:${record.startedAt}:${record.phase}:${record.automaticRollback?.at ?? record.finishedAt ?? ''}`,
    title,
    body: `${record.message ?? title} See Settings → About & updates.`,
  });
  if (delivered === false) return false;
  // Delivery awaits: an administrator may have started another update (or rollback) meanwhile, which
  // wrote its own record. Only the record this notification was about is marked told; a newer one stays as it is.
  const current = store.readRecord();
  if (!current?.notifyPending || notificationIdentity(current) !== notificationIdentity(record)) return true;
  store.writeRecord({ ...current, notifyPending: false });
  return true;
}
