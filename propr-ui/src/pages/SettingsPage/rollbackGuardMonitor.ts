import { readGuardRollback, type FlyRollbackGuard, type GuardRollbackStatus } from '../../api/proprUpdateApi';

/**
 * A guard polled from before a rollback's restart request is sent, keeping
 * what it reported: the answer to that request may take minutes (or never
 * come), while a guard leaves a minute after the rollback ended, and the
 * image rolled back to may have no endpoint that says it is up.
 */
export interface GuardMonitor {
  guard: FlyRollbackGuard;
  /** The latest status read; once the rollback ended (rolled back or failed), kept as it is. */
  seen: GuardRollbackStatus | null;
  stop(): void;
}

export function monitorGuard(guard: FlyRollbackGuard, cancelled: { readonly current: boolean }, intervalMs: number): GuardMonitor {
  let stopped = false;
  const monitor: GuardMonitor = { guard, seen: null, stop: () => { stopped = true; } };
  const ended = () => monitor.seen !== null && monitor.seen.phase !== 'rolling_back';
  void (async () => {
    while (!stopped && !cancelled.current && !ended()) {
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      if (stopped || cancelled.current) return;
      const status = await readGuardRollback(guard).catch(() => null);
      // Kept also when stopped meanwhile: the wait that took over reads it.
      if (status && !ended()) monitor.seen = status;
    }
  })();
  return monitor;
}

/** How the rollback ended, as its monitor saw it; only for a wait on the same guard (the instance's answer may name another). */
export const endedFor = (monitor: GuardMonitor | undefined, watch: FlyRollbackGuard | null | undefined): GuardRollbackStatus | null =>
  (monitor?.seen && monitor.seen.phase !== 'rolling_back' && monitor.guard.machineId === watch?.machineId ? monitor.seen : null);
