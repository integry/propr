import { describeProprVersion } from '@propr/shared';
import type { FlyUpdateRecord, ProprUpdateStatus } from '../../api/proprUpdateApi';
import { formatDateTime } from '../../utils/dateFormat';
import { lastUpdateLabel, versionFromImage } from './flyUpdateWait';

/** What Settings → About & updates says about the Fly Machine, its last update and its rollback (#4118). */

export function LastUpdate({ record }: { record: FlyUpdateRecord }) {
  const finished = record.finishedAt ? `, ${formatDateTime(record.finishedAt) || record.finishedAt}` : '';
  return (
    <p className="text-slate-600" data-testid="last-update">
      Last update: {record.fromImage} → {record.toImage} ({lastUpdateLabel(record)}{finished}).{record.message ? ` ${record.message}` : ''}
    </p>
  );
}

/** The terminal fallback every message after an update names: it needs nothing from the instance. */
export function CliFallback({ app }: { app: string }) {
  return <p className="mt-1 text-slate-600">If this page cannot reach the instance, roll back from a terminal with <code>propr deploy fly --update --rollback --app {app}</code>.</p>;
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
  const target = describeProprVersion(versionFromImage(fly.rollbackImage) ?? fly.rollbackImage);
  if (!database || database.kind === 'compatible') return null;
  if (database.kind === 'unknown') {
    return <p className="text-red-700" data-testid="rollback-database">Rolling back to {target} is not offered: whether {target} can start on the database is unknown ({database.reason}).</p>;
  }
  const migrated = `${describeProprVersion(current)} migrated the database (${database.migrations.length} migration${database.migrations.length === 1 ? '' : 's'} ${target} does not have)`;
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

/** The running and latest version, and when the latest was checked. */
export function VersionSummary({ status }: { status: ProprUpdateStatus | null }) {
  const latest = status?.latest;
  return (
    <dl className="mb-6 grid max-w-2xl grid-cols-1 gap-x-6 gap-y-3 text-[12px] leading-5 sm:grid-cols-2">
      <div>
        <dt className="text-slate-500">Current version</dt>
        <dd className="mt-0.5 font-medium text-slate-900" data-testid="current-version">{status?.build?.label ?? (status ? describeProprVersion(status.currentVersion) : '—')}</dd>
      </div>
      <div>
        <dt className="text-slate-500">Latest version</dt>
        <dd className="mt-0.5 font-medium text-slate-900">
          {latest
            ? <>{latest.version} <a className="font-normal text-primary-700 underline" href={latest.releaseNotesUrl} target="_blank" rel="noreferrer">Release notes</a></>
            : status && !status.enabled ? 'Not checked' : '—'}
        </dd>
      </div>
      {status?.checkedAt && (
        <div>
          <dt className="text-slate-500">Last checked</dt>
          <dd className="mt-0.5 font-medium text-slate-900">{formatDateTime(status.checkedAt) || status.checkedAt}</dd>
        </div>
      )}
    </dl>
  );
}
