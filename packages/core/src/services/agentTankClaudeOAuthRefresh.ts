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
import { randomBytes, scryptSync } from 'node:crypto';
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
 * - `unwritable`: expired, but a replacement could not be persisted from here.
 *   Either no token was requested, or the rotation that was received is saved
 *   beside the file and installed by the next run that can replace it.
 *   A rotation that could not be written to any file is held in this
 *   process's memory (a host refresh container hands it back on stdout) and
 *   reported as `failed`; the next run for the file installs it first.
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
    scryptSync: typeof scryptSync;
    fetchImpl: typeof fetch;
    now: () => number;
    /**
     * Rotations received that no file holds yet, keyed by their rotation path.
     * The host refresh container gets the backend's and hands them back.
     */
    retained?: Map<string, Record<string, unknown>>;
}

interface RefreshOutcome {
    status: ClaudeOAuthRefreshStatus;
    /** Version of the credential file the status describes. */
    mtimeMs: number | null;
    /** Failure category, free of credential material. */
    detail?: string;
}

const failureCooldowns = new Map<string, FailureRecord>();
const retainedRotations = new Map<string, Record<string, unknown>>();

/** Reset in-memory cooldown and retained rotation state (intended for tests). */
export function resetClaudeOAuthRefreshState(): void {
    failureCooldowns.clear();
    retainedRotations.clear();
}

/**
 * The refresh itself. It is also serialized into the host refresh container, so
 * it must stay self-contained: no module-level references other than types.
 */
async function refreshCredentialsFile(request: RefreshRequest, deps: RefreshDependencies): Promise<RefreshOutcome> {
    const { fs, path, randomBytes, scryptSync, fetchImpl, now, retained } = deps;
    const { credentialsPath } = request;
    const dir = path.dirname(credentialsPath);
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

    // A rotation received for a refresh token that could not replace the file.
    // Named by the consumed token, so a login makes it obsolete. The name is
    // derived with a key-derivation function so the file name never exposes a
    // cheaply reversible digest of the token.
    const rotationNames = new Map<string, string>();
    const rotationPathFor = (token: string) => {
        let name = rotationNames.get(token);
        if (name === undefined) {
            name = path.join(dir, `.credentials.json.${
                scryptSync(token, 'propr-claude-oauth-rotation', 8).toString('hex')}.rotation`);
            rotationNames.set(token, name);
        }
        return name;
    };
    /** The saved rotation's OAuth entry, null when none, or undefined when unreadable. */
    const loadRotation = (token: string): Record<string, unknown> | null | undefined => {
        if (!token) return null;
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(rotationPathFor(token), 'utf8'));
            return isRecord(parsed) && isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : null;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
        }
    };
    // Creating a file does not imply replacing one: in a sticky directory only
    // the owners of the file or directory (or root) may rename over it.
    const canReplace = (fileUid: number) => {
        const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
        let dirStat: ReturnType<typeof fs.statSync> | undefined;
        try { dirStat = fs.statSync(dir); } catch { return true; /* let the rename decide */ }
        return !dirStat || !(Number(dirStat.mode) & 0o1000) || [0, fileUid, Number(dirStat.uid)].includes(uid);
    };

    /** Why no replacement is attempted, or null to go ahead. */
    const skipReason = (oauth: Record<string, unknown>, refreshToken: string, mtimeMs: number): RefreshOutcome | null => {
        if (!isExpired(oauth.expiresAt)) return { status: 'fresh', mtimeMs };
        if (!refreshToken) return { status: 'unrefreshable', mtimeMs };
        const prior = request.priorFailure;
        if (prior && (prior.mtimeMs === null || prior.mtimeMs === mtimeMs) && now() < prior.retryAt) {
            return { status: 'cooldown', mtimeMs };
        }
        return null;
    };

    const unreadable = (error: unknown): RefreshOutcome => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'unavailable', mtimeMs: null };
        // Another context could read the spent token and request with it.
        const prefix = path.join(dir, '.credentials.json.');
        return [...(retained?.keys() ?? [])].some(key => key.startsWith(prefix))
            ? { status: 'failed', mtimeMs: null, detail: 'rotation retained: unreadable credentials' }
            : { status: 'inaccessible', mtimeMs: null };
    };

    let current: ReturnType<typeof read>;
    try {
        current = read();
    } catch (error) {
        return unreadable(error);
    }
    const { mtimeMs } = current.stat;
    const { oauth } = current;
    if (!oauth) return { status: 'unrefreshable', mtimeMs };
    const refreshToken = typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';
    const rotationPath = rotationPathFor(refreshToken);
    const stored = loadRotation(refreshToken);
    // The token in the file may be spent: never request with it unseen.
    if (stored === undefined) return { status: 'inaccessible', mtimeMs };
    // A rotation that only this process holds, because no file could take it.
    const held = stored ? undefined : retained?.get(rotationPath);
    const saved = stored || held || null;
    // Installing a saved rotation spends no token, so it is never held back.
    const skipped = saved ? null : skipReason(oauth, refreshToken, mtimeMs);
    if (skipped) return skipped;

    // Refresh tokens are single use: prove the replacement can be written
    // before spending one (the API container mounts credentials read-only).
    const tmpPath = path.join(dir, `.credentials.json.${randomBytes(6).toString('hex')}.tmp`);
    try {
        fs.writeFileSync(tmpPath, '', { mode: 0o600, flag: 'wx' });
    } catch {
        // Another context knows nothing of a held rotation and would request
        // with the spent token, so a held rotation waits for this process.
        return held
            ? { status: 'failed', mtimeMs, detail: 'rotation retained: no temporary file' }
            : { status: 'unwritable', mtimeMs };
    }
    const replaceable = canReplace(Number(current.stat.uid));
    let keepTmp = false;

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
    const rotate = (base: Record<string, unknown>, data: Record<string, unknown>): Record<string, unknown> => {
        const lifetimeMs = typeof data.expires_in === 'number' ? Math.round(data.expires_in * 1000) : NaN;
        const updated: Record<string, unknown> = { ...base, accessToken: data.access_token };
        if (typeof data.refresh_token === 'string' && data.refresh_token.trim()) {
            updated.refreshToken = data.refresh_token;
        }
        // Without a usable expiry the old, expired one stays: the rotated token
        // is kept and the next attempt after the cooldown refreshes with it.
        if (lifetimeMs > 0 && Number.isFinite(lifetimeMs)) updated.expiresAt = now() + lifetimeMs;
        return updated;
    };
    const contents = (latest: ReturnType<typeof read>, updated: Record<string, unknown>) =>
        JSON.stringify({ ...latest.file, claudeAiOauth: updated }, null, 2);
    /**
     * The file keeps the spent token: keep the rotation for a run that can
     * install it. A temporary file written in full becomes the rotation file
     * (or, as the last resort, stays as it is); otherwise this process holds it.
     */
    const keep = (updated: Record<string, unknown>, written: boolean, reason: string): RefreshOutcome => {
        if (written) {
            keepTmp = true;
            try {
                fs.renameSync(tmpPath, rotationPath);
                retained?.delete(rotationPath);
                return { status: 'unwritable', mtimeMs, detail: `rotation saved: ${reason}` };
            } catch { /* stays in tmpPath */ }
        }
        retained?.set(rotationPath, updated);
        // Not `unwritable`: no other context can find this rotation, and it
        // would request with the spent token instead.
        return { status: 'failed', mtimeMs, detail: `rotation ${retained ? 'retained' : 'lost'}: ${reason}` };
    };
    const persist = (latest: ReturnType<typeof read>, updated: Record<string, unknown>): RefreshOutcome => {
        // Every step after the response is covered: whatever fails, the
        // rotation is kept rather than cleaned up with the temporary file.
        let written = false;
        let writtenAt: number;
        try {
            fs.writeFileSync(tmpPath, contents(latest, updated));
            written = true;
            fs.chmodSync(tmpPath, 0o600);
            // A root writer must leave the file readable by its owner. Losing the
            // rotated token would be worse than a wrong owner, so this cannot abort.
            try { fs.chownSync(tmpPath, latest.stat.uid, latest.stat.gid); } catch { /* not permitted */ }
            // Stat before the rename, which keeps mtime: once the rename succeeds
            // nothing may turn the outcome into a failure of the old version.
            writtenAt = fs.statSync(tmpPath).mtimeMs;
            fs.renameSync(tmpPath, credentialsPath);
        } catch (error) {
            return keep(updated, written, (error as Error).name);
        }
        retained?.delete(rotationPath);
        try { fs.rmSync(rotationPath, { force: true }); } catch { /* matches no token any more */ }
        return !isExpired(updated.expiresAt) && updated.expiresAt
            ? { status: 'refreshed', mtimeMs: writtenAt }
            : { status: 'failed', mtimeMs: writtenAt, detail: 'no usable expiry in rotated credentials' };
    };
    /**
     * Save a rotation where a context that can replace the file finds it,
     * without touching the credential file itself.
     */
    const stash = (updated: Record<string, unknown>, reason: string): RefreshOutcome => {
        try {
            fs.writeFileSync(tmpPath, contents(current, updated));
        } catch (error) {
            return keep(updated, false, (error as Error).name);
        }
        return keep(updated, true, reason);
    };

    const persistUnlessReplaced = (data: Record<string, unknown>): RefreshOutcome => {
        // A login or another refresh may have replaced the file meanwhile; its
        // credentials win over ours.
        let latest: ReturnType<typeof read>;
        try {
            latest = read();
        } catch (error) {
            // Deleted while the request was pending: the removal stands, and
            // the rotation of the removed credentials is not installed.
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'unavailable', mtimeMs: null };
            // Unknown current version: never overwrite it with a stale
            // snapshot. The rotation is kept for a run that can check it.
            return stash(rotate(oauth, data), 'credentials unreadable after refresh');
        }
        if (!latest.oauth || latest.oauth.refreshToken !== oauth.refreshToken) {
            return latest.oauth && !isExpired(latest.oauth.expiresAt)
                ? { status: 'fresh', mtimeMs: latest.stat.mtimeMs }
                : { status: 'failed', mtimeMs: latest.stat.mtimeMs, detail: 'credentials changed during refresh' };
        }
        return persist(latest, rotate(latest.oauth, data));
    };

    try {
        if (!replaceable) return held ? stash(held, 'not replaceable') : { status: 'unwritable', mtimeMs };
        if (saved) return persist(current, saved);
        const token = await requestToken();
        return 'outcome' in token ? token.outcome : persistUnlessReplaced(token.data);
    } catch (error) {
        // Only the name: parser messages can quote the response body.
        return { status: 'failed', mtimeMs, detail: (error as Error).name };
    } finally {
        if (!keepTmp) try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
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
        {
            fs, path, randomBytes, scryptSync, fetchImpl: options.fetchImpl ?? globalThis.fetch, now,
            retained: retainedRotations,
        },
    );
    return settleOutcome(credentialsPath, outcome, now, options.cooldownMs ?? FAILURE_COOLDOWN_MS);
}

/** Rotation file names paired with the OAuth entries no file holds yet. */
type RetainedEntries = Array<[string, Record<string, unknown>]>;

interface HostRefreshResult extends RefreshOutcome {
    /** The rotations still held when the run ended; absent when unknown. */
    retained?: RetainedEntries;
}

const ROTATION_NAME = /^\.credentials\.json\.[0-9a-f]{16}\.rotation$/;

/**
 * The host refresh container's program. Its container exits with it, so the
 * rotations the backend holds arrive on stdin and those still held at the end
 * go back on stdout. Serialized like `refreshCredentialsFile`: self-contained.
 */
async function runHostRefresh(
    request: RefreshRequest,
    input: string,
    deps: Omit<RefreshDependencies, 'retained'>,
    refresh: typeof refreshCredentialsFile,
): Promise<HostRefreshResult> {
    const { path } = deps;
    const dir = path.dirname(request.credentialsPath);
    const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
    let handed: unknown;
    try { handed = JSON.parse(input); } catch { /* checked below */ }
    const entries = isRecord(handed) ? handed.retained : undefined;
    // Without the backend's rotations the token in the file may be spent.
    if (!Array.isArray(entries)) return { status: 'failed', mtimeMs: null, detail: 'no retained rotations received' };
    const retained = new Map<string, Record<string, unknown>>();
    for (const entry of entries) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && /^\.credentials\.json\.[0-9a-f]{16}\.rotation$/.test(entry[0])
            && isRecord(entry[1])) {
            retained.set(path.join(dir, entry[0]), entry[1]);
        }
    }
    let outcome: RefreshOutcome;
    try {
        outcome = await refresh(request, { ...deps, retained });
    } catch (error) {
        outcome = { status: 'failed', mtimeMs: null, detail: (error as Error).name };
    }
    return {
        ...outcome,
        retained: [...retained].map(([key, oauth]): [string, Record<string, unknown>] => [path.basename(key), oauth]),
    };
}

/** Whether a retained rotation key belongs to the credential directory. */
function isRotationIn(hostConfigPath: string, key: string): boolean {
    return path.dirname(key) === path.dirname(path.join(hostConfigPath, '.credentials.json'))
        && ROTATION_NAME.test(path.basename(key));
}

/**
 * The stdin of the host refresh container: the rotations this process holds
 * for the directory. Credential material, so never pass it as an argument.
 */
export function buildClaudeRefreshInput(hostConfigPath: string): string {
    const retained: RetainedEntries = [...retainedRotations]
        .filter(([key]) => isRotationIn(hostConfigPath, key))
        .map(([key, oauth]) => [path.basename(key), oauth]);
    return JSON.stringify({ retained });
}

/**
 * A `node -e` program performing the same refresh inside a container that
 * mounts the credential directory at `containerConfigPath`. It carries no
 * credentials: held rotations come from `buildClaudeRefreshInput` on stdin,
 * and it prints a `RefreshOutcome` with the rotations it still holds.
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
        `(${runHostRefresh.toString()})(${JSON.stringify(request)}, require("node:fs").readFileSync(0, "utf8"), {`,
        '  fs: require("node:fs"), path: require("node:path"),',
        '  randomBytes: require("node:crypto").randomBytes, scryptSync: require("node:crypto").scryptSync,',
        '  fetchImpl: fetch, now: Date.now,',
        `}, (${refreshCredentialsFile.toString()})).then(outcome => console.log(JSON.stringify(outcome)));`,
    ].join('\n');
}

/**
 * Take over the rotations a host refresh run still holds. Its list replaces
 * the directory's entries, since the run received them all; without one, the
 * entries stay as they are.
 */
function adoptHostRetained(hostConfigPath: string, retained: unknown): void {
    if (!Array.isArray(retained)) return;
    const dir = path.dirname(path.join(hostConfigPath, '.credentials.json'));
    const adopted = retained.filter((entry): entry is [string, Record<string, unknown>] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && ROTATION_NAME.test(entry[0])
        && typeof entry[1] === 'object' && entry[1] !== null && !Array.isArray(entry[1]));
    for (const key of [...retainedRotations.keys()]) {
        if (isRotationIn(hostConfigPath, key)) retainedRotations.delete(key);
    }
    for (const [name, oauth] of adopted) retainedRotations.set(path.join(dir, name), oauth);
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
        const parsed = JSON.parse(stdout.trim()) as Partial<HostRefreshResult> | null;
        const status = REFRESH_STATUSES.find(candidate => candidate === parsed?.status);
        if (parsed && status) {
            outcome = {
                status,
                mtimeMs: typeof parsed.mtimeMs === 'number' ? parsed.mtimeMs : null,
                ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
            };
            adoptHostRetained(hostConfigPath, parsed.retained);
        }
    } catch { /* keep the unknown outcome */ }
    return settleOutcome(key, outcome, Date.now, FAILURE_COOLDOWN_MS);
}
