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
 * Refreshing on the host when `.credentials.json` is visible and persisting
 * atomically preserves the read-only container boundary while keeping Claude
 * usage telemetry alive across token expirations.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import logger from '../utils/logger.js';

export const CLAUDE_OAUTH_TOKEN_ENDPOINT = 'https://platform.claude.com/v1/oauth/token';
export const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
export const CLAUDE_OAUTH_DEFAULT_SCOPES =
    'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
export const CLAUDE_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 10_000;
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000;

interface ClaudeOAuthCredentials {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    [key: string]: unknown;
}

interface ClaudeCredentialsFile {
    claudeAiOauth?: ClaudeOAuthCredentials;
    [key: string]: unknown;
}

export type ClaudeOAuthRefreshStatus =
    | 'unavailable'
    | 'fresh'
    | 'refreshed'
    | 'cooldown'
    | 'failed';

export interface ClaudeOAuthRefreshOptions {
    now?: () => number;
    fetchImpl?: typeof fetch;
    endpoint?: string;
    cooldownMs?: number;
}

interface FailureRecord {
    mtimeMs: number;
    retryAt: number;
}

const failureCooldowns = new Map<string, FailureRecord>();

/** Reset in-memory cooldown state (intended for tests). */
export function resetClaudeOAuthRefreshState(): void {
    failureCooldowns.clear();
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeCredentialsAtomically(credentialsPath: string, payload: ClaudeCredentialsFile): void {
    const dir = path.dirname(credentialsPath);
    const tmpPath = path.join(dir, `.credentials.json.${randomBytes(6).toString('hex')}.tmp`);
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(tmpPath, 0o600);
        fs.renameSync(tmpPath, credentialsPath);
    } catch (error) {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
        throw error;
    }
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
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const endpoint = options.endpoint ?? CLAUDE_OAUTH_TOKEN_ENDPOINT;
    const cooldownMs = options.cooldownMs ?? FAILURE_COOLDOWN_MS;
    const credentialsPath = path.join(hostConfigPath, '.credentials.json');

    let stat: fs.Stats;
    try {
        stat = fs.statSync(credentialsPath);
    } catch {
        return 'unavailable';
    }

    let parsed: ClaudeCredentialsFile;
    try {
        const raw = JSON.parse(fs.readFileSync(credentialsPath, 'utf8')) as unknown;
        if (!isObjectRecord(raw) || !isObjectRecord(raw.claudeAiOauth)) {
            return 'unavailable';
        }
        parsed = raw as ClaudeCredentialsFile;
    } catch {
        return 'unavailable';
    }

    const oauth = parsed.claudeAiOauth!;
    const expiresAt = typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt)
        ? oauth.expiresAt
        : undefined;
    const refreshToken = typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';

    if (!expiresAt || now() < expiresAt - CLAUDE_TOKEN_EXPIRY_BUFFER_MS) {
        failureCooldowns.delete(credentialsPath);
        return 'fresh';
    }
    if (!refreshToken) {
        return 'unavailable';
    }

    const priorFailure = failureCooldowns.get(credentialsPath);
    if (priorFailure && priorFailure.mtimeMs === stat.mtimeMs && now() < priorFailure.retryAt) {
        return 'cooldown';
    }

    try {
        const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'claude-code/2.1.0',
            },
            body: JSON.stringify({
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                client_id: CLAUDE_OAUTH_CLIENT_ID,
                scope: CLAUDE_OAUTH_DEFAULT_SCOPES,
            }),
            signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
        });

        if (!response.ok) {
            failureCooldowns.set(credentialsPath, { mtimeMs: stat.mtimeMs, retryAt: now() + cooldownMs });
            logger.warn({ statusCode: response.status },
                'Pre-refresh of Claude OAuth credentials failed before bundled Agent Tank probe');
            return 'failed';
        }

        const data = await response.json() as Record<string, unknown>;
        if (typeof data.access_token !== 'string' || !data.access_token.trim()) {
            failureCooldowns.set(credentialsPath, { mtimeMs: stat.mtimeMs, retryAt: now() + cooldownMs });
            return 'failed';
        }

        const updatedOAuth: ClaudeOAuthCredentials = {
            ...oauth,
            accessToken: data.access_token,
            ...(typeof data.refresh_token === 'string' && data.refresh_token.trim()
                ? { refreshToken: data.refresh_token }
                : {}),
            ...(typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
                ? { expiresAt: now() + Math.round(data.expires_in * 1000) }
                : {}),
        };

        writeCredentialsAtomically(credentialsPath, { ...parsed, claudeAiOauth: updatedOAuth });
        failureCooldowns.delete(credentialsPath);
        logger.debug('Refreshed expired Claude OAuth credentials before bundled Agent Tank probe');
        return 'refreshed';
    } catch (error) {
        failureCooldowns.set(credentialsPath, { mtimeMs: stat.mtimeMs, retryAt: now() + cooldownMs });
        logger.warn({ error: (error as Error).message },
            'Pre-refresh of Claude OAuth credentials threw before bundled Agent Tank probe');
        return 'failed';
    }
}
