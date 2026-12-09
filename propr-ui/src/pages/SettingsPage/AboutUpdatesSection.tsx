import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelFlyUpdate,
  checkProprUpdateNow,
  getProprUpdateStatus,
  NO_ANSWER,
  prepareFlyRollback,
  prepareFlyUpdate,
  ProprUpdateError,
  readGuardRollback,
  readRunningVersion,
  rollbackFlyUpdate,
  rollbackThroughGuard,
  saveFlyUpdateToken,
  startFlyUpdate,
  type FlyRollbackGuard,
  type FlyRollbackPrepared,
  type FlyUpdatePrepared,
  type ProprUpdateStatus,
} from '../../api/proprUpdateApi';
import { SettingsField, SettingsSection, SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';
import SecretInput from './SecretInput';
import { forgetWait, recallWait, rememberWait, versionFromImage, type GuardRecovery, type UpdateWait } from './flyUpdateWait';
import { endedFor, monitorGuard, type GuardMonitor } from './rollbackGuardMonitor';
import { CliFallback, LastUpdate, MachineSummary, PinNote, RollbackDatabaseNote, VersionSummary } from './AboutUpdatesNotes';

/**
 * How long to wait for the instance to report the new version after Fly
 * restarts the Machine: as long as the rollback guard gives it before it rolls
 * the update back by itself.
 */
export const UPDATE_HEALTH_TIMEOUT_MS = 10 * 60_000;
const UPDATE_POLL_INTERVAL_MS = 3_000;

const PRIMARY_BUTTON = 'touch-hit rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON = 'touch-hit rounded border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
type UpdateAction = 'update' | 'rollback';
/**
 * The operation a token or confirmation prompt resumes, so a rollback never
 * turns into an update; an update or rollback resumes the one already prepared (its guard).
 */
interface PendingAction {
  action: UpdateAction;
  confirmRunningWork: boolean;
  restoreDatabase?: boolean;
  prepared?: FlyUpdatePrepared;
  preparedRollback?: FlyRollbackPrepared;
}
type Progress =
  | { kind: 'idle' }
  | { kind: 'token'; reason: string; pending: PendingAction }
  | { kind: 'confirm'; confirms: 'running_work' | 'database'; message: string; blockers: Array<{ signal: string; detail: string }> | null; pending: PendingAction }
  | { kind: 'restarting' | 'done' | 'timeout'; target: string; action: UpdateAction; recovery?: GuardRecovery; app?: string }
  /** A rollback the guard watching it saw refused (the Machine is back on the image it ran). */
  | { kind: 'failed'; target: string; action: UpdateAction; message: string; app?: string };


/** What a wait for a restart keeps: the guard to roll back through, when to give up, the app, the guard watching a rollback and its monitor. */
interface WaitOptions { recovery?: GuardRecovery; deadline?: number; app?: string; watch?: FlyRollbackGuard | null; monitor?: GuardMonitor }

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

/** The update or rollback, its refusals (token, running work, database) and the wait for the instance to report the new version. */
function useUpdateFlow() {
  const [status, setStatus] = useState<ProprUpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress>({ kind: 'idle' });
  const cancelled = useRef(false);

  const reload = useCallback(() => getProprUpdateStatus().then(value => { if (!cancelled.current) setStatus(value); }), []);

  /**
   * Waits for the instance to come up on `target`. A rollback with a guard
   * watching it asks the guard: the image rolled back to may predate the
   * endpoint the version is read from, so only the guard can tell it is up
   * (or that the rollback was refused). The version still counts when read.
   */
  const waitForVersion = useCallback(async (target: string, action: UpdateAction, options: WaitOptions = {}) => {
    const { recovery, deadline = Date.now() + UPDATE_HEALTH_TIMEOUT_MS, app, watch, monitor } = options;
    // This wait polls the guard from now on; how the rollback ended, if the monitor saw it (also after its guard left), counts.
    monitor?.stop();
    setProgress({ kind: 'restarting', target, action, recovery, app });
    while (!cancelled.current) {
      if (!endedFor(monitor, watch)) await new Promise(resolve => setTimeout(resolve, UPDATE_POLL_INTERVAL_MS));
      const watched = endedFor(monitor, watch) ?? (watch ? await readGuardRollback(watch) : null);
      if (watched?.phase === 'failed') {
        setProgress({ kind: 'failed', target, action, message: watched.message, app });
        reload().catch(() => undefined);
        return;
      }
      const version = watched?.phase === 'rolled_back' ? target : await readRunningVersion();
      const finished = version === target ? 'done' : Date.now() >= deadline ? 'timeout' : null;
      if (finished) {
        // Kept past a timeout: the guard still offers the rollback after a reload.
        if (finished === 'done' && action === 'update') forgetWait();
        setProgress({ kind: finished, target, action, recovery, app });
        reload().catch(() => undefined);
        return;
      }
    }
  }, [reload]);

  useEffect(() => {
    cancelled.current = false;
    reload().catch((reason: Error) => { if (!cancelled.current) setError(reason.message); });
    // A reload while an update restarts the instance: keep waiting, with the guard, whether or not the instance answers its status.
    const wait = recallWait();
    if (wait) void waitForVersion(wait.target, 'update', { recovery: wait.recovery, deadline: wait.deadline, app: wait.app });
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

  /** Drops an update or rollback that was prepared and will not be started now, with its guard. */
  const drop = (prepared: { operationId: string } | undefined) => {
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
    const wait: UpdateWait = { target: ready.plan.toVersion, deadline: Date.now() + UPDATE_HEALTH_TIMEOUT_MS, recovery, app: status?.fly.app ?? undefined };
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
    void waitForVersion(wait.target, 'update', { recovery: wait.recovery, deadline: wait.deadline, app: wait.app });
  }, { action: 'update', confirmRunningWork });

  /**
   * Rolls back through the instance. The rollback is prepared first (the
   * guard watching it comes up; nothing restarts) and that guard kept before
   * the switch is asked for: a start with no answer of the instance's own may
   * have switched it, and the image rolled back to may never report its
   * version, so only the guard can tell the rollback ended.
   */
  const rollbackInstance = async (input: { confirmRunningWork: boolean; restoreDatabase?: boolean; prepared?: FlyRollbackPrepared }, expected: string | null) => {
    const ready = input.prepared ?? await prepareFlyRollback(input.restoreDatabase ? { restoreDatabase: true } : {});
    let target = ready.plan.toVersion ?? versionFromImage(ready.plan.toImage) ?? expected ?? '';
    let watch = ready.guard;
    // Watched from before the request: the rollback may end, and its guard leave, before the answer arrives.
    const monitor = ready.guard ? monitorGuard(ready.guard, cancelled, UPDATE_POLL_INTERVAL_MS) : undefined;
    try {
      const accepted = await rollbackFlyUpdate({
        operationId: ready.operationId, confirmRunningWork: input.confirmRunningWork, ...(input.restoreDatabase ? { restoreDatabase: true } : {}),
      });
      target = accepted.update.toVersion ?? versionFromImage(accepted.update.toImage) ?? target;
      watch = accepted.guard ?? watch;
    } catch (reason) {
      if (!noAnswer(reason)) {
        // Not started (the instance said so): nothing to watch; a prompt resumes this prepared rollback, otherwise its guard goes.
        monitor?.stop();
        const pending: PendingAction = { action: 'rollback', confirmRunningWork: input.confirmRunningWork, restoreDatabase: input.restoreDatabase, preparedRollback: ready };
        if (!refuse(reason, pending)) {
          drop(ready);
          setProgress({ kind: 'idle' });
        }
        return;
      }
    }
    void waitForVersion(target, 'rollback', { watch, monitor });
  };

  /**
   * One-click recovery when the new image never came up: the guard Machine
   * rolls back (the instance's own endpoint is down with it). If the instance
   * did come up meanwhile, the guard refuses and its own rollback applies.
   */
  const rollbackUnbooted = (recovery: GuardRecovery, app?: string) => run(async () => {
    // Watched from before the request: its answer may arrive after the rollback ended and the guard left.
    const monitor = monitorGuard(recovery.guard, cancelled, UPDATE_POLL_INTERVAL_MS);
    try {
      const accepted = await rollbackThroughGuard(recovery.guard);
      forgetWait();
      // The guard ran the rollback, and outlives it: it tells when the earlier image is up, whatever that image can report.
      void waitForVersion(accepted.update.toVersion ?? recovery.fromVersion, 'rollback', { app, watch: recovery.guard, monitor });
    } catch (reason) {
      monitor.stop();
      if (reason instanceof ProprUpdateError && reason.code === 'UPDATE_RUNNING') {
        forgetWait();
        await rollbackInstance({ confirmRunningWork: false }, recovery.fromVersion);
        return;
      }
      // The answer was lost, yet the guard reports the rollback it ran (an update's guard has none until it did): wait for it.
      monitor.seen ??= await readGuardRollback(recovery.guard).catch(() => null);
      if (!monitor.seen) throw reason;
      forgetWait();
      void waitForVersion(recovery.fromVersion, 'rollback', { app, watch: recovery.guard, monitor });
    }
  }, { action: 'rollback', confirmRunningWork: false });

  const rollback = (confirmRunningWork = false, restoreDatabase = false, prepared?: FlyRollbackPrepared) => run(
    () => rollbackInstance({ confirmRunningWork, restoreDatabase, prepared }, versionFromImage(status?.fly.rollbackImage)),
    { action: 'rollback', confirmRunningWork, restoreDatabase },
  );

  /** Resumes the operation a prompt interrupted. */
  const resume = (pending: PendingAction) => (pending.action === 'rollback'
    ? rollback(pending.confirmRunningWork, pending.restoreDatabase === true, pending.preparedRollback)
    : update(pending.confirmRunningWork, pending.prepared));

  /** Closes a prompt without going on: a prepared update's or rollback's guard is removed. */
  const dismiss = (pending: PendingAction) => {
    drop(pending.prepared ?? pending.preparedRollback);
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

/** Which actions the Fly panel offers in this state. */
function panelActions(status: ProprUpdateStatus, progress: Progress, canUpdate: boolean) {
  const prompting = progress.kind === 'token' || progress.kind === 'confirm';
  const active = progress.kind === 'restarting' || progress.kind === 'done';
  return {
    offerUpdate: Boolean(status.updateAvailable && status.latest && canUpdate && !prompting && !active),
    offerRollback: Boolean(canUpdate && status.fly.rollbackImage && !prompting && progress.kind !== 'restarting'),
  };
}

/** The update and rollback controls around the progress, from the instance's status. */
function FlyUpdateControls({ flow, status, canUpdate, part }: { flow: ReturnType<typeof useUpdateFlow>; status: ProprUpdateStatus; canUpdate: boolean; part: 'before' | 'after' }) {
  const { busy, progress } = flow;
  const { fly } = status;
  const app = fly.app ?? '<app>';
  const last = fly.lastUpdate;
  const { offerUpdate, offerRollback } = panelActions(status, progress, canUpdate);
  if (part === 'before') {
    return (
      <>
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
      </>
    );
  }
  const refused = fly.rollbackDatabase?.kind === 'unavailable' || fly.rollbackDatabase?.kind === 'unknown';
  return (
    <>
      {last && <LastUpdate record={last} />}
      {offerRollback && fly.rollbackImage && <RollbackDatabaseNote fly={fly} current={status.currentVersion} />}
      {offerRollback && fly.rollbackImage && !refused && (
        <button type="button" className={SECONDARY_BUTTON} disabled={busy} onClick={() => void flow.rollback()}>
          Roll back to {versionFromImage(fly.rollbackImage) ?? fly.rollbackImage}
        </button>
      )}
      <PinNote note={fly.pinNote} />
    </>
  );
}

/** Which progress stays on screen with no status from the instance: an update or rollback it is restarting for. */
function waitingProgress(progress: Progress): progress is Extract<Progress, { kind: 'restarting' | 'done' | 'timeout' | 'failed' }> {
  return progress.kind === 'restarting' || progress.kind === 'done' || progress.kind === 'timeout' || progress.kind === 'failed';
}

/**
 * The Fly panel. The wait for a restart and its guard rollback do not depend
 * on the instance answering its status: it may be down because of the update
 * (a reload then gets none), which is exactly when the rollback is needed.
 */
function FlyUpdatePanel({ flow, canUpdate }: { flow: ReturnType<typeof useUpdateFlow>; canUpdate: boolean }) {
  const { status, busy, progress } = flow;
  const supported = status?.fly.supported ? status : null;
  const waiting = waitingProgress(progress) ? progress : null;
  if (!supported && (!waiting || status)) return null;
  const app = supported?.fly.app ?? waiting?.app ?? '<app>';
  return (
    <div className="max-w-2xl space-y-4 text-[12px] leading-5" data-testid="fly-update">
      <p className="text-sm font-medium text-slate-900">Update on Fly</p>
      {supported && <FlyUpdateControls flow={flow} status={supported} canUpdate={canUpdate} part="before" />}
      <ProgressMessage progress={progress} app={app} busy={busy} onRollbackUnbooted={recovery => void flow.rollbackUnbooted(recovery, app === '<app>' ? undefined : app)} />
      {supported && <FlyUpdateControls flow={flow} status={supported} canUpdate={canUpdate} part="after" />}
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
