import type { FlyUpdateRecord, ProprUpdateStatus } from '../../api/proprUpdateApi';
import { formatDateTime } from '../../utils/dateFormat';
import { versionFromImage } from './flyUpdateWait';

/** What Settings → About & updates says about the Fly Machine, its last update and its rollback (#4118). */

export function LastUpdate({ record }: { record: FlyUpdateRecord }) {
  const finished = record.finishedAt ? `, ${formatDateTime(record.finishedAt) || record.finishedAt}` : '';
  return (
    <p className="text-slate-600" data-testid="last-update">
      Last update: {record.fromImage} → {record.toImage} ({record.phase.replace('_', ' ')}{finished}).{record.message ? ` ${record.message}` : ''}
    </p>
  );
}

export function PinNote({ note }: { note: string }) {
  return (
    <p className="rounded border border-slate-200 bg-slate-50 px-3 py-2 text-slate-600">
      After an update this Machine runs a newer image than the one the repository&apos;s <code>fly.toml</code> pins, and a later
      {' '}<strong>Deploy</strong> from the Fly dashboard with an older pin goes back to the older image (a database already migrated by
      the newer version then refuses to start, without changes). {note.replace('`main`', 'main')}
    </p>
  );
}

export function MachineSummary({ fly }: { fly: ProprUpdateStatus['fly'] }) {
  return (
    <p className="text-slate-600">
      Runs on Fly app <code>{fly.app}</code>, Machine <code>{fly.machineId}</code>{fly.imageRef ? <> (image <code>{fly.imageRef}</code>)</> : null}.
      The update switches this Machine to the new image; Fly restarts it and migrations run on boot. Running work is interrupted, as on any restart.
    </p>
  );
}

/** What rolling back does to the database, said before the administrator asks for it. */
export function RollbackDatabaseNote({ fly, current }: { fly: ProprUpdateStatus['fly']; current: string }) {
  const database = fly.rollbackDatabase;
  const target = versionFromImage(fly.rollbackImage) ?? fly.rollbackImage;
  if (!database || database.kind === 'compatible') return null;
  if (database.kind === 'unknown') {
    return <p className="text-red-700" data-testid="rollback-database">Rolling back to {target} is not offered: whether {target} can start on the database is unknown ({database.reason}).</p>;
  }
  const migrated = `${current} migrated the database (${database.migrations.length} migration${database.migrations.length === 1 ? '' : 's'} ${target} does not have)`;
  if (database.kind === 'unavailable') {
    return <p className="text-red-700" data-testid="rollback-database">Rolling back to {target} is not offered: {migrated}, and the copy taken before the update is missing, so {target} would not start.</p>;
  }
  return (
    <p className="text-amber-800" data-testid="rollback-database">
      {migrated}: rolling back restores the copy taken {formatDateTime(database.snapshotTakenAt) || database.snapshotTakenAt}, before the update.
      Changes made since are discarded (the current database is kept on the volume).
    </p>
  );
}
