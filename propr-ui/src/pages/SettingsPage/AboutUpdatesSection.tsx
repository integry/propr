import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkProprUpdateNow,
  getProprUpdateStatus,
  ProprUpdateError,
  readRunningVersion,
  rollbackFlyUpdate,
  rollbackThroughGuard,
  saveFlyUpdateToken,
  startFlyUpdate,
  type FlyRollbackGuard,
  type FlyUpdateRecord,
  type ProprUpdateStatus,
} from '../../api/proprUpdateApi';
import { SettingsField, SettingsSection, SettingsStatus, type SettingsStatusTone } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';
import SecretInput from './SecretInput';
import { formatDateTime } from '../../utils/dateFormat';

/** How long to wait for the instance to report the new version after Fly restarts the Machine. */
export const UPDATE_HEALTH_TIMEOUT_MS = 5 * 60_000;
const UPDATE_POLL_INTERVAL_MS = 3_000;

const PRIMARY_BUTTON = 'touch-hit rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON = 'touch-hit rounded border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
type UpdateAction = 'update' | 'rollback';
/** The operation a token or running-work prompt resumes, so a rollback never turns into an update. */
interface PendingAction { action: UpdateAction; confirmRunningWork: boolean }
type Progress =
  | { kind: 'idle' }
  | { kind: 'token'; reason: string; pending: PendingAction }
  | { kind: 'confirm'; message: string; blockers: Array<{ signal: string; detail: string }> | null; pending: PendingAction }
  | { kind: 'restarting' | 'done' | 'timeout'; target: string; action: UpdateAction; recovery?: GuardRecovery };

/** How the page rolls back an update whose image never comes up: through the guard Machine, to the version it replaced. */
interface GuardRecovery { guard: FlyRollbackGuard; fromVersion: string }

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

/** The update or rollback, its refusals (token, running work) and the wait for the instance to report the new version. */
function useUpdateFlow() {
  const [status, setStatus] = useState<ProprUpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress>({ kind: 'idle' });
  const cancelled = useRef(false);

  const reload = useCallback(() => getProprUpdateStatus().then(value => { if (!cancelled.current) setStatus(value); }), []);

  useEffect(() => {
    cancelled.current = false;
    reload().catch((reason: Error) => { if (!cancelled.current) setError(reason.message); });
    return () => { cancelled.current = true; };
  }, [reload]);

  const waitForVersion = useCallback(async (target: string, action: UpdateAction, recovery?: GuardRecovery) => {
    setProgress({ kind: 'restarting', target, action, recovery });
    const deadline = Date.now() + UPDATE_HEALTH_TIMEOUT_MS;
    while (!cancelled.current) {
      await new Promise(resolve => setTimeout(resolve, UPDATE_POLL_INTERVAL_MS));
      const version = await readRunningVersion();
      const finished = version === target ? 'done' : Date.now() >= deadline ? 'timeout' : null;
      if (finished) {
        setProgress({ kind: finished, target, action, recovery });
        reload().catch(() => undefined);
        return;
      }
    }
  }, [reload]);

  const refuse = (reason: unknown, pending: PendingAction | null) => {
    if (pending && reason instanceof ProprUpdateError && (reason.code === 'TOKEN_REQUIRED' || reason.code === 'TOKEN_INSUFFICIENT')) {
      setProgress({ kind: 'token', reason: reason.message, pending });
    } else if (pending && reason instanceof ProprUpdateError && reason.code === 'RUNNING_WORK') {
      setProgress({ kind: 'confirm', message: reason.message, blockers: reason.blockers, pending });
    } else {
      setError((reason as Error).message);
    }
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

  const update = (confirmRunningWork = false) => run(async () => {
    const version = status?.latest?.version;
    if (!version) return;
    const accepted = await startFlyUpdate({ version, confirmRunningWork });
    const fromVersion = accepted.update.fromVersion ?? versionFromImage(accepted.update.fromImage);
    const recovery = accepted.guard && fromVersion ? { guard: accepted.guard, fromVersion } : undefined;
    void waitForVersion(accepted.update.toVersion ?? version, 'update', recovery);
  }, { action: 'update', confirmRunningWork });

  /**
   * One-click recovery when the new image never came up: the guard Machine
   * rolls back (the instance's own endpoint is down with it). If the instance
   * did come up meanwhile, the guard refuses and its own rollback applies.
   */
  const rollbackUnbooted = (recovery: GuardRecovery) => run(async () => {
    try {
      const accepted = await rollbackThroughGuard(recovery.guard);
      void waitForVersion(accepted.update.toVersion ?? recovery.fromVersion, 'rollback');
    } catch (reason) {
      if (!(reason instanceof ProprUpdateError) || reason.code !== 'UPDATE_RUNNING') throw reason;
      const accepted = await rollbackFlyUpdate({ confirmRunningWork: false });
      void waitForVersion(accepted.update.toVersion ?? versionFromImage(accepted.update.toImage) ?? recovery.fromVersion, 'rollback');
    }
  }, { action: 'rollback', confirmRunningWork: false });

  const rollback = (confirmRunningWork = false) => run(async () => {
    const accepted = await rollbackFlyUpdate({ confirmRunningWork });
    void waitForVersion(accepted.update.toVersion ?? versionFromImage(accepted.update.toImage) ?? '', 'rollback');
  }, { action: 'rollback', confirmRunningWork });

  /** Resumes the operation a prompt interrupted. */
  const resume = (pending: PendingAction) => (pending.action === 'rollback' ? rollback : update)(pending.confirmRunningWork);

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

  return { status, error, busy, progress, setProgress, update, saveTokenAndContinue, rollback, rollbackUnbooted, resume, checkNow };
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
          {progress.pending.action === 'rollback' ? 'Roll back anyway' : 'Update anyway'}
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
            <p className="mt-1 text-red-700">Works while the instance is down: a temporary Machine on {progress.recovery.fromVersion} switches it back.</p>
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

function FlyUpdatePanel({ flow, canUpdate }: { flow: ReturnType<typeof useUpdateFlow>; canUpdate: boolean }) {
  const { status, busy, progress, setProgress } = flow;
  if (!status?.fly.supported) return null;
  const { fly } = status;
  const app = fly.app ?? '<app>';
  const last = fly.lastUpdate;
  const { offerUpdate, offerRollback } = panelActions(status, progress, canUpdate);
  const idle = () => setProgress({ kind: 'idle' });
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
        <TokenPrompt reason={progress.reason} app={app} action={progress.pending.action} busy={busy} onSave={token => void flow.saveTokenAndContinue(token, progress.pending)} onCancel={idle} />
      )}
      {progress.kind === 'confirm' && (
        <RunningWorkPrompt progress={progress} busy={busy} onConfirm={() => void flow.resume({ ...progress.pending, confirmRunningWork: true })} onCancel={idle} />
      )}
      <ProgressMessage progress={progress} app={app} busy={busy} onRollbackUnbooted={recovery => void flow.rollbackUnbooted(recovery)} />
      {last && <LastUpdate record={last} />}
      {offerRollback && fly.rollbackImage && (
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
