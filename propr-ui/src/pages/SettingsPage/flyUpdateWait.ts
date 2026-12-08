import type { FlyRollbackGuard } from '../../api/proprUpdateApi';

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
}
const UPDATE_WAIT_KEY = 'propr.flyUpdate.wait';

export function rememberWait(wait: UpdateWait): void {
  try { window.sessionStorage.setItem(UPDATE_WAIT_KEY, JSON.stringify(wait)); } catch { /* storage unavailable: this page still holds it */ }
}

export function forgetWait(): void {
  try { window.sessionStorage.removeItem(UPDATE_WAIT_KEY); } catch { /* nothing kept */ }
}

/** The update this tab was waiting for, unless its wait and its guard are both over. */
export function recallWait(): UpdateWait | null {
  try {
    const wait = JSON.parse(window.sessionStorage.getItem(UPDATE_WAIT_KEY) ?? 'null') as UpdateWait | null;
    if (!wait || typeof wait.target !== 'string' || typeof wait.deadline !== 'number') return null;
    const guardUntil = wait.recovery ? Date.parse(wait.recovery.guard.expiresAt) : Number.NaN;
    if (Date.now() >= wait.deadline && !(guardUntil > Date.now())) {
      forgetWait();
      return null;
    }
    return wait;
  } catch {
    return null;
  }
}

/** The X.Y.Z tag of an image reference, or null. */
export function versionFromImage(image: string | null | undefined): string | null {
  return /:(\d+\.\d+\.\d+)(?:@|$)/.exec(image ?? '')?.[1] ?? null;
}
