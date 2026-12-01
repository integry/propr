/**
 * The credential write-back acceptance rules of scripts/oauth_refresh_policy.py,
 * as cases for each agent's store format: one genuine-looking refresh, and the
 * changes a task could make that must be refused with the host entry unchanged.
 */

export type TokenEntry = Record<string, unknown>;

export interface RefreshFormat {
    access: string;
    refresh: string;
    expiry: string;
    /** The stored expiry for a moment in epoch milliseconds. */
    encode(ms: number): number | string;
}

export const EPOCH_MS_FORMAT: RefreshFormat = { access: 'access', refresh: 'refresh', expiry: 'expires', encode: ms => ms };
export const ANTIGRAVITY_FORMAT: RefreshFormat = {
    access: 'access_token', refresh: 'refresh_token', expiry: 'expiry', encode: ms => new Date(ms).toISOString(),
};

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A JWT-shaped access token whose payload's exp is `expMs` (in seconds, as JWTs carry it). */
export function jwt(expMs: number, subject = 'user-1'): string {
    return `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ sub: subject, exp: Math.floor(expMs / 1000) })}.c2lnbmF0dXJl`;
}

/** A JWT-shaped access token with this raw payload JSON (which JSON.stringify could not write, e.g. a 401-digit integer). */
export function jwtWithPayload(payloadJson: string): string {
    return `${base64url({ alg: 'RS256', typ: 'JWT' })}.${Buffer.from(payloadJson).toString('base64url')}.c2lnbmF0dXJl`;
}

/** A JWT whose exp is an integer too large for a float: valid JSON, well under the token size limit. */
export const OVERSIZED_EXP_JWT = jwtWithPayload(`{"sub":"refreshed","exp":${'9'.repeat(401)}}`);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface RefreshCases {
    /** The seeded (host) entry's token fields: a JWT access token expiring in an hour. */
    seeded: TokenEntry;
    /** A genuine-looking refresh: new access token, later expiry, rotated refresh token. */
    genuine: TokenEntry;
    /** Changes that do not look like a refresh, with the rule each one fails. */
    refused: Array<{ name: string; entry: TokenEntry; rule: RegExp }>;
}

export function refreshCases(format: RefreshFormat, now = Date.now()): RefreshCases {
    const { access, refresh, expiry, encode } = format;
    const seededExpiry = now + HOUR;
    const seeded = { [access]: jwt(seededExpiry, 'seeded'), [refresh]: 'refresh-seeded', [expiry]: encode(seededExpiry) };
    // Pi stores five minutes less than the token's own exp: within the tolerance.
    const refreshedAt = (expiresMs: number, overrides: TokenEntry = {}) => ({
        [access]: jwt(expiresMs + 5 * 60_000, 'refreshed'), [refresh]: 'refresh-rotated', [expiry]: encode(expiresMs), ...overrides,
    });
    const later = now + 2 * HOUR;
    const otherType = typeof encode(later) === 'number' ? String(encode(later)) : later;
    return {
        seeded,
        genuine: refreshedAt(later),
        refused: [
            { name: 'the expiry is unchanged', entry: refreshedAt(seededExpiry), rule: new RegExp(`${expiry} did not move forward`) },
            { name: 'the expiry moved backwards', entry: refreshedAt(now + 30 * 60_000), rule: new RegExp(`${expiry} did not move forward`) },
            { name: 'only the refresh token is replaced', entry: { ...seeded, [refresh]: 'refresh-forged' }, rule: new RegExp(`${access} did not change`) },
            { name: 'the refresh token is emptied', entry: refreshedAt(later, { [refresh]: '' }), rule: new RegExp(`${refresh} was emptied`) },
            {
                name: `the expiry changes type (${typeof encode(later)} to ${typeof otherType})`,
                entry: refreshedAt(later, { [expiry]: otherType }), rule: new RegExp(`${expiry} changed type`),
            },
            { name: 'the expiry is absurdly far in the future', entry: refreshedAt(now + 500 * DAY), rule: new RegExp(`${expiry} is more than 400 days in the future`) },
            { name: 'a JWT access token is replaced by a non-JWT string', entry: refreshedAt(later, { [access]: 'opaque-access-token' }), rule: new RegExp(`${access} is no longer a JWT`) },
            {
                name: "a JWT whose exp contradicts the expiry",
                entry: refreshedAt(later, { [access]: jwt(later + DAY, 'refreshed') }), rule: new RegExp(`the JWT exp of ${access} does not match ${expiry}`),
            },
            {
                name: 'a JWT has an explicit null exp',
                entry: refreshedAt(later, { [access]: jwtWithPayload('{"sub":"refreshed","exp":null}') }), rule: new RegExp(`the JWT exp of ${access} does not match ${expiry}`),
            },
            {
                name: 'a JWT exp is an integer too large for a float',
                entry: refreshedAt(later, { [access]: OVERSIZED_EXP_JWT }), rule: new RegExp(`the JWT exp of ${access} does not match ${expiry}`),
            },
        ],
    };
}

/** The warnings a write-back printed. */
export const warnings = (stderr: string): string[] => stderr.split('\n').filter(line => line.startsWith('Warning:'));
