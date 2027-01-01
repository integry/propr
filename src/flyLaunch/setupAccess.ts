/**
 * Who may use the first-visit setup wizard of a Fly dashboard launch (#3827).
 *
 * `<app>.fly.dev` is guessable, so the wizard is bound to a one-time setup
 * code that only the Machine's logs show (`fly logs`, or Monitoring in the
 * dashboard). Whoever enters it first claims the instance: the browser gets a
 * claim cookie, the code stops working, and every later request without that
 * cookie is refused, even with the right code. A fresh code is issued on each
 * boot until the instance is claimed. Once setup is complete the wizard never
 * starts again (launchConfig.ts) and this state is deleted.
 *
 * Only hashes are stored; the code is printed to the logs and the claim token
 * lives only in the claimant's cookie.
 *
 * Hosted Lite (integry/propr-fleet docs/hosted-lite-fly-functional-bootstrap.md
 * §4) runs the Machine in ProPR's Fly org, where the customer cannot read the
 * logs. There ProPR hosting issues the code, shows it only to the paying
 * owner, and starts the Machine with `PROPR_FLY_SETUP_CODE_SHA256`: the
 * SHA-256 of the code, 64 lowercase hex. The code is 12 characters of
 * CODE_ALPHABET, hashed as written (that is its normalized form). With the
 * digest set no code is generated or printed; the claim works as before.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { LaunchStore } from './launchStore.js';

export const SETUP_ACCESS_FILE = 'setup.json';
export const SETUP_CLAIM_COOKIE = 'propr_setup_claim';

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 12;
/** Failed code entries allowed per window before the wizard waits. */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 60_000;
export const SETUP_CODE_SHA256_ENV = 'PROPR_FLY_SETUP_CODE_SHA256';
const SHA256_HEX = /^[0-9a-f]{64}$/;

interface SetupAccessState {
    codeHash?: string;
    claimHash?: string;
    claimedAt?: string;
}

export type ClaimResult =
    | { ok: true; token: string }
    | { ok: false; reason: 'already_claimed' | 'invalid_code' | 'rate_limited' };

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

function sameHash(a: string | undefined, b: string): boolean {
    if (!a || a.length !== b.length) return false;
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Uppercase, drop separators and read the ambiguous letters as Crockford base32 does. */
export function normalizeSetupCode(raw: string): string {
    return raw.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

/**
 * The setup code digest ProPR hosting issued, or undefined when unset. A value
 * that is set but malformed stops the boot: falling back to a printed code
 * would leave a hosted Machine claimable by no one, or by whoever reads logs.
 */
export function issuedSetupCodeDigest(env: NodeJS.ProcessEnv): string | undefined {
    const raw = env[SETUP_CODE_SHA256_ENV];
    if (raw === undefined || raw.trim() === '') return undefined;
    const digest = raw.trim();
    if (!SHA256_HEX.test(digest)) throw new Error(`${SETUP_CODE_SHA256_ENV} must be 64 lowercase hex characters`);
    return digest;
}

export function formatSetupCode(code: string): string {
    return code.match(/.{1,4}/g)?.join('-') ?? code;
}

export interface SetupAccess {
    /** Issue this boot's code (null once claimed). Print it to the logs. */
    issueCode(): string | null;
    /** With an issued digest: arm it for this boot. False once claimed. */
    armIssuedCode(): boolean;
    claimed(): boolean;
    claim(code: string): ClaimResult;
    isClaimant(token: string | undefined): boolean;
    /** Setup is done: forget the code and the claim. */
    close(): void;
}

export function createSetupAccess(
    store: LaunchStore,
    options: { random?: (size: number) => Buffer; now?: () => number; issuedCodeSha256?: string } = {},
): SetupAccess {
    const issued = options.issuedCodeSha256;
    if (issued !== undefined && !SHA256_HEX.test(issued)) throw new Error('issued setup code digest must be 64 lowercase hex characters');
    const random = options.random ?? randomBytes;
    const now = options.now ?? Date.now;
    let failures: number[] = [];
    const read = (): SetupAccessState => store.readJson<SetupAccessState>(SETUP_ACCESS_FILE) ?? {};
    return {
        issueCode() {
            if (issued !== undefined) throw new Error('the setup code was issued by ProPR hosting; arm it instead of printing one');
            const state = read();
            if (state.claimHash) return null;
            const bytes = random(CODE_LENGTH);
            const code = [...bytes].map(byte => CODE_ALPHABET[byte & 31]).join('');
            store.writeJson(SETUP_ACCESS_FILE, { codeHash: sha256(code) } satisfies SetupAccessState);
            return code;
        },
        armIssuedCode() {
            if (issued === undefined) throw new Error('no issued setup code digest');
            if (read().claimHash) return false;
            store.writeJson(SETUP_ACCESS_FILE, { codeHash: issued } satisfies SetupAccessState);
            return true;
        },
        claimed() {
            return Boolean(read().claimHash);
        },
        claim(code) {
            const state = read();
            if (state.claimHash) return { ok: false, reason: 'already_claimed' };
            const at = now();
            failures = failures.filter(time => at - time < FAILURE_WINDOW_MS);
            if (failures.length >= MAX_FAILURES) return { ok: false, reason: 'rate_limited' };
            if (!sameHash(state.codeHash, sha256(normalizeSetupCode(code)))) {
                failures.push(at);
                return { ok: false, reason: 'invalid_code' };
            }
            const token = random(32).toString('base64url');
            store.writeJson(SETUP_ACCESS_FILE, { claimHash: sha256(token), claimedAt: new Date(at).toISOString() } satisfies SetupAccessState);
            return { ok: true, token };
        },
        isClaimant(token) {
            if (!token) return false;
            return sameHash(read().claimHash, sha256(token));
        },
        close() {
            store.remove(SETUP_ACCESS_FILE);
        },
    };
}
