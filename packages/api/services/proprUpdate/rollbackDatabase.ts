import type { RollbackDatabaseState } from '@propr/core';
import { proprImageVersion } from '@propr/shared';
import { FlyUpdateError } from './flyUpdateError.js';

/**
 * The database side of a rollback from `currentVersion` to the image
 * `target` (#4118): the version to name in the Machine's restore request when
 * the image rolled back to needs the database copy taken before the update
 * (only once `confirmed`: restoring discards later changes), or null when it
 * starts on the database as it is. Refused when it needs a copy that is missing.
 */
export function requireRollbackDatabase(
  database: RollbackDatabaseState,
  input: { currentVersion: string; target: string; confirmed: boolean },
): string | null {
  if (database.kind === 'compatible') return null;
  const to = proprImageVersion(input.target) ?? input.target;
  const count = database.migrations.length;
  const changed = `${input.currentVersion} applied ${count} database migration${count === 1 ? '' : 's'} that ${to} does not have (latest: ${[...database.migrations].sort().at(-1)}), so ${to} starts only on the database as it was before the update`;
  if (database.kind === 'unavailable') {
    throw new FlyUpdateError('DATABASE_INCOMPATIBLE', 409, `${changed}, and the copy taken before the update is missing. Nothing was changed: a rollback would leave the Machine unable to start.`);
  }
  if (!input.confirmed) {
    throw new FlyUpdateError('DATABASE_RESTORE_REQUIRED', 409, `${changed}. Rolling back restores the copy taken ${database.snapshotTakenAt}; changes made since then are discarded (the current database is kept on the volume). Confirm to roll back and restore it.`);
  }
  return input.currentVersion;
}
