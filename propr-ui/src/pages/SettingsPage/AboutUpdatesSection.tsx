import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelFlyUpdate,
  checkProprUpdateNow,
  getProprUpdateStatus,
  NO_ANSWER,
  prepareFlyUpdate,
  ProprUpdateError,
  readRunningVersion,
  rollbackFlyUpdate,
  rollbackThroughGuard,
  saveFlyUpdateToken,
  startFlyUpdate,
  type FlyUpdatePrepared,
  type FlyUpdateRecord,
  type ProprUpdateStatus,
} from '../../api/proprUpdateApi';
import { SettingsField, SettingsSection, SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';
import SecretInput from './SecretInput';
import { forgetWait, recallWait, rememberWait, type GuardRecovery, type UpdateWait } from './flyUpdateWait';
import { formatDateTime } from '../../utils/dateFormat';

/** How long to wait for the instance to report the new version after Fly restarts the Machine. */
export const UPDATE_HEALTH_TIMEOUT_MS = 5 * 60_000;
const UPDATE_POLL_INTERVAL_MS = 3_000;

const PRIMARY_BUTTON = 'touch-hit rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON = 'touch-hit rounded border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
type UpdateAction = 'update' | 'rollback';
/**
 * The operation a token or confirmation prompt resumes, so a rollback never
 * turns into an update; an update resumes the update already prepared (its guard).
 */
interface PendingAction { action: UpdateAction; confirmRunningWork: boolean; restoreDatabase?: boolean; prepared?: FlyUpdatePrepared }
type Progress =
  | { kind: 'idle' }
  | { kind: 'token'; reason: string; pending: PendingAction }
  | { kind: 'confirm'; confirms: 'running_work' | 'database'; message: string; blockers: Array<{ signal: string; detail: string }> | null; pending: PendingAction }
  | { kind: 'restarting' | 'done' | 'timeout'; target: string; action: UpdateAction; recovery?: GuardRecovery };


/** A request whose answer the restart cut off: it may have been applied. */
const noAnswer = (reason: unknown) => reason instanceof ProprUpdateError && reason.code === NO_ANSWER;

function headerState(status: ProprUpdateStatus | null, error: string | null): { tone: SettingsStatusTone; label: string } {
  if (error && !status) return { tone: 'error', label: 'Unavailable' };
  if (!status) return { tone: 'pending', label: 'Loading…' };
  if (!status.enabled) return { tone: 'pending', label: 'Update check off' };
  if (status.updateAvailable && status.latest) return { tone: 'warn', label: `Update available · ${status.latest.version}` };
  if (!status.latest) return { tone: 'pending', label: status.error ? 'Check failed' : 'Checking…' };
  return { tone: 'ok', label: 'Up to date' };
}

function versionFromImage(image: string | null | undefined): string | null {
  return /:(\d+\.\d+\.\d+)(?:@|$)/.exec(image ?? '')?.[1] ?? null;
}

/** The update or rollback, its refusals (token, running work, database) and the wait for the instance to report the new version. */
function useUpdateFlow() {
  const [status, setStatus] = useState<ProprUpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress>({ kind: 'idle' });
  const cancelled = useRef(false);

  const reload = useCallback(() => getProprUpdateStatus().then(value => { if (!cancelled.current) setStatus(value); }), []);

  const waitForVersion = useCallback(async (target: string, action: UpdateAction, recovery?: GuardRecovery, deadline = Date.now() + UPDATE_HEALTH_TIMEOUT_MS) => {
    setProgress({ kind: 'restarting', target, action, recovery });
    while (!cancelled.current) {
      await new Promise(resolve => setTimeout(resolve, UPDATE_POLL_INTERVAL_MS));
      const version = await readRunningVersion();
      const finished = version === target ? 'done' : Date.now() >= deadline ? 'timeout' : null;
      if (finished) {
        // Kept past a timeout: the guard still offers the rollback after a reload.
        if (finished === 'done' && action === 'update') forgetWait();
        setProgress({ kind: finished, target, action, recovery });
        reload().catch(() => undefined);
        return;
      }
    }
  }, [reload]);

  useEffect(() => {
    cancelled.current = false;
    reload().catch((reason: Error) => { if (!cancelled.current) setError(reason.message); });
    // A reload while an update restarts the instance: keep waiting, with the guard.
    const wait = recallWait();
    if (wait) void waitForVersion(wait.target, 'update', wait.recovery, wait.deadline);
    return () => { cancelled.current = true; };
  }, [reload, waitForVersion]);

  /** Turns a refusal into the prompt that resumes `pending`; false when it is only an error to show. */
  const refuse = (reason: unknown, pending: PendingAction | null): boolean => {
    if (pending && reason instanceof ProprUpdateError && (reason.code === 'TOKEN_REQUIRED' || reason.code === 'TOKEN_INSUFFICIENT')) {
      setProgress({ kind: 'token', reason: reason.message, pending });
      return true;
    }
    if (pending && reason instanceof ProprUpdateError && reason.code === 'RUNNING_WORK') {
      setProgress({ kind: 'confirm', confirms: 'running_work', message: reason.message, blockers: reason.blockers, pending });
      return true;
    }
    if (pending?.action === 'rollback' && reason instanceof ProprUpdateError && reason.code === 'DATABASE_RESTORE_REQUIRED') {
      setProgress({ kind: 'confirm', confirms: 'database', message: reason.message, blockers: null, pending });
      return true;
    }
    setError((reason as Error).message);
    return false;
  };

  /** Runs `action` with the busy flag and error reset; refusals of `pending` become prompts that resume it. */
  const run = async (action: () => Promise<void>, pending: PendingAction | null = null) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      refuse(reason, pending);
    } finally {
      setBusy(false);
    }
  };

  /** Drops an update that was prepared and will not be started now, with its guard. */
  const drop = (prepared: FlyUpdatePrepared | undefined) => {
    if (prepared) void cancelFlyUpdate(prepared.operationId).catch(() => undefined);
  };

  /**
   * Prepares the update (its guard comes up; nothing restarts), keeps the
   * guard, then asks for the switch. A start with no answer of the
   * instance's own may have switched it: wait for the version all the same.
   */
  const update = (confirmRunningWork = false, prepared?: FlyUpdatePrepared) => run(async () => {
    let ready = prepared;
    if (!ready) {
      const version = status?.latest?.version;
      if (!version) return;
      ready = await prepareFlyUpdate({ version });
    }
    const fromVersion = ready.plan.fromVersion ?? versionFromImage(ready.plan.fromImage);
    const recovery = ready.guard && fromVersion ? { guard: ready.guard, fromVersion } : undefined;
    const wait: UpdateWait = { target: ready.plan.toVersion, deadline: Date.now() + UPDATE_HEALTH_TIMEOUT_MS, recovery };
    rememberWait(wait);
    try {
      await startFlyUpdate({ operationId: ready.operationId, confirmRunningWork });
    } catch (reason) {
      if (!noAnswer(reason)) {
        forgetWait();
        // Not started: a prompt resumes this prepared update; otherwise its guard goes.
        if (!refuse(reason, { action: 'update', confirmRunningWork, prepared: ready })) {
          drop(ready);
          setProgress({ kind: 'idle' });
        }
        return;
      }
    }
    void waitForVersion(wait.target, 'update', wait.recovery, wait.deadline);
  }, { action: 'update', confirmRunningWork });

  /** Rolls back through the instance; with no answer of its own, it may be restarting into `expected` already. */
  const rollbackInstance = async (input: { confirmRunningWork: boolean; restoreDatabase?: boolean }, expected: string | null) => {
    try {
      const accepted = await rollbackFlyUpdate(input.restoreDatabase ? input : { confirmRunningWork: input.confirmRunningWork });
      void waitForVersion(accepted.update.toVersion ?? versionFromImage(accepted.update.toImage) ?? expected ?? '', 'rollback');
    } catch (reason) {
      if (!noAnswer(reason) || !expected) throw reason;
      void waitForVersion(expected, 'rollback');
    }
  };

  /**
   * One-click recovery when the new image never came up: the guard Machine
   * rolls back (the instance's own endpoint is down with it). If the instance
   * did come up meanwhile, the guard refuses and its own rollback applies.
   */
  const rollbackUnbooted = (recovery: GuardRecovery) => run(async () => {
    try {
      const accepted = await rollbackThroughGuard(recovery.guard);
      forgetWait();
      void waitForVersion(accepted.update.toVersion ?? recovery.fromVersion, 'rollback');
    } catch (reason) {
      if (!(reason instanceof ProprUpdateError) || reason.code !== 'UPDATE_RUNNING') throw reason;
      forgetWait();
      await rollbackInstance({ confirmRunningWork: false }, recovery.fromVersion);
    }
  }, { action: 'rollback', confirmRunningWork: false });

  const rollback = (confirmRunningWork = false, restoreDatabase = false) => run(
    () => rollbackInstance({ confirmRunningWork, restoreDatabase }, versionFromImage(status?.fly.rollbackImage)),
    { action: 'rollback', confirmRunningWork, restoreDatabase },
  );

  /** Resumes the operation a prompt interrupted. */
  const resume = (pending: PendingAction) => (pending.action === 'rollback'
    ? rollback(pending.confirmRunningWork, pending.restoreDatabase === true)
    : update(pending.confirmRunningWork, pending.prepared));

  /** Closes a prompt without going on: a prepared update's guard is removed. */
  const dismiss = (pending: PendingAction) => {
    drop(pending.prepared);
    setProgress({ kind: 'idle' });
  };

  const saveTokenAndContinue = async (token: string, pending: PendingAction) => {
    let saved = false;
    await run(async () => {
      setStatus(await saveFlyUpdateToken(token));
      setProgress({ kind: 'idle' });
      saved = true;
    });
    if (saved) await resume(pending);
  };

  const checkNow = () => run(async () => { setStatus(await checkProprUpdateNow()); });

  return { status, error, busy, progress, update, saveTokenAndContinue, rollback, rollbackUnbooted, resume, dismiss, checkNow };
}

function VersionSummary({ status }: { status: ProprUpdateStatus | null }) {
  const latest = status?.latest;
  return (
    <dl className="mb-6 grid max-w-2xl grid-cols-1 gap-x-6 gap-y-3 text-[12px] leading-5 sm:grid-cols-2">
      <div>
        <dt className="text-slate-500">Current version</dt>
        <dd className="mt-0.5 font-medium text-slate-900" data-testid="current-version">{status?.currentVersion ?? '—'}</dd>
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

function TokenPrompt({ reason, app, action, busy, onSave, onCancel }: { reason: string; app: string; action: UpdateAction; busy: boolean; onSave(token: string): void; onCancel(): void }) {
  const [token, setToken] = useState('');
  return (
    <div className="rounded border border-slate-200 bg-slate-50 p-3">
      <p className="mb-2 text-slate-700">{reason}</p>
      <SettingsField
        label="Fly deploy token"
        htmlFor="fly-update-token"
        helperText={`Scoped to this app: run fly tokens create deploy -a ${app}. It is checked against this Machine, then stored encrypted on the volume.`}
      >
        <SecretInput id="fly-update-token" label="Fly deploy token" value={token} onChange={setToken} className={SETTINGS_CONTROL} placeholder="FlyV1 …" />
      </SettingsField>
      <div className="flex gap-2">
        <button type="button" className={PRIMARY_BUTTON} disabled={busy || !token.trim()} onClick={() => onSave(token)}>
          {busy ? 'Checking…' : action === 'rollback' ? 'Save token and roll back' : 'Save token and update'}
        </button>
        <button type="button" className={SECONDARY_BUTTON} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function RunningWorkPrompt({ progress, busy, onConfirm, onCancel }: { progress: Extract<Progress, { kind: 'confirm' }>; busy: boolean; onConfirm(): void; onCancel(): void }) {
  return (
    <div className="rounded border border-amber-200 bg-amber-50 p-3" role="alert">
      <p className="mb-2 text-amber-900">{progress.message}</p>
      {progress.blockers && progress.blockers.length > 0 && (
        <ul className="mb-2 list-disc pl-5 text-amber-900">{progress.blockers.map(blocker => <li key={blocker.detail}>{blocker.detail}</li>)}</ul>
      )}
      <div className="flex gap-2">
        <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={onConfirm}>
          {progress.confirms === 'database' ? 'Roll back and restore the database' : progress.pending.action === 'rollback' ? 'Roll back anyway' : 'Update anyway'}
        </button>
        <button type="button" className={SECONDARY_BUTTON} disabled={busy} onClick={onCancel}>Wait</button>
      </div>
    </div>
  );
}

function ProgressMessage({ progress, app, busy, onRollbackUnbooted }: { progress: Progress; app: string; busy: boolean; onRollbackUnbooted(recovery: GuardRecovery): void }) {
  if (progress.kind === 'restarting') {
    const doing = progress.action === 'update' ? `Updating to ${progress.target}` : `Rolling back to ${progress.target}`;
    return <p className="text-slate-700" role="status">{doing}: Fly is restarting the Machine. Waiting for the instance to report {progress.target}…</p>;
  }
  if (progress.kind === 'done') {
    const done = progress.action === 'update' ? 'Updated' : 'Rolled back';
    return <p className="text-emerald-700" role="status">{done}: the instance reports {progress.target}. Reload the page to load the new dashboard.</p>;
  }
  if (progress.kind === 'timeout') {
    return (
      <div className="rounded border border-red-200 bg-red-50 p-3 text-red-800" role="alert">
        <p>The Machine did not report {progress.target} within five minutes. Check <code>fly logs --app {app}</code>.</p>
        {progress.action === 'update' && progress.recovery && (
          <div className="mt-2">
            <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => onRollbackUnbooted(progress.recovery as GuardRecovery)}>
              {busy ? 'Rolling back…' : `Roll back to ${progress.recovery.fromVersion}`}
            </button>
            <p className="mt-1 text-red-700">
              Works while the instance is down: a temporary Machine on {progress.recovery.fromVersion} switches it back. If {progress.target} already
              migrated the database, {progress.recovery.fromVersion} restores the copy taken before the update as it starts (changes since are discarded;
              the migrated database is kept on the volume).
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

function LastUpdate({ record }: { record: FlyUpdateRecord }) {
  const finished = record.finishedAt ? `, ${formatDateTime(record.finishedAt) || record.finishedAt}` : '';
  return (
    <p className="text-slate-600" data-testid="last-update">
      Last update: {record.fromImage} → {record.toImage} ({record.phase.replace('_', ' ')}{finished}).{record.message ? ` ${record.message}` : ''}
    </p>
  );
}

function PinNote({ note }: { note: string }) {
  return (
    <p className="rounded border border-slate-200 bg-slate-50 px-3 py-2 text-slate-600">
      After an update this Machine runs a newer image than the one the repository&apos;s <code>fly.toml</code> pins, and a later
      {' '}<strong>Deploy</strong> from the Fly dashboard with an older pin goes back to the older image (a database already migrated by
      the newer version then refuses to start, without changes). {note.replace('`main`', 'main')}
    </p>
  );
}

/** Which actions the Fly panel offers in this state. */
function panelActions(status: ProprUpdateStatus, progress: Progress, canUpdate: boolean) {
  const prompting = progress.kind === 'token' || progress.kind === 'confirm';
  const active = progress.kind === 'restarting' || progress.kind === 'done';
  return {
    offerUpdate: Boolean(status.updateAvailable && status.latest && canUpdate && !prompting && !active),
    offerRollback: Boolean(canUpdate && status.fly.rollbackImage && !prompting && progress.kind !== 'restarting'),
  };
}

function MachineSummary({ fly }: { fly: ProprUpdateStatus['fly'] }) {
  return (
    <p className="text-slate-600">
      Runs on Fly app <code>{fly.app}</code>, Machine <code>{fly.machineId}</code>{fly.imageRef ? <> (image <code>{fly.imageRef}</code>)</> : null}.
      The update switches this Machine to the new image; Fly restarts it and migrations run on boot. Running work is interrupted, as on any restart.
    </p>
  );
}

/** What rolling back does to the database, said before the administrator asks for it. */
function RollbackDatabaseNote({ fly, current }: { fly: ProprUpdateStatus['fly']; current: string }) {
  const database = fly.rollbackDatabase;
  const target = versionFromImage(fly.rollbackImage) ?? fly.rollbackImage;
  if (!database || database.kind === 'compatible') return null;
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

function FlyUpdatePanel({ flow, canUpdate }: { flow: ReturnType<typeof useUpdateFlow>; canUpdate: boolean }) {
  const { status, busy, progress } = flow;
  if (!status?.fly.supported) return null;
  const { fly } = status;
  const app = fly.app ?? '<app>';
  const last = fly.lastUpdate;
  const { offerUpdate, offerRollback } = panelActions(status, progress, canUpdate);
  return (
    <div className="max-w-2xl space-y-4 text-[12px] leading-5" data-testid="fly-update">
      <p className="text-sm font-medium text-slate-900">Update on Fly</p>
      <MachineSummary fly={fly} />
      {offerUpdate && (
        <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => void flow.update()}>
          {busy ? 'Starting…' : `Update to v${status.latest?.version}`}
        </button>
      )}
      {status.updateAvailable && !canUpdate && <p className="text-slate-600">An administrator who manages the runtime can update this instance.</p>}
      {progress.kind === 'token' && (
        <TokenPrompt reason={progress.reason} app={app} action={progress.pending.action} busy={busy} onSave={token => void flow.saveTokenAndContinue(token, progress.pending)} onCancel={() => flow.dismiss(progress.pending)} />
      )}
      {progress.kind === 'confirm' && (
        <RunningWorkPrompt
          progress={progress}
          busy={busy}
          onConfirm={() => void flow.resume(progress.confirms === 'database' ? { ...progress.pending, restoreDatabase: true } : { ...progress.pending, confirmRunningWork: true })}
          onCancel={() => flow.dismiss(progress.pending)}
        />
      )}
      <ProgressMessage progress={progress} app={app} busy={busy} onRollbackUnbooted={recovery => void flow.rollbackUnbooted(recovery)} />
      {last && <LastUpdate record={last} />}
      {offerRollback && fly.rollbackImage && <RollbackDatabaseNote fly={fly} current={status.currentVersion} />}
      {offerRollback && fly.rollbackImage && fly.rollbackDatabase?.kind !== 'unavailable' && (
        <button type="button" className={SECONDARY_BUTTON} disabled={busy} onClick={() => void flow.rollback()}>
          Roll back to {versionFromImage(fly.rollbackImage) ?? fly.rollbackImage}
        </button>
      )}
      <PinNote note={fly.pinNote} />
    </div>
  );
}

/**
 * Settings → About & updates (#4118): the running and latest ProPR version,
 * and on Fly a one-click update of this instance's own Machine with progress,
 * a check that the restarted instance reports the new version and a one-click rollback.
 */
export default function AboutUpdatesSection({ canUpdate }: { canUpdate: boolean }) {
  const flow = useUpdateFlow();
  const { status, error, busy, progress } = flow;
  const state = headerState(status, error);
  return (
    <SettingsSection
      title="About & updates"
      description="The ProPR version this instance runs and the latest stable release."
      status={<SettingsStatus tone={state.tone} role="status">{state.label}</SettingsStatus>}
    >
      <VersionSummary status={status} />
      {status && !status.enabled && (
        <p className="mb-4 max-w-2xl text-[12px] leading-5 text-slate-600">The release check is off ({status.disabledReason}).</p>
      )}
      {status?.error && <p className="mb-4 max-w-2xl text-[12px] leading-5 text-amber-700">The last check failed: {status.error}</p>}
      {status?.enabled && (
        <div className="mb-6">
          <button type="button" className={SECONDARY_BUTTON} disabled={busy || progress.kind === 'restarting'} onClick={() => void flow.checkNow()}>Check now</button>
        </div>
      )}
      {status && !status.fly.supported && status.updateAvailable && (
        <p className="mb-4 max-w-2xl text-[12px] leading-5 text-slate-600">
          Update this deployment the way it was installed: pull the new release and restart the stack. See the release notes for upgrade steps.
        </p>
      )}
      <FlyUpdatePanel flow={flow} canUpdate={canUpdate} />
      {error && <p className="mt-4 max-w-2xl text-[12px] text-red-600" role="alert">{error}</p>}
    </SettingsSection>
  );
}
