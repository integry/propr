import { isFlyConnectOrigin } from './flyConnectOrigin.js';
import type { GitHubUser } from './authTypes.js';
import { parseConnectExpiry } from './connectGrantRenewal.js';
import {
    DEFAULT_PROPR_GH_DEVICE_CLIENT_ID,
    DEFAULT_PROPR_GH_RELAY_URL,
    canonicalProprHttpUrlOrigin,
    isProprLoopbackHostname,
    normalizeProprApiOrigin,
} from '@propr/shared';

export const DEFAULT_PROPR_CONNECT_ORIGIN = 'https://connect.propr.dev';
const CONNECT_REDEEM_TIMEOUT_MS = 20_000;
const GITHUB_USER_URL = 'https://api.github.com/user';

export type BrowserAuthMode = 'connect' | 'github' | 'device' | 'disabled';

/**
 * Pick how browsers sign in. Precedence: explicit PROPR_WEB_AUTH_MODE; relay
 * with a managed tunnel (connect); the instance's own OAuth client (github);
 * hosted relay with a loopback callback (connect); relay-only enrollment on
 * any other host (device: GitHub device flow with the shared App's public
 * client ID); otherwise disabled.
 */
export function resolveBrowserAuthMode(
    env: NodeJS.ProcessEnv = process.env,
): BrowserAuthMode {
    const explicit = explicitBrowserAuthMode(env.PROPR_WEB_AUTH_MODE);
    if (explicit) return explicit;

    const hasRelay = Boolean(env.PROPR_GH_RELAY_URL?.trim() && env.PROPR_GH_RELAY_TOKEN?.trim());
    const usesHostedConnect = hasRelay && isHostedConnectPath(env);
    const tunnelEnabled = env.PROPR_UI_TUNNEL_ENABLED?.trim().toLowerCase() === 'true';
    // Preserve the established managed-tunnel behavior for operator-supplied
    // relay/Connect endpoints. The hosted-service restriction applies only to
    // the new automatic loopback path below.
    if (hasRelay && tunnelEnabled) return 'connect';

    if (isConfiguredValue(env.GH_OAUTH_CLIENT_ID) && isConfiguredValue(env.GH_OAUTH_CLIENT_SECRET)) {
        return 'github';
    }
    if (usesHostedConnect && isSupportedLoopbackCallback(env.GH_OAUTH_CALLBACK_URL)) return 'connect';
    if (flyLoginRegistration(env)) return 'connect';
    // The default client ID belongs to the hosted relay's App. An operator
    // relay signs in with device flow only once its own App's ID is set.
    // Device sign-in checks users against GH_INSTALLATION_ID, which is the
    // own App's installation while that App keeps GitHub API auth.
    if (hasRelay && !ownAppHoldsInstallation(env)
        && (isHostedRelay(env) || isConfiguredValue(env.PROPR_GH_DEVICE_CLIENT_ID))) return 'device';
    return 'disabled';
}

function isRelayCredential(value: string | undefined): boolean {
    return value?.length === 47 && /^prt_[A-Za-z0-9_-]{43}$/.test(value);
}

function isInstallationId(value: string | undefined): boolean {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 && String(id) === value;
}

/**
 * A registration ID selects a relay; it is not proof or consent. Connect
 * checks both again before issuing a one-use Fly grant. Never infer Fly
 * support merely from a callback suffix or an operator-controlled relay.
 */
export function flyLoginRegistration(env: NodeJS.ProcessEnv): string | undefined {
    const origin = env.API_PUBLIC_URL;
    const id = env.PROPR_FLY_CONNECT_REGISTRATION;
    if (env.PROPR_FLY_CONNECT_ORIGIN_PROOF !== 'enabled' || env.PROPR_FLY_CONNECT_SIGN_IN !== 'enabled'
        || env.GH_AUTH_MODE !== 'relay' || env.COOKIE_DOMAIN || !isFlyConnectOrigin(origin)
        || env.FRONTEND_URL !== origin || env.GH_OAUTH_CALLBACK_URL !== origin + '/api/auth/github/callback'
        || env.PROPR_GH_RELAY_URL !== DEFAULT_PROPR_GH_RELAY_URL
        || (env.PROPR_CONNECT_URL !== undefined && env.PROPR_CONNECT_URL !== DEFAULT_PROPR_CONNECT_ORIGIN)
        || !isRelayCredential(env.PROPR_GH_RELAY_TOKEN) || !isInstallationId(env.GH_INSTALLATION_ID)
        || !id || id.length !== 36 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return undefined;
    return id;
}

/** Never interchange a Fly grant and an existing tunnel/loopback grant. */
export function acceptsConnectGrant(code: string, startRegistration: string | undefined, env: NodeJS.ProcessEnv): boolean {
    if (!startRegistration) return !code.startsWith('pia_origin_');
    return startRegistration === flyLoginRegistration(env) && /^pia_origin_[A-Za-z0-9_-]{43}$/.test(code)
        && code.length === 'pia_origin_'.length + 43;
}

const BROWSER_AUTH_MODES: readonly BrowserAuthMode[] = ['connect', 'github', 'device', 'disabled'];

function explicitBrowserAuthMode(value: string | undefined): BrowserAuthMode | undefined {
    const normalized = value?.trim().toLowerCase();
    return BROWSER_AUTH_MODES.find(mode => mode === normalized);
}

/** The public client ID device sign-in uses: the override, else the shared App's. */
export function resolveDeviceClientId(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.PROPR_GH_DEVICE_CLIENT_ID?.trim();
    return configured && isConfiguredValue(configured) ? configured : DEFAULT_PROPR_GH_DEVICE_CLIENT_ID;
}

/** The login bridge and its narrowly scoped browser integration share one authority parser. */
export function validatedConnectOrigin(value = DEFAULT_PROPR_CONNECT_ORIGIN): string {
    const configured = value || DEFAULT_PROPR_CONNECT_ORIGIN;
    const origin = new URL(configured);
    if (origin.protocol !== 'https:'
        || origin.search
        || origin.hash
        || normalizeProprApiOrigin(configured) !== origin.origin) {
        throw new Error('PROPR_CONNECT_URL must be a bare HTTPS origin');
    }
    return origin.origin;
}

export function buildConnectAuthorizationUrl(options: {
    connectOrigin?: string;
    callbackUrl: string;
    state: string;
    installationId?: string;
    originRegistration?: string;
}): string {
    const origin = validatedConnectOrigin(options.connectOrigin);
    const url = new URL('/instance-login', origin);
    url.searchParams.set('callback_url', options.callbackUrl);
    url.searchParams.set('state', options.state);
    if (options.installationId?.trim()) {
        url.searchParams.set('installation_id', options.installationId.trim());
    }
    if (options.originRegistration) url.searchParams.set('origin_registration', options.originRegistration);
    return url.toString();
}

export async function redeemConnectAuthorizationCode(options: {
    code: string;
    relayUrl: string;
    relayToken: string;
    fetchImpl?: typeof fetch;
}): Promise<GitHubUser> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const relayRaw = options.relayUrl.trim();
    const relayBase = relayRaw.replace(/\/+$/, '');
    const endpoint = new URL(`${relayBase}/auth/instance-grants/redeem`);
    const canonicalRelayOrigin = canonicalProprHttpUrlOrigin(relayRaw);
    if (!canonicalRelayOrigin
        || (endpoint.protocol === 'http:' && !isProprLoopbackHostname(endpoint.hostname))) {
        throw new Error('PROPR_GH_RELAY_URL must use HTTPS');
    }

    const response = await fetchImpl(endpoint, {
        method: 'POST',
        ...(options.code.startsWith('pia_origin_') ? { redirect: 'error' as const } : {}),
        headers: {
            accept: 'application/json',
            authorization: `Bearer ${options.relayToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ code: options.code }),
        signal: AbortSignal.timeout(CONNECT_REDEEM_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`ProPR Connect rejected the instance login code (HTTP ${response.status})`);
    }

    const body = await response.json() as unknown;
    if (!isRedeemedIdentity(body)) {
        throw new Error('ProPR Connect returned an invalid instance login response');
    }

    const githubResponse = await fetchImpl(GITHUB_USER_URL, {
        ...(options.code.startsWith('pia_origin_') ? { redirect: 'error' as const } : {}),
        headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${body.access_token}`,
            'user-agent': 'ProPR',
        },
        signal: AbortSignal.timeout(CONNECT_REDEEM_TIMEOUT_MS),
    });
    if (!githubResponse.ok) {
        throw new Error(`GitHub rejected the Connect access token (HTTP ${githubResponse.status})`);
    }
    const githubIdentity = await githubResponse.json() as unknown;
    if (!isGitHubIdentity(githubIdentity)) {
        throw new Error('GitHub returned an invalid user response for the Connect access token');
    }

    return {
        id: String(githubIdentity.id),
        login: githubIdentity.login,
        username: githubIdentity.login,
        displayName: githubIdentity.login,
        email: null,
        avatarUrl: body.avatar_url,
        accessToken: body.access_token,
        refreshToken: body.refresh_token,
        tokenExpiresAt: tokenExpiresAt(body),
        refreshTokenExpiresAt: body.refresh_token_expires_in
            ? Date.now() + body.refresh_token_expires_in * 1000
            : undefined,
        oauthSource: 'connect',
        // Older relays send neither field; the grant then behaves as before.
        ...(body.renewal === 'relay' ? { connectRenewal: 'relay' as const } : {}),
    };
}

/**
 * An explicit expiry from a renewable grant wins over the older relative
 * `expires_in`, including an explicit `null` for a non-expiring credential.
 */
function tokenExpiresAt(body: { expires_in?: number; access_token_expires_at?: unknown }): number | undefined {
    const explicit = parseConnectExpiry(body.access_token_expires_at);
    if (explicit === null) return undefined;
    if (typeof explicit === 'number') return explicit;
    return body.expires_in ? Date.now() + body.expires_in * 1000 : undefined;
}

function isGitHubIdentity(value: unknown): value is { id: number; login: string } {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return (
        typeof candidate.id === 'number' &&
        Number.isSafeInteger(candidate.id) &&
        candidate.id > 0 &&
        isGitHubLogin(candidate.login)
    );
}

function isGitHubLogin(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value);
}

function isConfiguredValue(value: string | undefined): boolean {
    const normalized = value?.trim().toLowerCase();
    return Boolean(normalized && !normalized.startsWith('your_') && normalized !== 'changeme');
}

/** GH_AUTH_MODE=app: the own GitHub App mints tokens and GH_INSTALLATION_ID is its installation. */
function ownAppHoldsInstallation(env: NodeJS.ProcessEnv): boolean {
    return env.GH_AUTH_MODE?.trim().toLowerCase() === 'app';
}

function isHostedRelay(env: NodeJS.ProcessEnv): boolean {
    return normalizeServiceUrl(env.PROPR_GH_RELAY_URL) === normalizeServiceUrl(DEFAULT_PROPR_GH_RELAY_URL);
}

function isHostedConnectPath(env: NodeJS.ProcessEnv): boolean {
    return (
        normalizeServiceUrl(env.PROPR_GH_RELAY_URL) === normalizeServiceUrl(DEFAULT_PROPR_GH_RELAY_URL) &&
        normalizeServiceUrl(env.PROPR_CONNECT_URL || DEFAULT_PROPR_CONNECT_ORIGIN) ===
            normalizeServiceUrl(DEFAULT_PROPR_CONNECT_ORIGIN)
    );
}

function normalizeServiceUrl(value: string | undefined): string | undefined {
    try {
        if (!value?.trim()) return undefined;
        const raw = value.trim();
        const url = new URL(raw);
        if (canonicalProprHttpUrlOrigin(raw) !== url.origin) return undefined;
        if (url.username || url.password || url.search || url.hash) return undefined;
        const path = url.pathname.replace(/\/+$/, '');
        return `${url.origin}${path}`;
    } catch {
        return undefined;
    }
}

function isSupportedLoopbackCallback(value: string | undefined): boolean {
    try {
        if (!value?.trim()) return false;
        const raw = value.trim();
        const url = new URL(raw);
        return (
            url.protocol === 'http:' &&
            canonicalProprHttpUrlOrigin(raw) === url.origin &&
            isProprLoopbackHostname(url.hostname) &&
            url.username === '' &&
            url.password === '' &&
            url.pathname === '/api/auth/github/callback' &&
            url.search === '' &&
            url.hash === ''
        );
    } catch {
        return false;
    }
}

function isRedeemedIdentity(value: unknown): value is {
    username: string;
    avatar_url: string | null;
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    // Optional renewal fields (#3387); malformed values are ignored, not fatal.
    access_token_expires_at?: unknown;
    renewal?: unknown;
} {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return (
        isGitHubLogin(candidate.username) &&
        (candidate.avatar_url === null || typeof candidate.avatar_url === 'string') &&
        typeof candidate.access_token === 'string' &&
        candidate.access_token.length > 0 &&
        (candidate.refresh_token === undefined || typeof candidate.refresh_token === 'string') &&
        (candidate.expires_in === undefined || (typeof candidate.expires_in === 'number' && candidate.expires_in > 0)) &&
        (candidate.refresh_token_expires_in === undefined
            || (typeof candidate.refresh_token_expires_in === 'number' && candidate.refresh_token_expires_in > 0))
    );
}
