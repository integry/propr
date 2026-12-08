import { FlyUpdateApiError } from '@propr/shared';
import type { RunningWorkCheck } from './restartGate.js';

/** Why a Fly self-update or rollback was refused; the HTTP status and code the routes answer with. */
export type FlyUpdateErrorCode =
  | 'NOT_FLY'
  | 'AIR_GAPPED'
  | 'NO_RELEASE'
  | 'INVALID_TARGET'
  | 'RUNNING_WORK'
  | 'RESTART_IN_PROGRESS'
  | 'TOKEN_REQUIRED'
  | 'TOKEN_INSUFFICIENT'
  | 'NOT_PROPR_IMAGE'
  | 'PREVIOUS_IMAGE_UNPINNED'
  | 'IMAGE_NOT_FOUND'
  | 'REGISTRY_UNAVAILABLE'
  | 'NO_ROLLBACK_IMAGE'
  | 'ROLLBACK_GUARD_FAILED'
  | 'UPDATE_NOT_PREPARED'
  | 'MACHINE_CHANGED'
  | 'DATABASE_RESTORE_REQUIRED'
  | 'DATABASE_INCOMPATIBLE'
  | 'FLY_API_FAILED';

export class FlyUpdateError extends Error {
  constructor(
    readonly code: FlyUpdateErrorCode,
    readonly httpStatus: number,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FlyUpdateError';
  }
}

/**
 * Refuses a restart (update or rollback) while work is running or cannot be
 * read, unless the administrator confirmed it. `action` names what is
 * confirmed, so the prompt and its retry stay on the same operation.
 */
export function requireRunningWorkConfirmed(work: RunningWorkCheck, confirmed: boolean, action: 'update' | 'rollback'): void {
  if (confirmed) return;
  const verb = action === 'rollback' ? 'roll back' : 'update';
  if (work.blockers === null) {
    throw new FlyUpdateError('RUNNING_WORK', 409, `What is running could not be read, so the restart could interrupt work. Confirm to ${verb} anyway.`, { blockers: null, action });
  }
  if (work.blockers.length === 0 && work.unreadable.length === 0) return;
  const parts: string[] = [];
  if (work.blockers.length > 0) parts.push(`the restart would interrupt running work (${work.blockers.map(blocker => blocker.detail).join('; ')})`);
  if (work.unreadable.length > 0) parts.push(`some activity could not be read (${work.unreadable.map(blocker => blocker.detail).join('; ')}), so the restart could interrupt work`);
  const sentence = parts.join(', and ');
  const message = `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}. Wait for it to finish, or confirm to ${verb} anyway.`;
  throw new FlyUpdateError('RUNNING_WORK', 409, message, { blockers: [...work.blockers, ...work.unreadable], action });
}

/** A failed Machines API call as the refusal the routes answer with: a denied token, or Fly's own failure of `action`. */
export function flyApiFailure(error: unknown, action: string): FlyUpdateError {
  if (error instanceof FlyUpdateError) return error;
  if (error instanceof FlyUpdateApiError && (error.status === 401 || error.status === 403)) {
    return new FlyUpdateError('TOKEN_INSUFFICIENT', 403, error.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new FlyUpdateError('FLY_API_FAILED', 502, `${action}: ${message}`);
}
