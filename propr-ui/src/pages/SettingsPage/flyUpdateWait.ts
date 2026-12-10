import { readRunningStatus, type FlyRollbackGuard, type FlyUpdateRecord } from '../../api/proprUpdateApi';

/** How the page rolls back an update whose image never comes up: through the guard Machine, to the version it replaced. */
export interface GuardRecovery { guard: FlyRollbackGuard; fromVersion: string }

/**
 * The update this tab waits for, kept from right before the switch is asked
 * for until the instance reports the new version: the answer to the start may
 * never arrive (Fly stops the instance as it switches), and a reload must not
 * lose the guard, also while the instance is down and cannot say anything
 * about itself. Session storage: this tab only, gone when it closes.
 */
export interface UpdateWait {
  target: string;
  deadline: number;
  recovery?: GuardRecovery;
  /** The Fly app, for what the page shows while the instance cannot answer its status. */
  app?: string;
  /** When the wait was kept (epoch ms, this browser's clock), before the switch was asked for. */
  startedAt?: number;
}
/** Also read by the guard's standalone rollback page (packages/api/services/proprUpdate/rollbackGuardPage.ts): keep the two in step. */
const UPDATE_WAIT_KEY = 'propr.flyUpdate.wait';
/** Dispatched on `window` when this tab's wait is kept or forgotten, for the app-shell recovery banner. */
export const UPDATE_WAIT_EVENT = 'propr:fly-update-wait';
/**
 * How long after the guard's own expiry a wait is kept: a guard whose update
 * switched and is not up yet stays until its automatic rollback could run.
 */
const GUARD_OVERSTAY_MS = 30 * 60_000;

const announce = () => {
  try { window.dispatchEvent(new Event(UPDATE_WAIT_EVENT)); } catch { /* no window */ }
};

export function rememberWait(wait: UpdateWait): void {
  try { window.sessionStorage.setItem(UPDATE_WAIT_KEY, JSON.stringify(wait)); } catch { /* storage unavailable: this page still holds it */ }
  announce();
}

export function forgetWait(): void {
  try { window.sessionStorage.removeItem(UPDATE_WAIT_KEY); } catch { /* nothing kept */ }
  announce();
}

/** The update this tab was waiting for, unless its wait and its guard are both over. */
export function recallWait(): UpdateWait | null {
  try {
    const wait = JSON.parse(window.sessionStorage.getItem(UPDATE_WAIT_KEY) ?? 'null') as UpdateWait | null;
    if (!wait || typeof wait.target !== 'string' || typeof wait.deadline !== 'number') return null;
    const guardUntil = wait.recovery ? Date.parse(wait.recovery.guard.expiresAt) + GUARD_OVERSTAY_MS : Number.NaN;
    if (Date.now() >= wait.deadline && !(guardUntil > Date.now())) {
      try { window.sessionStorage.removeItem(UPDATE_WAIT_KEY); } catch { /* nothing kept */ }
      return null;
    }
    return wait;
  } catch {
    return null;
  }
}

/** The version tag of an image reference (`X.Y.Z`, or `dev-<full sha>` for a development build), or null. */
export function versionFromImage(image: string | null | undefined): string | null {
  return /:(\d+\.\d+\.\d+|dev-[0-9a-f]{40})(?:@|$)/.exec(image ?? '')?.[1] ?? null;
}

/** How long before the wait a record may say it started and still be this update's: the instance's clock may differ from this browser's. */
const RECORD_CLOCK_SKEW_MS = 2 * 60_000;
/** How long a wait lasts when it does not say when it started (one kept before `startedAt` existed). */
const WAIT_LENGTH_MS = 10 * 60_000;
const FINISHED_PHASES = new Set<FlyUpdateRecord['phase']>(['completed', 'failed', 'rolled_back', 'replaced']);

/** How a wait the instance's own record says is over ended (G3): typically the guard rolled the update back by itself. */
export interface EndedWait {
  record: FlyUpdateRecord;
  /** The update was rolled back (automatically or not); the instance runs the version it replaced. */
  rolledBack: boolean;
  message: string;
}

/**
 * Whether the instance's last update record says this wait is over though
 * the instance does not run its target: the update to the target finished
 * (rolled back by the guard, by itself or not, or failed) after the wait
 * began. Null while it may still come up.
 */
export function endedWait(wait: Pick<UpdateWait, 'target' | 'deadline' | 'startedAt'>, running: { currentVersion: string; lastUpdate: FlyUpdateRecord | null }): EndedWait | null {
  const record = running.lastUpdate;
  if (!record || running.currentVersion === wait.target || !FINISHED_PHASES.has(record.phase)) return null;
  const forTarget = record.action === 'rollback' ? record.fromVersion === wait.target : record.toVersion === wait.target;
  if (!forTarget) return null;
  // An earlier update to the same version (and its record) is not this one.
  const began = wait.startedAt ?? wait.deadline - WAIT_LENGTH_MS;
  const recordStarted = Date.parse(record.startedAt);
  if (!Number.isFinite(recordStarted) || recordStarted < began - RECORD_CLOCK_SKEW_MS) return null;
  const rolledBack = Boolean(record.rolledBackAt) || record.action === 'rollback' || record.phase === 'rolled_back';
  const message = record.message
    ?? (rolledBack ? `Rolled back from ${wait.target} to ${running.currentVersion}.` : `The update to ${wait.target} did not finish; the instance runs ${running.currentVersion}.`);
  return { record, rolledBack, message };
}

/**
 * Reads the instance's status when it answers on a version other than the
 * wait's target, and says whether its record ended the wait (G3).
 */
export async function readEndedWait(wait: Pick<UpdateWait, 'target' | 'deadline' | 'startedAt'>): Promise<EndedWait | null> {
  try {
    const running = await readRunningStatus();
    return running ? endedWait(wait, running) : null;
  } catch {
    return null;
  }
}

/** The record's state as shown: an update a rollback undid settles as `failed` with `rolledBackAt`, which reads as rolled back. */
export function lastUpdateLabel(record: FlyUpdateRecord): string {
  if ((record.action ?? 'update') === 'update' && record.rolledBackAt) return record.automaticRollback ? 'rolled back automatically' : 'rolled back';
  return record.phase.replace('_', ' ');
}
