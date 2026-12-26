import { isUtf8 } from 'node:buffer';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonblankToken = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** A failed Claude refresh can empty its run-local OAuth login. Accept only
 * structurally complete returned tokens, never an empty/malformed login.
 * This is not a provider validity or expiry check; preserve the returned bytes. */
export function hasCompleteClaudeOAuthLogin(content: Buffer): boolean {
    if (!isUtf8(content)) return false;
    try {
        const document: unknown = JSON.parse(content.toString('utf8'));
        if (!isRecord(document) || !isRecord(document.claudeAiOauth)) return false;
        const oauth = document.claudeAiOauth;
        return isNonblankToken(oauth.accessToken) && isNonblankToken(oauth.refreshToken);
    } catch { return false; }
}
