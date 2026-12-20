import { isDeepStrictEqual } from 'node:util';

type JsonObject = Record<string, unknown>;
const MAX_EXPIRY_AHEAD_MS = 400 * 24 * 60 * 60_000;
const JWT_EXPIRY_TOLERANCE_MS = 15 * 60_000;

function isObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseObject(text: string): JsonObject | undefined {
    try {
        const value: unknown = JSON.parse(text);
        if (isObject(value)) return value;
    } catch { /* An unreadable store cannot participate in refresh write-back. */ }
}

function jwtPayload(token: string): JsonObject | undefined {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return;
    const decode = (part: string) => {
        if (part.length % 4 === 1) return;
        try {
            return parseObject(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(part, 'base64url')));
        } catch { /* The segment is not UTF-8. */ }
    };
    if (decode(parts[0])) return decode(parts[1]);
}

function validToken(token: unknown): token is string {
    return typeof token === 'string' && token.length <= 16 * 1024 && !/[\s\p{C}]/u.test(token);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function validRefreshExpiry(expires: unknown, seededExpiry: number, now: number): expires is number {
    return isFiniteNumber(expires) && expires > Math.max(seededExpiry, now) && expires <= now + MAX_EXPIRY_AHEAD_MS;
}

function validJwtRefresh(seededAccess: string, access: string, expires: number): boolean {
    if (!jwtPayload(seededAccess)) return true;
    const payload = jwtPayload(access);
    return !!payload && (!('exp' in payload) || (isFiniteNumber(payload.exp) &&
        Math.abs(payload.exp * 1000 - expires) <= JWT_EXPIRY_TOLERANCE_MS));
}

const optionalFields = { pi: ['accountId', 'scope', 'scopes'], opencode: ['accountId'] };

/** Shared plausibility checks; OpenCode never writes scope changes back. */
export function oauthRefreshFields(seeded: JsonObject, returned: JsonObject, now: number, provider: 'pi' | 'opencode'): JsonObject | undefined {
    const { access, refresh, expires } = returned;
    if (seeded.type !== 'oauth' || returned.type !== 'oauth' ||
        typeof seeded.access !== 'string' || typeof seeded.refresh !== 'string' ||
        !isFiniteNumber(seeded.expires) ||
        !validToken(access) || !access || access === seeded.access || !validToken(refresh) || (!refresh && seeded.refresh) ||
        !validRefreshExpiry(expires, seeded.expires, now) || !validJwtRefresh(seeded.access, access, expires)) return;
    const fields: JsonObject = { access, refresh, expires };
    for (const name of optionalFields[provider]) {
        if (!Object.hasOwn(seeded, name) || !Object.hasOwn(returned, name)) continue;
        const value = returned[name];
        const valid = name === 'scopes' ? Array.isArray(value) && value.every(item => typeof item === 'string') : typeof value === 'string';
        if (!valid) return;
        fields[name] = value;
    }
    return fields;
}

/** Preserve canonical logins and metadata, with a compare-and-swap on each seeded OAuth entry. */
export function mergePiCredentialRefreshes(seededBytes: Buffer, returnedBytes: Buffer, currentBytes: Buffer): Buffer | undefined {
    const seeded = parseObject(seededBytes.toString('utf8'));
    const returned = parseObject(returnedBytes.toString('utf8'));
    const current = parseObject(currentBytes.toString('utf8'));
    if (!seeded || !returned || !current) return;
    const now = Date.now();
    let changed = false;
    for (const [provider, baseline] of Object.entries(seeded)) {
        const updated = returned[provider];
        if (!Object.hasOwn(current, provider) || !isObject(baseline) || !isObject(updated) ||
            !isDeepStrictEqual(current[provider], baseline)) continue;
        const fields = oauthRefreshFields(baseline, updated, now, 'pi');
        if (!fields) continue;
        current[provider] = { ...baseline, ...fields };
        changed = true;
    }
    if (changed) return Buffer.from(JSON.stringify(current) + '\n');
}
