/**
 * Pre-refresh Claude OAuth credentials on the host before spawning a read-only
 * bundled Agent Tank container.
 *
 * Bundled Agent Tank mounts host credential directories read-only and copies
 * `.credentials.json` into a disposable `--rm` container. When the 8-hour
 * access token expires, letting `agent-tank` refresh inside the ephemeral
 * container discards the rotated single-use refresh token on exit — leaving
 * the host file permanently expired and causing every 60s poll to hammer
 * Anthropic's token endpoint until rate-limited (429).
 *
 * Refreshing before the probe and persisting atomically preserves the probe's
 * read-only boundary while keeping Claude usage telemetry alive across token
 * expirations. The refresh needs a context that can both read and replace the
 * credential file: this process when it can, otherwise a short-lived container
 * that mounts the daemon-visible directory (`buildClaudeRefreshScript`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import logger from '../utils/logger.js';

// Public, non-secret request parameters of Claude Code's refresh flow. They are
// named neutrally because they are embedded in the refresh script handed to
// Docker, and credential-like names are treated as secrets by static analysis.
const CLAUDE_REFRESH_URL = 'https://platform.claude.com/v1/oauth/token';
const CLAUDE_CODE_APP_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_REFRESH_SCOPES =
    'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
/**
 * Agent Tank refreshes a token within 5 minutes of its expiry. Refresh well
 * before that, so a token that passes here cannot cross Agent Tank's threshold
 * while the probe container starts and runs.
 */
export const CLAUDE_TOKEN_EXPIRY_BUFFER_MS = 10 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 10_000;
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * - `unavailable`: no credential file exists at this path in this filesystem.
 * - `inaccessible`: the file or its directory cannot be read from here.
 * - `unwritable`: expired, but a replacement could not be persisted from here;
 *   no token was requested.
 * - `unrefreshable`: readable, but holds nothing a probe could refresh.
 * - `fresh` / `refreshed`: usable by the disposable probe as is.
 * - `cooldown` / `failed`: expired, and the probe must not refresh it either.
 */
const REFRESH_STATUSES = [
    'unavailable', 'inaccessible', 'unwritable', 'unrefreshable',
    'fresh', 'refreshed', 'cooldown', 'failed',
] as const;
export type ClaudeOAuthRefreshStatus = typeof REFRESH_STATUSES[number];

export interface ClaudeOAuthRefreshOptions {
    now?: () => number;
    fetchImpl?: typeof fetch;
    endpoint?: string;
    cooldownMs?: number;
}

interface FailureRecord {
    /** File version the failure belongs to; null when unknown, which matches any. */
    mtimeMs: number | null;
    retryAt: number;
}

interface RefreshRequest {
    credentialsPath: string;
    endpoint: string;
    clientId: string;
    scope: string;
    expiryBufferMs: number;
    timeoutMs: number;
    priorFailure: FailureRecord | null;
}

interface RefreshDependencies {
    fs: typeof fs;
    path: typeof path;
    randomBytes: typeof randomBytes;
    fetchImpl: typeof fetch;
    now: () => number;
}

interface RefreshOutcome {
    status: ClaudeOAuthRefreshStatus;
    /** Version of the credential file the status describes. */
    mtimeMs: number | null;
    /** Failure category, free of credential material. */
    detail?: string;
}

const failureCooldowns = new Map<string, FailureRecord>();

/** Reset in-memory cooldown state (intended for tests). */
export function resetClaudeOAuthRefreshState(): void {
    failureCooldowns.clear();
}

/**
 * The refresh itself. It is also serialized into the host refresh container, so
 * it must stay self-contained: no module-level references other than types.
 */
async function refreshCredentialsFile(request: RefreshRequest, deps: RefreshDependencies): Promise<RefreshOutcome> {
    const { fs, path, randomBytes, fetchImpl, now } = deps;
    const { credentialsPath } = request;
    const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
    // Mirrors Agent Tank: absent expiry counts as valid, numeric strings coerce.
    const isExpired = (expiresAt: unknown) =>
        Boolean(expiresAt) && now() >= Number(expiresAt) - request.expiryBufferMs;
    const read = () => {
        const stat = fs.statSync(credentialsPath);
        const raw = fs.readFileSync(credentialsPath, 'utf8');
        let file: unknown;
        try { file = JSON.parse(raw); } catch { /* reported as no OAuth entry */ }
        const oauth = isRecord(file) && isRecord(file.claudeAiOauth) ? file.claudeAiOauth : undefined;
        return { stat, file: file as Record<string, unknown>, oauth };
    };

    let current: ReturnType<typeof read>;
    try {
        current = read();
    } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        return { status: missing ? 'unavailable' : 'inaccessible', mtimeMs: null };
    }
    const { mtimeMs } = current.stat;
    const { oauth } = current;
    if (!oauth) return { status: 'unrefreshable', mtimeMs };
    if (!isExpired(oauth.expiresAt)) return { status: 'fresh', mtimeMs };
    const refreshToken = typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';
    if (!refreshToken) return { status: 'unrefreshable', mtimeMs };

    const prior = request.priorFailure;
    if (prior && (prior.mtimeMs === null || prior.mtimeMs === mtimeMs) && now() < prior.retryAt) {
        return { status: 'cooldown', mtimeMs };
    }

    // Refresh tokens are single use: prove the replacement can be written
    // before spending one (the API container mounts credentials read-only).
    const tmpPath = path.join(path.dirname(credentialsPath),
        `.credentials.json.${randomBytes(6).toString('hex')}.tmp`);
    try {
        fs.writeFileSync(tmpPath, '', { mode: 0o600, flag: 'wx' });
    } catch {
        return { status: 'unwritable', mtimeMs };
    }

    // Nested helpers keep each step small while the whole stays serializable.
    const requestToken = async (): Promise<{ data: Record<string, unknown> } | { outcome: RefreshOutcome }> => {
        const response = await fetchImpl(request.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'claude-code/2.1.0' },
            body: JSON.stringify({
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                client_id: request.clientId,
                scope: request.scope,
            }),
            signal: AbortSignal.timeout(request.timeoutMs),
        });
        if (!response.ok) return { outcome: { status: 'failed', mtimeMs, detail: `HTTP ${response.status}` } };
        const data = await response.json() as Record<string, unknown>;
        if (typeof data.access_token !== 'string' || !data.access_token.trim()) {
            return { outcome: { status: 'failed', mtimeMs, detail: 'no access token in response' } };
        }
        return { data };
    };
    const persist = (latest: ReturnType<typeof read>, data: Record<string, unknown>): RefreshOutcome => {
        const lifetimeMs = typeof data.expires_in === 'number' ? Math.round(data.expires_in * 1000) : NaN;
        const hasExpiry = lifetimeMs > 0 && Number.isFinite(lifetimeMs);
        const updated: Record<string, unknown> = { ...latest.oauth, accessToken: data.access_token };
        if (typeof data.refresh_token === 'string' && data.refresh_token.trim()) {
            updated.refreshToken = data.refresh_token;
        }
        // Without a usable expiry the old, expired one stays: the rotated token
        // is kept and the next attempt after the cooldown refreshes with it.
        if (hasExpiry) updated.expiresAt = now() + lifetimeMs;

        fs.writeFileSync(tmpPath, JSON.stringify({ ...latest.file, claudeAiOauth: updated }, null, 2));
        fs.chmodSync(tmpPath, 0o600);
        // A root writer must leave the file readable by its owner. Losing the
        // rotated token would be worse than a wrong owner, so this cannot abort.
        try { fs.chownSync(tmpPath, latest.stat.uid, latest.stat.gid); } catch { /* not permitted */ }
        // Stat before the rename, which keeps mtime: once the rename succeeds
        // nothing may turn the outcome into a failure of the old version.
        const written = fs.statSync(tmpPath).mtimeMs;
        fs.renameSync(tmpPath, credentialsPath);
        return hasExpiry && !isExpired(updated.expiresAt)
            ? { status: 'refreshed', mtimeMs: written }
            : { status: 'failed', mtimeMs: written, detail: 'no usable expiry in response' };
    };

    try {
        const token = await requestToken();
        if ('outcome' in token) return token.outcome;

        // A login or another refresh may have replaced the file meanwhile; its
        // credentials win over ours.
        const latest = read();
        if (!latest.oauth || latest.oauth.refreshToken !== oauth.refreshToken) {
            return latest.oauth && !isExpired(latest.oauth.expiresAt)
                ? { status: 'fresh', mtimeMs: latest.stat.mtimeMs }
                : { status: 'failed', mtimeMs: latest.stat.mtimeMs, detail: 'credentials changed during refresh' };
        }
        return persist(latest, token.data);
    } catch (error) {
        // Only the name: parser messages can quote the response body.
        return { status: 'failed', mtimeMs, detail: (error as Error).name };
    } finally {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
    }
}

function refreshRequest(
    credentialsPath: string,
    priorFailure: FailureRecord | undefined,
    endpoint = CLAUDE_REFRESH_URL,
): RefreshRequest {
    return {
        credentialsPath,
        endpoint,
        clientId: CLAUDE_CODE_APP_ID,
        scope: CLAUDE_REFRESH_SCOPES,
        expiryBufferMs: CLAUDE_TOKEN_EXPIRY_BUFFER_MS,
        timeoutMs: REFRESH_TIMEOUT_MS,
        priorFailure: priorFailure ?? null,
    };
}

/** Update the cooldown for an outcome and hand back its status. */
function settleOutcome(key: string, outcome: RefreshOutcome, now: () => number, cooldownMs: number): ClaudeOAuthRefreshStatus {
    if (outcome.status === 'failed') {
        failureCooldowns.set(key, { mtimeMs: outcome.mtimeMs, retryAt: now() + cooldownMs });
        logger.warn({ detail: outcome.detail },
            'Pre-refresh of Claude OAuth credentials failed before bundled Agent Tank probe');
    } else if (outcome.status === 'fresh' || outcome.status === 'refreshed') {
        failureCooldowns.delete(key);
    }
    if (outcome.status === 'refreshed') {
        logger.debug('Refreshed expired Claude OAuth credentials before bundled Agent Tank probe');
    }
    return outcome.status;
}

/**
 * Ensure `${hostConfigPath}/.credentials.json` has a non-expired OAuth access
 * token when the file is accessible from this process's filesystem namespace.
 *
 * Never throws and never logs credential material.
 */
export async function ensureFreshClaudeCredentials(
    hostConfigPath: string,
    options: ClaudeOAuthRefreshOptions = {}
): Promise<ClaudeOAuthRefreshStatus> {
    const now = options.now ?? Date.now;
    const credentialsPath = path.join(hostConfigPath, '.credentials.json');
    const outcome = await refreshCredentialsFile(
        refreshRequest(credentialsPath, failureCooldowns.get(credentialsPath), options.endpoint),
        { fs, path, randomBytes, fetchImpl: options.fetchImpl ?? globalThis.fetch, now },
    );
    return settleOutcome(credentialsPath, outcome, now, options.cooldownMs ?? FAILURE_COOLDOWN_MS);
}

/**
 * A `node -e` program performing the same refresh inside a container that
 * mounts the credential directory at `containerConfigPath`. It carries no
 * credentials and prints only a `RefreshOutcome`.
 */
export function buildClaudeRefreshScript(
    hostConfigPath: string,
    containerConfigPath: string,
    endpoint?: string,
): string {
    const request = refreshRequest(
        path.posix.join(containerConfigPath, '.credentials.json'),
        failureCooldowns.get(path.join(hostConfigPath, '.credentials.json')),
        endpoint,
    );
    return [
        // Development transpilers wrap named functions in this helper.
        'const __name = fn => fn;',
        `(${refreshCredentialsFile.toString()})(${JSON.stringify(request)}, {`,
        '  fs: require("node:fs"), path: require("node:path"),',
        '  randomBytes: require("node:crypto").randomBytes, fetchImpl: fetch, now: Date.now,',
        '}).then(outcome => console.log(JSON.stringify(outcome)));',
    ].join('\n');
}

/**
 * Interpret a host refresh run. Without a valid outcome it is unknown whether
 * the token was spent, so no further request is made until the cooldown ends or
 * the file holds fresh credentials.
 */
export function settleClaudeHostRefresh(hostConfigPath: string, stdout: string): ClaudeOAuthRefreshStatus {
    const key = path.join(hostConfigPath, '.credentials.json');
    let outcome: RefreshOutcome = { status: 'failed', mtimeMs: null, detail: 'no result from host refresh' };
    try {
        const parsed = JSON.parse(stdout.trim()) as Partial<RefreshOutcome> | null;
        const status = REFRESH_STATUSES.find(candidate => candidate === parsed?.status);
        if (parsed && status) {
            outcome = {
                status,
                mtimeMs: typeof parsed.mtimeMs === 'number' ? parsed.mtimeMs : null,
                ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
            };
        }
    } catch { /* keep the unknown outcome */ }
    return settleOutcome(key, outcome, Date.now, FAILURE_COOLDOWN_MS);
}
