import { useCallback, useEffect, useRef, useState } from 'react';
import { describeProprVersion, describeUpdateRunningWork, FLY_TOKEN_SCOPE_WARNING, PROPR_DEV_BUILD_WARNING } from '@propr/shared';
import {
  cancelFlyUpdate,
  checkProprUpdateNow,
  getProprUpdateStatus,
  NO_ANSWER,
  prepareFlyRollback,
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
  type UpdateChannel,
} from '../../api/proprUpdateApi';
import { SettingsField, SettingsSection, SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';
import SecretInput from './SecretInput';
import { forgetWait, readEndedWait, recallWait, rememberWait, versionFromImage, type GuardRecovery, type UpdateWait } from './flyUpdateWait';
import { endedFor, monitorGuard, type GuardMonitor } from './rollbackGuardMonitor';
import { LastUpdate, MachineSummary, PinNote, RollbackDatabaseNote, VersionSummary } from './AboutUpdatesNotes';
import {
  PRIMARY_BUTTON, ProgressMessage, SECONDARY_BUTTON, UPDATE_HEALTH_TIMEOUT_MS, type PendingAction, type Progress, type UpdateAction, type UpdateTarget,
} from './AboutUpdatesProgress';
import { ChannelSection } from './AboutUpdatesChannel';
import { initialUpdateChannel, prepareGoal, rememberUpdateChannel, updateGoal } from './updateChannel';

export { UPDATE_HEALTH_TIMEOUT_MS } from './AboutUpdatesProgress';
const UPDATE_POLL_INTERVAL_MS = 3_000;

/** What a wait for a restart keeps: the guard to roll back through, when to give up, the app, the guard watching a rollback and its monitor. */
interface WaitOptions { recovery?: GuardRecovery; deadline?: number; startedAt?: number; app?: string; watch?: FlyRollbackGuard | null; monitor?: GuardMonitor }

/** Up on another version: an update may have ended without coming up (the guard rolled it back), which the instance's record says (G3). */
function endedUpdate(action: UpdateAction, version: string | null, wait: Pick<UpdateWait, 'target' | 'deadline' | 'startedAt'>) {
  return action === 'update' && version !== null && version !== wait.target ? readEndedWait(wait) : Promise.resolve(null);
}

/**
 * The warning shown before a restart, from the idle detector's current status
 * (#4118): what the restart interrupts. A warning only: nothing waits for the
 * work or holds it back. Null when the detector saw nothing running.
 */
function runningWorkWarning(work: ProprUpdateStatus['runningWork']): { message: string; blockers: Array<{ signal: string; detail: string }> | null } | null {
  if (!work) return { message: 'What is running could not be read: anything running will be interrupted by the restart.', blockers: null };
  const unread = work.unreadable.length > 0 ? ` Some activity could not be read (${work.unreadable.map(blocker => blocker.detail).join('; ')}).` : '';
  if (work.running.length === 0) return unread ? { message: `Nothing running was seen, but the restart interrupts anything that is.${unread}`, blockers: null } : null;
  return { message: `${describeUpdateRunningWork(work.running)} by the restart.${unread}`, blockers: work.running };
}

/** A request whose answer the restart cut off: it may have been applied. */
const noAnswer = (reason: unknown) => reason instanceof ProprUpdateError && reason.code === NO_ANSWER;

function headerState(status: ProprUpdateStatus | null, error: string | null): { tone: SettingsStatusTone; label: string } {
  if (error && !status) return { tone: 'error', label: 'Unavailable' };
  if (!status) return { tone: 'pending', label: 'Loading…' };
  if (!status.enabled) return { tone: 'pending', label: 'Update check off' };
  if (status.updateAvailable && status.latest) return { tone: 'warn', label: `Update available · ${status.latest.version}` };
  if (status.build?.channel === 'dev') return { tone: 'pending', label: 'Development build' };
  if (!status.latest) return { tone: 'pending', label: status.error ? 'Check failed' : 'Checking…' };
  return { tone: 'ok', label: 'Up to date' };
}

/** The update or rollback, its warning about running work, its refusals (token, database) and the wait for the instance to report the new version. */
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
    const { recovery, deadline = Date.now() + UPDATE_HEALTH_TIMEOUT_MS, startedAt, app, watch, monitor } = options;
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
      const ended = await endedUpdate(action, version, { target, deadline, startedAt });
      if (ended && !cancelled.current) {
        forgetWait();
        setProgress({ kind: 'ended', target, action, message: ended.message, rolledBack: ended.rolledBack, app });
        reload().catch(() => undefined);
        return;
      }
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
    if (wait) void waitForVersion(wait.target, 'update', { recovery: wait.recovery, deadline: wait.deadline, startedAt: wait.startedAt, app: wait.app });
    return () => { cancelled.current = true; };
  }, [reload, waitForVersion]);

  /** Turns a refusal into the prompt that resumes `pending`; false when it is only an error to show. */
  const refuse = (reason: unknown, pending: PendingAction | null): boolean => {
    if (pending && reason instanceof ProprUpdateError && (reason.code === 'TOKEN_REQUIRED' || reason.code === 'TOKEN_INSUFFICIENT')) {
      setProgress({ kind: 'token', reason: reason.message, pending });
      return true;
    }
    if (pending?.action === 'update' && pending.target && reason instanceof ProprUpdateError && reason.code === 'DEVELOPMENT_CONFIRMATION_REQUIRED') {
      setProgress({ kind: 'confirm', confirms: 'development', message: reason.message, blockers: null, pending: { ...pending, prepared: undefined } });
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

  /**
   * Before a restart the administrator has not confirmed yet: reads what runs
   * now from the idle detector, and asks to confirm when the restart would
   * interrupt something (or what runs is unknown). True when it asked.
   */
  const warnFirst = async (pending: PendingAction): Promise<boolean> => {
    if (pending.confirmRunningWork) return false;
    const fresh = await getProprUpdateStatus().catch(() => null);
    if (fresh && !cancelled.current) setStatus(fresh);
    const warning = runningWorkWarning(fresh?.runningWork ?? null);
    if (!warning) return false;
    setProgress({ kind: 'confirm', confirms: 'running_work', message: warning.message, blockers: warning.blockers, pending });
    return true;
  };

  /** An unreleased build is installed only once an administrator confirmed it: asks first. True when it asked. */
  const confirmDevelopmentFirst = (goal: UpdateTarget | undefined, confirmRunningWork: boolean): boolean => {
    if (goal?.channel !== 'dev' || goal.confirmDevelopment) return false;
    setProgress({ kind: 'confirm', confirms: 'development', message: status?.dev?.warning ?? PROPR_DEV_BUILD_WARNING, blockers: null, pending: { action: 'update', confirmRunningWork, target: goal } });
    return true;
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
  const update = (confirmRunningWork = false, prepared?: FlyUpdatePrepared, target?: UpdateTarget) => run(async () => {
    // A new update replaces whatever an earlier one left on screen (its stale error and rollback button included).
    if (!prepared) setProgress({ kind: 'idle' });
    // The latest stable release, unless a development build (#4119) was chosen.
    const goal = updateGoal(status, target);
    if (!prepared && confirmDevelopmentFirst(goal, confirmRunningWork)) return;
    if (await warnFirst({ action: 'update', confirmRunningWork, prepared, target: goal })) return;
    const ready = prepared ?? (goal ? await prepareGoal(goal) : undefined);
    if (!ready) return;
    const fromVersion = ready.plan.fromVersion ?? versionFromImage(ready.plan.fromImage);
    const recovery = ready.guard && fromVersion ? { guard: ready.guard, fromVersion } : undefined;
    const wait: UpdateWait = { target: ready.plan.toVersion, deadline: Date.now() + UPDATE_HEALTH_TIMEOUT_MS, startedAt: Date.now(), recovery, app: status?.fly.app ?? undefined };
    rememberWait(wait);
    try {
      await startFlyUpdate({ operationId: ready.operationId });
    } catch (reason) {
      if (!noAnswer(reason)) {
        forgetWait();
        // Not started: a prompt resumes this prepared update; otherwise its guard goes.
        if (!refuse(reason, { action: 'update', confirmRunningWork, prepared: ready, target: goal })) {
          drop(ready);
          setProgress({ kind: 'idle' });
        }
        return;
      }
    }
    void waitForVersion(wait.target, 'update', { recovery: wait.recovery, deadline: wait.deadline, startedAt: wait.startedAt, app: wait.app });
  }, { action: 'update', confirmRunningWork, target });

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
      const accepted = await rollbackFlyUpdate({ operationId: ready.operationId, ...(input.restoreDatabase ? { restoreDatabase: true } : {}) });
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

  const rollback = (confirmRunningWork = false, restoreDatabase = false, prepared?: FlyRollbackPrepared) => run(async () => {
    if (await warnFirst({ action: 'rollback', confirmRunningWork, restoreDatabase, preparedRollback: prepared })) return;
    // Confirmed from here on: a database prompt that resumes this rollback does not warn again.
    await rollbackInstance({ confirmRunningWork: true, restoreDatabase, prepared }, versionFromImage(status?.fly.rollbackImage));
  }, { action: 'rollback', confirmRunningWork: true, restoreDatabase });

  /** Resumes the operation a prompt interrupted. */
  const resume = (pending: PendingAction) => (pending.action === 'rollback'
    ? rollback(pending.confirmRunningWork, pending.restoreDatabase === true, pending.preparedRollback)
    : update(pending.confirmRunningWork, pending.prepared, pending.target));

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
        helperText={`Create one scoped to this app: run fly tokens create deploy -a ${app}. It is checked against this Machine, then stored encrypted on the volume.`}
      >
        <SecretInput id="fly-update-token" label="Fly deploy token" value={token} onChange={setToken} className={SETTINGS_CONTROL} placeholder="FlyV1 …" />
      </SettingsField>
      <p className="mb-2 rounded border border-amber-200 bg-amber-50 p-2 text-amber-900" role="note" data-testid="fly-token-scope-warning">{FLY_TOKEN_SCOPE_WARNING}</p>
      <div className="flex gap-2">
        <button type="button" className={PRIMARY_BUTTON} disabled={busy || !token.trim()} onClick={() => onSave(token)}>
          {busy ? 'Checking…' : action === 'rollback' ? 'Save token and roll back' : 'Save token and update'}
        </button>
        <button type="button" className={SECONDARY_BUTTON} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

const DEV_CONFIRM_LINE = 'Install this unreleased development build? It has not had release testing.';

function RunningWorkPrompt({ progress, busy, onConfirm, onCancel }: { progress: Extract<Progress, { kind: 'confirm' }>; busy: boolean; onConfirm(): void; onCancel(): void }) {
  return (
    <div className="rounded border border-amber-200 bg-amber-50 p-3" role="alert">
      {/* The development warning is already shown in full just above, on the Development channel: one short line here. */}
      <p className="mb-2 text-amber-900">{progress.confirms === 'development' ? DEV_CONFIRM_LINE : progress.message}</p>
      {progress.blockers && progress.blockers.length > 0 && (
        <ul className="mb-2 list-disc pl-5 text-amber-900">{progress.blockers.map(blocker => <li key={blocker.detail}>{blocker.detail}</li>)}</ul>
      )}
      <div className="flex gap-2">
        <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={onConfirm}>
          {progress.confirms === 'database' ? 'Roll back and restore the database'
            : progress.confirms === 'development' ? `I understand: update to ${describeProprVersion(progress.pending.target?.version)}`
              : progress.pending.action === 'rollback' ? 'Roll back anyway' : 'Update anyway'}
        </button>
        <button type="button" className={SECONDARY_BUTTON} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Which actions the Fly panel offers in this state. */
function panelActions(status: ProprUpdateStatus, progress: Progress, canUpdate: boolean, channel: UpdateChannel = 'stable') {
  const prompting = progress.kind === 'token' || progress.kind === 'confirm';
  const active = progress.kind === 'restarting' || progress.kind === 'done';
  return {
    busyElsewhere: prompting || active,
    offerUpdate: Boolean(channel === 'stable' && status.updateAvailable && status.latest && canUpdate && !prompting && !active),
    offerRollback: Boolean(canUpdate && status.fly.rollbackImage && !prompting && progress.kind !== 'restarting'),
  };
}

/** The update and rollback controls around the progress, from the instance's status. */
function FlyUpdateControls({ flow, status, canUpdate, part, channel, onChannel }: {
  flow: ReturnType<typeof useUpdateFlow>; status: ProprUpdateStatus; canUpdate: boolean; part: 'before' | 'after'; channel: UpdateChannel; onChannel(channel: UpdateChannel): void;
}) {
  const { busy, progress } = flow;
  const { fly } = status;
  const app = fly.app ?? '<app>';
  const last = fly.lastUpdate;
  const { offerUpdate, offerRollback, busyElsewhere } = panelActions(status, progress, canUpdate, channel);
  if (part === 'before') {
    return (
      <>
        <MachineSummary fly={fly} />
        <ChannelSection
          status={status} canUpdate={canUpdate} channel={channel} onChannel={onChannel} active={busyElsewhere} busy={busy} restarting={progress.kind === 'restarting'}
          onUpdateDev={version => void flow.update(false, undefined, { version, channel: 'dev' })}
        />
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
            onConfirm={() => void flow.resume(progress.confirms === 'database' ? { ...progress.pending, restoreDatabase: true }
              : progress.confirms === 'development' && progress.pending.target ? { ...progress.pending, target: { ...progress.pending.target, confirmDevelopment: true } }
                : { ...progress.pending, confirmRunningWork: true })}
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
          Roll back to {describeProprVersion(versionFromImage(fly.rollbackImage) ?? fly.rollbackImage)}
        </button>
      )}
      <PinNote note={fly.pinNote} />
    </>
  );
}

/** Which progress stays on screen with no status from the instance: an update or rollback it is restarting for. */
function waitingProgress(progress: Progress): progress is Extract<Progress, { kind: 'restarting' | 'done' | 'timeout' | 'failed' | 'ended' }> {
  return progress.kind === 'restarting' || progress.kind === 'done' || progress.kind === 'timeout' || progress.kind === 'failed' || progress.kind === 'ended';
}

/**
 * The Fly panel. The wait for a restart and its guard rollback do not depend
 * on the instance answering its status: it may be down because of the update
 * (a reload then gets none), which is exactly when the rollback is needed.
 */
function FlyUpdatePanel({ flow, canUpdate, channel, onChannel }: { flow: ReturnType<typeof useUpdateFlow>; canUpdate: boolean; channel: UpdateChannel; onChannel(channel: UpdateChannel): void }) {
  const { status, busy, progress } = flow;
  const supported = status?.fly.supported ? status : null;
  const waiting = waitingProgress(progress) ? progress : null;
  if (!supported && (!waiting || status)) return null;
  const app = supported?.fly.app ?? waiting?.app ?? '<app>';
  return (
    <div className="max-w-2xl space-y-4 text-[12px] leading-5" data-testid="fly-update">
      <p className="text-sm font-medium text-slate-900">Update on Fly</p>
      {supported && <FlyUpdateControls flow={flow} status={supported} canUpdate={canUpdate} part="before" channel={channel} onChannel={onChannel} />}
      <ProgressMessage progress={progress} app={app} busy={busy} onRollbackUnbooted={recovery => void flow.rollbackUnbooted(recovery, app === '<app>' ? undefined : app)} />
      {supported && <FlyUpdateControls flow={flow} status={supported} canUpdate={canUpdate} part="after" channel={channel} onChannel={onChannel} />}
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
  // Stable by default; Development (#4119) once chosen here, or when the instance already runs a development build.
  const [chosen, setChosen] = useState<UpdateChannel | null>(null);
  const channel = chosen ?? initialUpdateChannel(status?.build?.channel);
  const chooseChannel = (next: UpdateChannel) => {
    rememberUpdateChannel(next);
    setChosen(next);
  };
  return (
    <SettingsSection
      title="About & updates"
      description="The ProPR version this instance runs, the latest stable release and, on Fly, the latest development build."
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
      <FlyUpdatePanel flow={flow} canUpdate={canUpdate} channel={channel} onChannel={chooseChannel} />
      {error && <p className="mt-4 max-w-2xl text-[12px] text-red-600" role="alert">{error}</p>}
    </SettingsSection>
  );
}
