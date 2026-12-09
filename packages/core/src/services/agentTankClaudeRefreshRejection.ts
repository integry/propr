/**
 * Which Claude login the OAuth token endpoint rejected, or accepted, in the
 * latest pre-refresh of each credentials file, so a probe reports the stored
 * login as expired, or clears that report, against the login it actually
 * refreshed.
 */

import type { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Credential files whose latest refresh the token endpoint answered: the
 * fingerprint of the login it read, and whether the endpoint rejected it (the
 * login is revoked or rotated away) or accepted it.
 */
const settledRefreshes = new Map<string, { login: string; rejected: boolean }>();

/**
 * The token endpoint refused the refresh token itself: `invalid_grant` (400)
 * or 401. Other failures (5xx, timeouts, a lost lock) say nothing of the login.
 */
const REJECTED_REFRESH_DETAILS = new Set(['HTTP 400', 'HTTP 401']);

/** Forget every noted rejection (intended for tests). */
export function resetClaudeRefreshRejections(): void {
    settledRefreshes.clear();
}

/**
 * Note how the latest refresh of the credentials file `key` settled: a
 * rejected or successful refresh records the login it read; any other settled
 * outcome forgets the earlier answer, while a cooldown keeps the answer of the
 * refresh that started it.
 */
export function noteClaudeRefreshRejection(
    key: string, outcome: { status: string; detail?: string; login?: string },
): void {
    if (outcome.status === 'failed' && outcome.detail && REJECTED_REFRESH_DETAILS.has(outcome.detail) && outcome.login) {
        settledRefreshes.set(key, { login: outcome.login, rejected: true });
    } else if (outcome.status === 'refreshed' && outcome.login) {
        settledRefreshes.set(key, { login: outcome.login, rejected: false });
    } else if (outcome.status !== 'cooldown') {
        settledRefreshes.delete(key);
    }
}

/**
 * The login whose refresh of `${hostConfigPath}/.credentials.json` the token
 * endpoint rejected in the latest refresh settled here, as its fingerprint;
 * undefined when that refresh was not rejected. It names the login the
 * refresh read, which the file may no longer hold. A cooldown keeps the answer
 * of the refresh that started it.
 */
export function claudeRejectedRefreshLogin(hostConfigPath: string): string | undefined {
    const settled = settledRefreshes.get(path.join(hostConfigPath, '.credentials.json'));
    return settled?.rejected ? settled.login : undefined;
}

/**
 * The login whose refresh of `${hostConfigPath}/.credentials.json` the token
 * endpoint accepted in the latest refresh settled here, as its fingerprint (the
 * login the refresh read, before its rotation was stored); undefined when that
 * refresh did not succeed or the login it read is unknown.
 */
export function claudeAcceptedRefreshLogin(hostConfigPath: string): string | undefined {
    const settled = settledRefreshes.get(path.join(hostConfigPath, '.credentials.json'));
    return settled && !settled.rejected ? settled.login : undefined;
}

/**
 * Fingerprint of a Claude login from its (trimmed) refresh token: a salted,
 * truncated sha256 that never reveals the token. Self-contained, as it is also
 * serialized into the refresh program.
 */
export function claudeTokenFingerprint(hash: typeof createHash, token: string): string {
    return hash('sha256').update('propr-claude-login\0').update(token).digest('hex').slice(0, 32);
}
