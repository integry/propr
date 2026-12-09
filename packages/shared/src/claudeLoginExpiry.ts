/**
 * Recognizes a Claude run or usage probe that failed because the stored OAuth
 * login was rejected: the CLI could not refresh its session (the refresh token
 * was revoked, or rotated by another run whose write-back was lost). Rate
 * limits, network errors and other authentication failures do not match.
 */
const CLAUDE_LOGIN_EXPIRED_PATTERNS: readonly RegExp[] = [
    /\bOAuth session expired and could not be refreshed\b/i,
    /\bEncountered invalidated oauth token\b/i,
];

/** Whether a failure message says the stored Claude login can no longer be refreshed. */
export function isClaudeLoginExpiredFailure(message: string | null | undefined): boolean {
    return !!message && CLAUDE_LOGIN_EXPIRED_PATTERNS.some(pattern => pattern.test(message));
}

/** The plain sentence a failure comment leads with when the Claude login was rejected. */
export const CLAUDE_LOGIN_EXPIRED_FAILURE_SENTENCE =
    'Claude login on this instance expired; log in again in Coding agents.';
