import { canonicalProprHttpUrlOrigin, normalizeProprApiOrigin } from '@propr/shared';

/** Privileged browser approvals trust the configured UI, not arbitrary credentialed preview/loopback origins. */
export function isTrustedApprovalOrigin(origin: string | undefined, frontendUrl: string | undefined): boolean {
  if (!origin || !frontendUrl) return false;
  const expected = canonicalProprHttpUrlOrigin(frontendUrl);
  return expected !== null && normalizeProprApiOrigin(origin) === expected;
}
