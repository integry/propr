/**
 * Which Claude logins the OAuth token endpoint rejected in the latest
 * pre-refresh of their credentials file, so a probe can report the stored
 * login as expired against the login it actually refreshed.
 */

import type { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Credential files whose latest refresh the token endpoint rejected (the login
 * is revoked or rotated away), with the fingerprint of the login it rejected.
 */
const rejectedRefreshes = new Map<string, string>();

/**
 * The token endpoint refused the refresh token itself: `invalid_grant` (400)
 * or 401. Other failures (5xx, timeouts, a lost lock) say nothing of the login.
 */
const REJECTED_REFRESH_DETAILS = new Set(['HTTP 400', 'HTTP 401']);

/** Forget every noted rejection (intended for tests). */
export function resetClaudeRefreshRejections(): void {
    rejectedRefreshes.clear();
}

/**
 * Note how the latest refresh of the credentials file `key` settled: a
 * rejected refresh records the login it read; any other settled outcome
 * forgets an earlier rejection, while a cooldown keeps the answer of the
 * refresh that started it.
 */
export function noteClaudeRefreshRejection(
    key: string, outcome: { status: string; detail?: string; login?: string },
): void {
    if (outcome.status === 'failed' && outcome.detail && REJECTED_REFRESH_DETAILS.has(outcome.detail) && outcome.login) {
        rejectedRefreshes.set(key, outcome.login);
    } else if (outcome.status !== 'cooldown') {
        rejectedRefreshes.delete(key);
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
    return rejectedRefreshes.get(path.join(hostConfigPath, '.credentials.json'));
}

/**
 * Fingerprint of a Claude login from its (trimmed) refresh token: a salted,
 * truncated sha256 that never reveals the token. Self-contained, as it is also
 * serialized into the refresh program.
 */
export function claudeTokenFingerprint(hash: typeof createHash, token: string): string {
    return hash('sha256').update('propr-claude-login\0').update(token).digest('hex').slice(0, 32);
}
