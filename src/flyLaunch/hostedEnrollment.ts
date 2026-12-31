/** Browser enrollment for the official hosted Connect service; no Fly API is involved. */
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_PROPR_GH_RELAY_URL } from '@propr/shared';
import { DEFAULT_PROPR_CONNECT_ORIGIN } from '../../packages/api/connectAuth.js';
import { FLY_ORIGIN_PROOF_PATH, isFlyConnectOrigin } from '../../packages/api/flyConnectOrigin.js';
import { GithubSetupError } from './githubSetup.js';

const ACTIVATE = '/v1/relay-tokens/enroll/activate';
const CHALLENGE_BYTES = 32;
const uuid = (x: unknown): x is string => typeof x === 'string' && x.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x);
const random = () => randomBytes(CHALLENGE_BYTES).toString('base64url');
const restart = () => new GithubSetupError('Enrollment expired or changed. Start again from this instance.');
const uncertain = () => new GithubSetupError('Activation was not confirmed locally. Check the installation in Connect and revoke any new relay for this instance before starting again.');

export interface HostedSetupGates { proof?: string; enroll?: string; signIn?: string; connectUrl?: string; installation?: string; authMode?: string; browserMode?: string;
    apiUrl?: string; frontendUrl?: string; callbackUrl?: string; cookieDomain?: string; registration?: string }
function matchesOperatorOrigin(gates: HostedSetupGates, origin: string): boolean {
    return (!gates.apiUrl || gates.apiUrl === origin) && (!gates.frontendUrl || gates.frontendUrl === origin)
        && (!gates.callbackUrl || gates.callbackUrl === origin + '/api/auth/github/callback');
}

function allowsInstallationPin(installation: string | undefined): boolean {
    return !installation || (Number.isSafeInteger(Number(installation)) && Number(installation) > 0
        && String(Number(installation)) === installation);
}

export function hostedSetupAvailable(gates: HostedSetupGates | undefined, origin: string, relay: string): boolean {
    return gates?.proof === 'enabled' && gates.enroll === 'enabled' && isFlyConnectOrigin(origin)
        && (!gates.authMode || gates.authMode === 'relay') && !gates.cookieDomain && !gates.registration
        && matchesOperatorOrigin(gates, origin) && allowsInstallationPin(gates.installation)
        && relay === DEFAULT_PROPR_GH_RELAY_URL && (gates.connectUrl === undefined || gates.connectUrl === DEFAULT_PROPR_CONNECT_ORIGIN);
}

/** Fixed endpoint, no redirects or response-body details in errors. Bound even chunked replies. */
async function relayPost(fetcher: typeof fetch, path: string, options: { body?: object; token?: string }): Promise<Record<string, unknown>> {
    const response = await fetcher(new URL(path, DEFAULT_PROPR_GH_RELAY_URL), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}) },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    if (!response.ok || response.redirected || !response.body) {
        await response.body?.cancel();
        throw restart();
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) { await reader.cancel(); throw restart(); }
        parts.push(value);
    }
    const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw restart();
    return value as Record<string, unknown>;
}

export interface VerifiedEnrollment {
    relayToken: string; tokenId: string; installationId: string; accountLogin: string; label: string; registration: string;
}

type EnrollmentAttempt = { state: string; verifier: string; expires: number };

/** A display-only proof of the originating attempt, shared with hosted consent.
 * Hash the S256 challenge's literal UTF-8 bytes (not its decoded bytes or the
 * secret verifier). This short value is not a credential and never goes in the URL.
 */
export function hostedPairingCode(challenge: string): string {
    return (createHash('sha256').update(challenge, 'utf8').digest().readUInt32BE(0) % 1_000_000).toString().padStart(6, '0');
}

export interface HostedConsent {
    url: string; pairingCode: string; expiresInSeconds: number;
}

/** The callback must match the one unconsumed local state and exactly one opaque code. */
function readEnrollmentCode(query: URLSearchParams, attempt: EnrollmentAttempt, now: number): string {
    const code = query.get('code');
    if (attempt.expires <= now || query.getAll('state').length !== 1 || query.get('state') !== attempt.state
        || query.getAll('code').length !== 1 || code?.length !== 47 || !/^pie_[A-Za-z0-9_-]{43}$/.test(code)) throw restart();
    return code;
}

/** Never follow server-returned paths, or accept an unexpected provisional status or origin. */
function readProvisionalToken(p: Record<string, unknown>, origin: string): string {
    if (p.status !== 'pending' || p.origin !== origin || p.expires_in !== 600 || p.challenge_path !== FLY_ORIGIN_PROOF_PATH
        || p.activation_path !== ACTIVATE || typeof p.token !== 'string' || p.token.length !== 47 || !/^prt_[A-Za-z0-9_-]{43}$/.test(p.token)) throw restart();
    return p.token;
}

function readVerifiedEnrollment(a: Record<string, unknown>, expected: { origin: string; installation?: string; relayToken: string }): VerifiedEnrollment {
    const { origin, installation, relayToken } = expected;
    if (a.status !== 'verified' || a.origin !== origin || !uuid(a.registration) || !uuid(a.token_id)
        || typeof a.installation_id !== 'number' || !Number.isSafeInteger(a.installation_id) || a.installation_id <= 0
        || (installation !== undefined && String(a.installation_id) !== installation)
        || typeof a.account_login !== 'string' || a.account_login.length > 39 || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(a.account_login)
        || a.account_login.trim() !== a.account_login || a.label !== 'fly:' + new URL(origin).hostname) throw uncertain();
    return { relayToken, registration: a.registration, tokenId: a.token_id,
        installationId: String(a.installation_id), accountLogin: a.account_login, label: a.label };
}

export function createHostedEnrollment(origin: string, fetcher: typeof fetch = fetch, now = Date.now, installation?: string) {
    let pending: EnrollmentAttempt | undefined;
    let activating: { token: string; expires: number } | undefined;
    let busy = false;
    function authorizationUrl(attempt: EnrollmentAttempt): URL {
        const url = new URL('/instance-enroll', DEFAULT_PROPR_CONNECT_ORIGIN);
        url.searchParams.set('origin', origin);
        if (installation) url.searchParams.set('installation_id', installation);
        url.searchParams.set('state', attempt.state);
        url.searchParams.set('code_challenge', createHash('sha256').update(attempt.verifier).digest('base64url'));
        url.searchParams.set('code_challenge_method', 'S256');
        return url;
    }
    return {
        start(): string {
            if (!isFlyConnectOrigin(origin) || busy) throw restart();
            const verifier = random();
            pending = { state: random(), verifier, expires: now() + 300_000 };
            return authorizationUrl(pending).toString();
        },
        /** Refreshes read the same challenge, never starting/replacing an attempt. */
        consent(): HostedConsent | undefined {
            if (!pending) return undefined;
            const remaining = pending.expires - now();
            if (remaining <= 0) { pending = undefined; return undefined; }
            const url = authorizationUrl(pending);
            return {
                url: url.toString(),
                pairingCode: hostedPairingCode(url.searchParams.get('code_challenge')!),
                expiresInSeconds: Math.ceil(remaining / 1000),
            };
        },
        cancel: () => { pending = undefined; },
        provisionalToken: () => activating && activating.expires > now() ? activating.token : undefined,
        async redeem(query: URLSearchParams, stillClaimed: () => boolean, save: (verified: VerifiedEnrollment) => Promise<void>): Promise<void> {
            const attempt = pending;
            if (busy || !stillClaimed() || !attempt) throw restart();
            const code = readEnrollmentCode(query, attempt, now());
            pending = undefined;
            busy = true;
            let activationStarted = false;
            try {
                const p = await relayPost(fetcher, '/v1/relay-tokens/enroll/redeem', { body: { code, code_verifier: attempt.verifier, origin } });
                const token = readProvisionalToken(p, origin);
                if (!stillClaimed() || attempt.expires <= now()) throw restart();
                activating = { token, expires: now() + 600_000 };
                activationStarted = true;
                const a = await relayPost(fetcher, ACTIVATE, { token });
                const verified = readVerifiedEnrollment(a, { origin, installation, relayToken: token });
                if (!stillClaimed() || activating.expires <= now()) throw uncertain();
                await save(verified);
            } catch {
                throw activationStarted ? uncertain() : restart();
            } finally { activating = undefined; busy = false; }
        },
    };
}
