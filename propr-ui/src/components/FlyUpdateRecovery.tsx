import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  keepWaitingThroughGuard,
  ProprUpdateError,
  readGuardStatus,
  readRunningVersion,
  rollbackThroughGuard,
  type FlyRollbackGuard,
  type GuardRollbackStatus,
  type GuardStatus,
  type GuardUpdateStatus,
} from '../api/proprUpdateApi';
import { forgetWait, readEndedWait, recallWait, UPDATE_WAIT_EVENT, type EndedWait, type UpdateWait } from '../pages/SettingsPage/flyUpdateWait';

/**
 * The update this tab started, and its rollback, at the app-shell level
 * (#4118, F4): rendered whenever the tab keeps an update wait with its
 * guard, before and independent of the user, the session or Settings
 * loading, all of which need the instance, which is exactly what may be down.
 * It talks to the guard Machine only (and reads the version when the guard is
 * gone): the countdown of the guard's automatic rollback, [Roll back now],
 * [Keep waiting], how the rollback ended, and the CLI fallback, always.
 */

const POLL_MS = 3_000;
const BUTTON = 'touch-hit rounded px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY = `${BUTTON} bg-primary-600 text-white hover:bg-primary-700`;
const SECONDARY = `${BUTTON} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`;

function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The wait this tab keeps, followed as the Settings page keeps or forgets it. */
function useUpdateWait(): UpdateWait | null {
  const [wait, setWait] = useState<UpdateWait | null>(() => recallWait());
  const refresh = useCallback(() => setWait(recallWait()), []);
  useEffect(() => {
    window.addEventListener(UPDATE_WAIT_EVENT, refresh);
    const timer = window.setInterval(refresh, 10_000);
    return () => {
      window.removeEventListener(UPDATE_WAIT_EVENT, refresh);
      window.clearInterval(timer);
    };
  }, [refresh]);
  return wait;
}

/**
 * Which operation a wait is about: a new update gets a new guard (and a new
 * start), and a refresh of the same wait keeps it. Null without a wait.
 */
function waitIdentity(wait: UpdateWait | null): string | null {
  if (!wait) return null;
  const guard = wait.recovery?.guard;
  return JSON.stringify([wait.target, wait.startedAt ?? wait.deadline, guard?.machineId ?? null, guard?.key ?? null]);
}

/**
 * The operation the banner's state belongs to: it changes when another wait
 * is kept (another update started from Settings without reloading), and stays
 * when the wait is forgotten, so how the last one ended is still shown.
 */
function useOperationScope(wait: UpdateWait | null, reset: () => void): string | null {
  const identity = waitIdentity(wait);
  const [scope, setScope] = useState<string | null>(identity);
  if (identity !== null && identity !== scope) {
    // Adjusted during render (React's derived-state reset): the previous operation's state never shows for the new one.
    setScope(identity);
    reset();
  }
  return identity ?? scope;
}

/** What the guard last said (and when it was read), and whether the new version came up. */
function useGuardStatus(wait: UpdateWait | null, guard: FlyRollbackGuard | null) {
  const [status, setStatus] = useState<GuardStatus | null>(null);
  const [receivedAt, setReceivedAt] = useState(0);
  const [updated, setUpdated] = useState<string | null>(null);
  /** The instance answers on another version and its record says the update ended (G3): the wait is dropped. */
  const [ended, setEnded] = useState<EndedWait | null>(null);
  const scope = useOperationScope(wait, () => {
    setStatus(null);
    setReceivedAt(0);
    setUpdated(null);
    setEnded(null);
  });
  const accept = useCallback((read: GuardStatus) => {
    setStatus(read);
    setReceivedAt(Date.now());
  }, []);

  useEffect(() => {
    if (!guard || !wait) return undefined;
    // Per run: a poll still awaiting when the wait changes (or the banner unmounts) never updates the next one.
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      const read = await readGuardStatus(guard);
      if (cancelled) return;
      if (read) accept(read);
      // The guard leaves once the new version is up, and a minute after a rollback ended.
      const version = read ? null : await readRunningVersion();
      const isUp = read ? read.update?.instanceUp === true : version === wait.target;
      if (cancelled) return;
      if (isUp) {
        setUpdated(wait.target);
        forgetWait();
        return;
      }
      // Gone, and the instance answers on another version: its record says whether the update ended (rolled back).
      const over = !read && version !== null ? await readEndedWait(wait) : null;
      if (cancelled) return;
      if (over) {
        setEnded(over);
        forgetWait();
        return;
      }
      timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [guard, wait, accept]);

  return { scope, status, receivedAt, accept, updated, dismissUpdated: () => setUpdated(null), ended, dismissEnded: () => setEnded(null) };
}

/** A clock that ticks every second while `running`. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

/** [Roll back now] and [Keep waiting], through the guard; what they answered is read back from it. */
function useGuardActions(guard: FlyRollbackGuard | null, scope: string | null, accept: (read: GuardStatus) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionScope, setActionScope] = useState(scope);
  if (scope !== actionScope) {
    // Another operation: the previous one's pending action and error are not this one's.
    setActionScope(scope);
    setBusy(false);
    setError(null);
  }
  const current = useRef(scope);
  current.current = scope;
  const act = (action: (target: FlyRollbackGuard) => Promise<unknown>) => void (async () => {
    if (!guard) return;
    const started = scope;
    const ours = () => current.current === started;
    setBusy(true);
    setError(null);
    try {
      await action(guard);
      const read = await readGuardStatus(guard);
      if (read && ours()) accept(read);
    } catch (reason) {
      if (!ours()) return;
      const running = reason instanceof ProprUpdateError && reason.code === 'UPDATE_RUNNING';
      setError(running ? `${(reason as Error).message} (Settings → About & updates).` : (reason as Error).message);
    } finally {
      if (ours()) setBusy(false);
    }
  })();
  return { busy, error, rollBack: () => act(rollbackThroughGuard), keepWaiting: () => act(keepWaitingThroughGuard) };
}

function UpdatedView({ version, onDismiss }: { version: string; onDismiss(): void }) {
  return (
    <Shell tone="ok">
      <p>Updated to {version}. Reload the page to load the new dashboard.</p>
      <div className="mt-2 flex gap-2">
        <button type="button" className={PRIMARY} onClick={() => window.location.reload()}>Reload</button>
        <button type="button" className={SECONDARY} onClick={onDismiss}>Dismiss</button>
      </div>
    </Shell>
  );
}

function EndedView({ ended, onDismiss }: { ended: EndedWait; onDismiss(): void }) {
  return (
    <Shell tone={ended.rolledBack ? 'warn' : 'error'}>
      <p>{ended.message}</p>
      <div className="mt-2 flex gap-2">
        {ended.rolledBack && <button type="button" className={PRIMARY} onClick={() => window.location.reload()}>Reload</button>}
        <button type="button" className={SECONDARY} onClick={onDismiss}>Dismiss</button>
      </div>
    </Shell>
  );
}

function Footer({ error, cli }: { error: string | null; cli: string }) {
  return (
    <>
      {error && <p className="mt-2 text-red-700" role="alert">{error}</p>}
      <p className="mt-2 text-xs text-slate-600">If this page cannot reach the instance, roll back from a terminal with <code className="break-all">{cli}</code>.</p>
    </>
  );
}

export default function FlyUpdateRecovery() {
  const wait = useUpdateWait();
  const guard = wait?.recovery?.guard ?? null;
  const { scope, status, receivedAt, accept, updated, dismissUpdated, ended, dismissEnded } = useGuardStatus(wait, guard);
  const actions = useGuardActions(guard, scope, accept);
  if (updated) return <UpdatedView version={updated} onDismiss={dismissUpdated} />;
  if (ended) return <EndedView ended={ended} onDismiss={dismissEnded} />;
  if (!wait || !guard) return null;
  return <RecoveryBody wait={wait} status={status} receivedAt={receivedAt} actions={actions} />;
}

/** What the guard says, as the banner shows it: the rollback, the countdown, or the wait. */
function RecoveryBody({ wait, status, receivedAt, actions }: {
  wait: UpdateWait; status: GuardStatus | null; receivedAt: number; actions: ReturnType<typeof useGuardActions>;
}) {
  const update = status?.update ?? null;
  const auto = status?.rollback ? null : update?.autoRollback ?? null;
  const now = useNow(auto?.close === true);
  const from = wait.recovery?.fromVersion ?? 'the previous version';
  const cli = update?.cli ?? `propr deploy fly --update --rollback${wait.app ? ` --app ${wait.app}` : ''}`;
  const footer = <Footer error={actions.error} cli={cli} />;
  if (status?.rollback) return <RollbackView rollback={status.rollback} from={from} footer={footer} />;
  if (auto?.close) {
    return (
      <CountdownView
        left={auto.dueInMs - Math.max(0, now - receivedAt)} reason={auto.reason} busy={actions.busy}
        canKeepWaiting={update?.canKeepWaiting === true} footer={footer} onRollBack={actions.rollBack} onKeepWaiting={actions.keepWaiting}
      />
    );
  }
  return <WaitingView update={update} target={wait.target} from={from} busy={actions.busy} footer={footer} onRollBack={actions.rollBack} />;
}

function RollbackView({ rollback, from, footer }: { rollback: GuardRollbackStatus; from: string; footer: ReactNode }) {
  const because = rollback.automatic ? ` automatically, because ${rollback.automatic}` : '';
  if (rollback.phase === 'rolled_back') {
    return (
      <Shell tone="ok">
        <p>Rolled back to {from}{because}. Reload the page to load the dashboard of {from}; Settings → About &amp; updates says where the new version&apos;s database was kept.</p>
        <div className="mt-2 flex gap-2">
          <button type="button" className={PRIMARY} onClick={() => { forgetWait(); window.location.reload(); }}>Reload</button>
          <button type="button" className={SECONDARY} onClick={() => forgetWait()}>Dismiss</button>
        </div>
      </Shell>
    );
  }
  if (rollback.phase === 'failed') {
    return (
      <Shell tone="error">
        <p>{rollback.message}</p>
        {footer}
        <button type="button" className={`${SECONDARY} mt-2`} onClick={() => forgetWait()}>Dismiss</button>
      </Shell>
    );
  }
  return (
    <Shell tone="info">
      <p>Rolling back to {from}{because}: the Machine restores the database if the new version migrated it, then switches back. This takes a minute or two.</p>
      {footer}
    </Shell>
  );
}

function CountdownView({ left, reason, busy, canKeepWaiting, footer, onRollBack, onKeepWaiting }: {
  left: number; reason: string; busy: boolean; canKeepWaiting: boolean; footer: ReactNode; onRollBack(): void; onKeepWaiting(): void;
}) {
  return (
    <Shell tone="warn">
      <p className="font-medium">The new version isn&apos;t starting. Rolling back automatically in <span data-testid="fly-update-countdown">{formatCountdown(left)}</span></p>
      <p className="mt-1 text-xs">{reason.replace(/^./, first => first.toUpperCase())}.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={PRIMARY} disabled={busy} onClick={onRollBack}>{busy ? 'Working…' : 'Roll back now'}</button>
        {canKeepWaiting && <button type="button" className={SECONDARY} disabled={busy} onClick={onKeepWaiting}>Keep waiting</button>}
      </div>
      {footer}
    </Shell>
  );
}

function WaitingView({ update, target, from, busy, footer, onRollBack }: {
  update: GuardUpdateStatus | null; target: string; from: string; busy: boolean; footer: ReactNode; onRollBack(): void;
}) {
  const exits = update?.exits ? ` It exited ${update.exits} time${update.exits === 1 ? '' : 's'} so far.` : '';
  return (
    <Shell tone="info">
      <p>
        Updating to {target}: {update?.switched ? `waiting for it to report healthy.${exits}` : 'Fly is switching the Machine.'}
        {' '}The rollback guard rolls back to {from} by itself if it does not come up.
      </p>
      <div className="mt-2 flex gap-2">
        <button type="button" className={SECONDARY} disabled={busy} onClick={onRollBack}>{busy ? 'Working…' : `Roll back to ${from}`}</button>
      </div>
      {footer}
    </Shell>
  );
}

const TONES = {
  info: 'border-slate-200 bg-white text-slate-800',
  warn: 'border-amber-300 bg-amber-50 text-amber-900',
  error: 'border-red-200 bg-red-50 text-red-800',
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-900',
} as const;

function Shell({ tone, children }: { tone: keyof typeof TONES; children: ReactNode }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[1000] flex justify-center px-4">
      <section
        aria-label="ProPR update"
        data-testid="fly-update-recovery"
        role={tone === 'warn' || tone === 'error' ? 'alert' : 'status'}
        className={`pointer-events-auto w-full max-w-xl rounded-lg border p-4 text-sm leading-5 shadow-lg ${TONES[tone]}`}
      >
        {children}
      </section>
    </div>
  );
}
