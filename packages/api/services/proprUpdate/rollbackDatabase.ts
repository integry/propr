import type { RollbackDatabaseState } from '@propr/core';
import { proprImageVersion } from '@propr/shared';
import { FlyUpdateError } from './flyUpdateError.js';

/**
 * Whether a rollback from `currentVersion` to the image `target` may go ahead
 * for the database (#4118). It may when the version rolled back to starts on
 * the database as it is, or when the copy taken before the update can be
 * restored and the administrator `confirmed` that (restoring discards later
 * changes); the restore itself is done by the rollback's restore-only boot.
 * Refused when the copy is missing, or when whether the version rolled back to
 * starts cannot be established (what the running version applied, or what the
 * version rolled back to ships, is unknown; or the database it started on was
 * already past the version rolled back to): never assumed compatible.
 */
export function requireRollbackDatabase(
  database: RollbackDatabaseState,
  input: { currentVersion: string; target: string; confirmed: boolean },
): void {
  if (database.kind === 'compatible') return;
  const to = proprImageVersion(input.target) ?? input.target;
  if (database.kind === 'unknown') {
    throw new FlyUpdateError('DATABASE_INCOMPATIBLE', 409, `Whether ${to} can start on the database cannot be established: ${database.reason}. Nothing was changed: a rollback could leave the Machine unable to start.`);
  }
  const count = database.migrations.length;
  const changed = `${input.currentVersion} applied ${count} database migration${count === 1 ? '' : 's'} that ${to} does not have (latest: ${[...database.migrations].sort().at(-1)}), so ${to} starts only on the database as it was before the update`;
  if (database.kind === 'unavailable') {
    throw new FlyUpdateError('DATABASE_INCOMPATIBLE', 409, `${changed}, and no copy from before the update is on the volume. Nothing was changed: a rollback would leave the Machine unable to start.`);
  }
  if (!input.confirmed) {
    throw new FlyUpdateError('DATABASE_RESTORE_REQUIRED', 409, `${changed}. Rolling back restores the copy taken ${database.snapshotTakenAt}; changes made since then are discarded (the current database is kept on the volume). Confirm to roll back and restore it.`);
  }
}
