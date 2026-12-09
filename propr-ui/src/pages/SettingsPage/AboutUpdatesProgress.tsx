import type { FlyRollbackPrepared, FlyUpdatePrepared } from '../../api/proprUpdateApi';
import type { GuardRecovery } from './flyUpdateWait';
import { CliFallback } from './AboutUpdatesNotes';

/** The progress of an update or rollback in Settings → About & updates (#4118), and how it is shown. */

/**
 * How long to wait for the instance to report the new version after Fly
 * restarts the Machine: as long as the rollback guard gives it before it rolls
 * the update back by itself.
 */
export const UPDATE_HEALTH_TIMEOUT_MS = 10 * 60_000;

export const PRIMARY_BUTTON = 'touch-hit rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50';
export const SECONDARY_BUTTON = 'touch-hit rounded border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
export type UpdateAction = 'update' | 'rollback';
/**
 * The operation a token or confirmation prompt resumes, so a rollback never
 * turns into an update; an update or rollback resumes the one already prepared (its guard).
 * `confirmRunningWork`: the administrator saw the warning about running work (the restart
 * interrupts it; nothing waits for it), so it is not shown again.
 */
export interface PendingAction {
  action: UpdateAction;
  confirmRunningWork: boolean;
  restoreDatabase?: boolean;
  prepared?: FlyUpdatePrepared;
  preparedRollback?: FlyRollbackPrepared;
}
export type Progress =
  | { kind: 'idle' }
  | { kind: 'token'; reason: string; pending: PendingAction }
  | { kind: 'confirm'; confirms: 'running_work' | 'database'; message: string; blockers: Array<{ signal: string; detail: string }> | null; pending: PendingAction }
  | { kind: 'restarting' | 'done' | 'timeout'; target: string; action: UpdateAction; recovery?: GuardRecovery; app?: string }
  /** A rollback the guard watching it saw refused (the Machine is back on the image it ran). */
  | { kind: 'failed'; target: string; action: UpdateAction; message: string; app?: string }
  /** The instance answers on another version and its record says the update ended (the guard rolled it back): its message. */
  | { kind: 'ended'; target: string; action: UpdateAction; message: string; rolledBack: boolean; app?: string };

export function ProgressMessage({ progress, app, busy, onRollbackUnbooted }: { progress: Progress; app: string; busy: boolean; onRollbackUnbooted(recovery: GuardRecovery): void }) {
  if (progress.kind === 'restarting') {
    const doing = progress.action === 'update' ? `Updating to ${progress.target}` : `Rolling back to ${progress.target}`;
    return (
      <div role="status">
        <p className="text-slate-700">{doing}: Fly is restarting the Machine. Waiting for the instance to report {progress.target}…</p>
        {progress.action === 'update' && progress.recovery && (
          <p className="mt-1 text-slate-600">
            If it does not come up (it exits 3 times, or is not healthy within 10 minutes), the rollback guard rolls back to {progress.recovery.fromVersion} by itself.
          </p>
        )}
        <CliFallback app={app} />
      </div>
    );
  }
  if (progress.kind === 'done') {
    const done = progress.action === 'update' ? 'Updated' : 'Rolled back';
    const reports = progress.action === 'update' ? `the instance reports ${progress.target}` : `the Machine runs ${progress.target} and answers`;
    return <p className="text-emerald-700" role="status">{done}: {reports}. Reload the page to load the {progress.action === 'update' ? 'new' : 'earlier'} dashboard.</p>;
  }
  if (progress.kind === 'failed') {
    return (
      <div className="rounded border border-red-200 bg-red-50 p-3 text-red-800" role="alert">
        <p>{progress.message}</p>
        <CliFallback app={app} />
      </div>
    );
  }
  if (progress.kind === 'ended') {
    return (
      <div className={`rounded border p-3 ${progress.rolledBack ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-red-200 bg-red-50 text-red-800'}`} role="alert" data-testid="update-ended">
        <p>{progress.message}</p>
      </div>
    );
  }
  if (progress.kind === 'timeout') {
    return (
      <div className="rounded border border-red-200 bg-red-50 p-3 text-red-800" role="alert">
        <p>The Machine did not report {progress.target} within {UPDATE_HEALTH_TIMEOUT_MS / 60_000} minutes. Check <code>fly logs --app {app}</code>.</p>
        {progress.action === 'update' && progress.recovery && (
          <div className="mt-2">
            <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => onRollbackUnbooted(progress.recovery as GuardRecovery)}>
              {busy ? 'Rolling back…' : `Roll back to ${progress.recovery.fromVersion}`}
            </button>
            <p className="mt-1 text-red-700">
              Works while the instance is down: a temporary Machine on {progress.recovery.fromVersion} starts the rollback. The Machine restarts once more on
              {' '}{progress.target}, which restores the copy of the database taken before the update if it already migrated it (changes since are discarded;
              the migrated database is kept on the volume), then switches to {progress.recovery.fromVersion}.
            </p>
          </div>
        )}
        {progress.action === 'update' && (
          <p className="mt-2">{progress.recovery ? 'Or roll back' : 'If this page cannot reach the instance, roll back'} from a terminal with <code>propr deploy fly --update --rollback --app {app}</code>.</p>
        )}
      </div>
    );
  }
  return null;
}
