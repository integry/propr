import { flyApiErrorStatus, isFlyTokenDenied } from '@propr/shared';
import { flyTokenDeniedMessage } from './flyMachines.js';

/** Why a Fly self-update or rollback was refused; the HTTP status and code the routes answer with. */
export type FlyUpdateErrorCode =
  | 'NOT_FLY'
  | 'AIR_GAPPED'
  | 'NO_RELEASE'
  | 'INVALID_TARGET'
  | 'ANCESTRY_UNAVAILABLE'
  | 'DEVELOPMENT_CONFIRMATION_REQUIRED'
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

/** A failed Machines API call for `app` as the refusal the routes answer with: a denied token, or Fly's own failure of `action`. */
export function flyApiFailure(error: unknown, action: string, app: string): FlyUpdateError {
  if (error instanceof FlyUpdateError) return error;
  if (isFlyTokenDenied(error)) {
    return new FlyUpdateError('TOKEN_INSUFFICIENT', 403, flyTokenDeniedMessage(app, flyApiErrorStatus(error) ?? 403));
  }
  const message = error instanceof Error ? error.message : String(error);
  return new FlyUpdateError('FLY_API_FAILED', 502, `${action}: ${message}`);
}
