import type { PlanStartRequest } from '@propr/core';
import type { GitHubUser } from '../authTypes.js';
import { resolveInstanceAuthorization } from '../authorization.js';
import { isDemoMode } from '../demoMode.js';
import { isUserWhitelisted } from '../userWhitelist.js';

/** Membership sources a revocation turns into `implicit`; an `implicit` requester stays `implicit`. */
const DURABLE_MEMBERSHIP = new Set(['local', 'managed', 'connect', 'bootstrap']);

function accessRevoked(message: string): Error {
  return Object.assign(new Error(message), { code: 'ACCESS_REVOKED' });
}

/**
 * The access check of the planner routes (an authenticated, allow-listed user of a non-demo instance), applied
 * again when a stored REST start runs: the requester's instance authorization is resolved as it is now, and a
 * membership revoked since the request refuses the start. Throws with code `ACCESS_REVOKED`.
 */
export async function authorizeStoredRestStart(request: PlanStartRequest): Promise<void> {
  const { userId, login, membershipSource } = request.requestedBy;
  if (isDemoMode()) throw accessRevoked('This instance runs in demo mode, so the stored start cannot run.');
  if (!login || !isUserWhitelisted(login)) throw accessRevoked('The user who requested the start no longer has access to this instance.');
  const authorization = await resolveInstanceAuthorization({ id: userId, login, username: login } as GitHubUser);
  if (authorization.source === 'demo' || (membershipSource && DURABLE_MEMBERSHIP.has(membershipSource) && authorization.source === 'implicit')) {
    throw accessRevoked('The instance membership of the user who requested the start was revoked.');
  }
}
