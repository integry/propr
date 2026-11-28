/**
 * A refused Pi credential store. When the image's credential helper refuses
 * to import auth.json (scripts/pi-credentials.py, `import`), it ends its
 * warning with `PROPR_PI_AUTH_STORE_REFUSED=<code>` on stderr. Pi then runs
 * without the stored logins, so `pi auth check` alone would call a damaged
 * store "not configured"; credential checks use this to say what is wrong.
 */
export type PiAuthStoreRefusal = 'oversized' | 'invalid' | 'not_regular' | 'unreadable';

const REFUSAL_LINE = /^PROPR_PI_AUTH_STORE_REFUSED=(oversized|invalid|not_regular|unreadable)\s*$/m;

const REFUSAL_TEXT: Record<PiAuthStoreRefusal, string> = {
  oversized: 'is larger than 1 MiB',
  invalid: 'is not a valid JSON object',
  not_regular: 'is a symlink or not a regular file',
  unreadable: 'could not be read',
};

/** The refusal recorded in a Pi container's stderr, if its auth.json was refused. */
export function parsePiAuthStoreRefusal(stderr: string): PiAuthStoreRefusal | undefined {
  return REFUSAL_LINE.exec(stderr)?.[1] as PiAuthStoreRefusal | undefined;
}

/** The reason code a credential check reports for a refused store. */
export function piAuthStoreRefusalReason(refusal: PiAuthStoreRefusal): string {
  return `auth_store_${refusal}`;
}

/** An actionable description of a refused store for `provider`. */
export function describePiAuthStoreRefusal(refusal: PiAuthStoreRefusal, provider: string): string {
  return `Pi's credential store was not used: its auth.json ${REFUSAL_TEXT[refusal]}, so ProPR did not import it and Pi has no ${provider} login. `
    + `Replace or repair auth.json (sign in to ${provider} again with \`pi auth login ${provider}\`, and remove unused provider entries to keep it under 1 MiB), `
    + `or set the provider's API key in the agent's environment variables.`;
}

/** The statuses `pi auth check --json` reports. */
export type PiAuthCheckStatus = 'ready' | 'not_ready' | 'invalid';

/** A `pi auth check --json` result line; identifiers that are not plain codes are dropped. */
export interface PiAuthCheckResult {
  status: PiAuthCheckStatus;
  provider?: string;
  reason?: string;
  authType?: string;
}

const PI_AUTH_CHECK_STATUSES: ReadonlySet<string> = new Set<PiAuthCheckStatus>(['ready', 'not_ready', 'invalid']);
const PI_AUTH_CHECK_CODE = /^[a-z0-9_.-]{1,64}$/i;
// eslint-disable-next-line no-control-regex -- terminal colour sequences
const ANSI_SGR = /\x1b\[[0-9;]*m/g;

function piAuthCheckCode(value: unknown): string | undefined {
  return typeof value === 'string' && PI_AUTH_CHECK_CODE.test(value) ? value : undefined;
}

/**
 * The last stdout line of `pi auth check --json` that is a check result, such
 * as `{"status":"not_ready","provider":"anthropic","reason":"credentials_not_configured"}`.
 * Terminal colour codes are ignored. Pi's exit codes (0 ready, 1 not_ready,
 * 2 invalid) overlap the entrypoint's own failures (`set -e` exits 1), so a
 * run without this line has no check result whatever its exit code.
 */
export function parsePiAuthCheckResult(stdout: string): PiAuthCheckResult | undefined {
  for (const line of stdout.replace(ANSI_SGR, '').split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { continue; }
    if (!value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    if (typeof record.status !== 'string' || !PI_AUTH_CHECK_STATUSES.has(record.status)) continue;
    const provider = piAuthCheckCode(record.provider);
    const reason = piAuthCheckCode(record.reason);
    const authType = piAuthCheckCode(record.authType);
    return { status: record.status as PiAuthCheckStatus, ...(provider && { provider }), ...(reason && { reason }), ...(authType && { authType }) };
  }
  return undefined;
}

/**
 * A check result combined with the entrypoint's refusal marker on stderr. A
 * store the entrypoint refused to import (malformed, oversized, a symlink) is
 * not a missing login: unless another credential made the provider ready (or
 * Pi does not know the provider), the result is `invalid` with the refusal's
 * reason code. A missing store, which carries no marker, keeps Pi's result.
 */
export function interpretPiAuthCheckResult(result: PiAuthCheckResult, stderr: string): PiAuthCheckResult & { refusal?: PiAuthStoreRefusal } {
  const refusal = parsePiAuthStoreRefusal(stderr.replace(ANSI_SGR, ''));
  if (!refusal || result.status === 'ready' || result.reason === 'provider_not_found') return result;
  return { status: 'invalid', ...(result.provider && { provider: result.provider }), reason: piAuthStoreRefusalReason(refusal), refusal };
}
