/** Only this allowlist crosses the probe boundary. Never store or echo provider output. */
export type UsageFailureKind = 'rate_limit' | 'auth' | 'timeout' | 'identity_unverified';
export interface UsageFailure {
  failure: UsageFailureKind;
  retryAfterMs?: number;
}

export function classifyUsageFailure(error: string): UsageFailure | undefined {
  if (/\b429\b|rate.?limit/i.test(error)) {
    const retry = error.match(/retry([ -]after|ing in)\s*:?\s*(\d+)\s*s\b/i);
    if (!retry) return { failure: 'rate_limit' };
    // A local cooldown reports the remaining time, not a new Retry-After.
    const minimum = retry[1].toLowerCase() === 'ing in' ? 1 : 60;
    const seconds = Number(retry[2]);
    const bounded = Number.isFinite(seconds) ? Math.min(3600, Math.max(minimum, seconds)) : 900;
    return { failure: 'rate_limit', retryAfterMs: bounded * 1000 };
  }
  if (/\b(?:401|403)\b|auth|credential|login|sign.?in|token/i.test(error)) return { failure: 'auth' };
  if (/timeout|timed out/i.test(error)) return { failure: 'timeout' };
  return undefined;
}

export function describeUsageFailure(kind: UsageFailureKind | undefined, retryAt = 0): string {
  if (kind === 'rate_limit') {
    const seconds = Math.ceil((retryAt - Date.now()) / 1000);
    return seconds > 0 ? `Usage API rate limited; retrying in ${seconds}s.` : 'Usage API rate limited.';
  }
  if (kind === 'auth') return 'Usage API authentication failed.';
  if (kind === 'timeout') return 'Usage API timed out.';
  return 'The latest usage probe did not return a valid measurement for this account.';
}
