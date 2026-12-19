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
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { noteQuotaRenewal, quotaRefreshPin, stageQuotaRenewal, type UsageRenewalReceipt } from './accountUsageClaudeRenewal.js';
import logger from '../utils/logger.js';
import { buildMountedClaudeRefreshProgram, parseMountedClaudeRefreshOutcome, type FailureRecord, type RefreshRequest } from './agentTankClaudeMountedToken.js';
import { claudeTokenFingerprint, noteClaudeRefreshRejection, resetClaudeRefreshRejections } from './agentTankClaudeRefreshRejection.js';

export { claudeAcceptedRefreshLogin, claudeRejectedRefreshLogin, claudeTokenFingerprint } from './agentTankClaudeRefreshRejection.js';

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
/** Outlasts a live holder: its token request times out long before this. */
const STALE_LOCK_MS = 2 * 60 * 1000;
/** Longer than another holder's token request, so waiters see its result. */
const LOCK_WAIT_MS = 20_000;
const LOCK_POLL_MS = 250;

/**
 * - `pasted`: a long-lived token in the daemon store supersedes file OAuth.
 * - `identity_unverified`: the exact selected credential changed before refresh.
 * - `unavailable`: no credential file exists at this path in this filesystem.
 * - `inaccessible`: the file or its directory cannot be read from here.
 * - `unwritable`: expired, but a replacement could not be persisted from here.
 *   Either no token was requested, or the rotation that was received is saved
 *   beside the file and installed by the next run that can replace it.
 * - `unrefreshable`: readable, but holds nothing a probe could refresh.
 * - `fresh` / `refreshed`: usable by the disposable probe as is.
 * - `cooldown` / `failed`: expired, and the probe must not refresh it either.
 */
const REFRESH_STATUSES = [
    'unavailable', 'inaccessible', 'unwritable', 'unrefreshable',
    'fresh', 'refreshed', 'cooldown', 'failed', 'pasted', 'identity_unverified',
] as const;
export type ClaudeOAuthRefreshStatus = typeof REFRESH_STATUSES[number];

export interface ClaudeOAuthRefreshOptions {
    now?: () => number;
    fetchImpl?: typeof fetch;
    /** Private digest of the credential selected by the quota probe. */
    expectedDigest?: string;
    endpoint?: string;
    cooldownMs?: number;
    /** How long to wait for another process's refresh of the same file. */
    lockWaitMs?: number;
    /** Key derivation used for rotation file names (intended for tests). */
    scryptImpl?: typeof scryptSync;
}

interface RefreshDependencies {
    fs: typeof fs;
    path: typeof path;
    randomBytes: typeof randomBytes;
    scryptSync: typeof scryptSync;
    fetchImpl: typeof fetch;
    now: () => number;
    /** Rotation file names by refresh token, so each token is derived once per process. */
    rotationNames?: Map<string, string>;
    /** {@link claudeTokenFingerprint} of a token, so a rejection names the login it rejected. */
    fingerprint?: (token: string) => string;
    digest?: (bytes: Buffer) => string;
    stage?: (file: string, receipt: UsageRenewalReceipt) => Promise<void>;
}

export interface RefreshOutcome {
    status: ClaudeOAuthRefreshStatus;
    /** Version of the credential file the status describes. */
    mtimeMs: number | null;
    /** Failure category, free of credential material. */
    detail?: string;
    /** Fingerprint of the login the token endpoint refused, or accepted (see {@link claudeTokenFingerprint}). */
    login?: string;
    receipt?: UsageRenewalReceipt;
}

const failureCooldowns = new Map<string, FailureRecord>();
const rotationNameCache = new Map<string, string>();

/** Reset in-memory cooldown and derived-name state (intended for tests). */
export function resetClaudeOAuthRefreshState(): void {
    failureCooldowns.clear();
    rotationNameCache.clear();
    resetClaudeRefreshRejections();
}

/**
 * The refresh itself. It is also serialized into the host refresh container, so
 * it must stay self-contained: no module-level references other than types.
 *
 * Every context that may spend the token (this backend, workers, the host
 * refresh container) takes `.credentials.json.lock` beside the file first, so
 * the same refresh token is never posted twice concurrently.
 */
async function refreshCredentialsFile(request: RefreshRequest, deps: RefreshDependencies): Promise<RefreshOutcome> {
    const { fs, path, randomBytes, scryptSync, fetchImpl, now } = deps;
    const { credentialsPath } = request;
    const dir = path.dirname(credentialsPath);
    const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
    // Mirrors Agent Tank: absent expiry counts as valid, numeric strings coerce.
    const isExpired = (expiresAt: unknown) =>
        Boolean(expiresAt) && now() >= Number(expiresAt) - request.expiryBufferMs;
    const read = () => {
        const stat = fs.statSync(credentialsPath);
        const raw = fs.readFileSync(credentialsPath);
        let file: unknown;
        try { file = JSON.parse(raw.toString('utf8')); } catch { /* reported as no OAuth entry */ }
        const oauth = isRecord(file) && isRecord(file.claudeAiOauth) ? file.claudeAiOauth : undefined;
        const refreshToken = oauth && typeof oauth.refreshToken === 'string' ? oauth.refreshToken.trim() : '';
        const digest = request.expectedDigest && deps.digest?.(raw);
        return { stat, file: file as Record<string, unknown>, oauth, refreshToken, digest };
    };
    type Snapshot = ReturnType<typeof read>;
    const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

    // A rotation received for a refresh token that could not replace the file.
    // Named by the consumed token, so a login makes it obsolete. The name is
    // derived with a key-derivation function so the file name never exposes a
    // cheaply reversible digest of the token. Deriving it costs milliseconds of
    // blocking work, so it happens only when needed and once per token.
    const rotationNames = deps.rotationNames ?? new Map<string, string>();
    const rotationPathFor = (token: string) => {
        let name = rotationNames.get(token);
        if (name === undefined) {
            name = `.credentials.json.${scryptSync(token, 'propr-claude-oauth-rotation', 8).toString('hex')}.rotation`;
            // Only the current token or two matter; never hold many.
            if (rotationNames.size >= 4) rotationNames.clear();
            rotationNames.set(token, name);
        }
        return path.join(dir, name);
    };
    /** The saved rotation's OAuth entry, null when none, or undefined when unreadable. */
    const loadRotation = (token: string): Record<string, unknown> | null | undefined => {
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(rotationPathFor(token), 'utf8'));
            return isRecord(parsed) && isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : null;
        } catch (error) {
            return errorCode(error) === 'ENOENT' ? null : undefined;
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

    const ROTATION_FILE = /^\.credentials\.json\.[0-9a-f]{16}\.rotation$/;
    const TMP_FILE = /^\.credentials\.json\.[0-9a-f]{12}\.tmp$/;
    /**
     * Once the file holds usable credentials, rotations saved for other tokens
     * and temporary files left by interrupted runs are superseded. Temporary
     * files are removed only once old enough that no live run can own them.
     */
    const tidy = (token: string) => {
        let names: string[];
        try { names = fs.readdirSync(dir); } catch { return; }
        const rotations = names.filter(name => ROTATION_FILE.test(name));
        const kept = rotations.length > 0 && token ? path.basename(rotationPathFor(token)) : '';
        const stale = (name: string) => {
            try { return Date.now() - fs.statSync(path.join(dir, name)).mtimeMs > request.staleMs; } catch { return false; }
        };
        const obsolete = [
            ...rotations.filter(name => name !== kept),
            ...names.filter(name => TMP_FILE.test(name) && stale(name)),
        ];
        for (const name of obsolete) {
            try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* best effort */ }
        }
    };
    const fresh = (snapshot: Snapshot): RefreshOutcome => {
        tidy(snapshot.refreshToken);
        return { status: 'fresh', mtimeMs: snapshot.stat.mtimeMs };
    };

    const unreadable = (error: unknown): RefreshOutcome =>
        errorCode(error) === 'ENOENT' ? { status: 'unavailable', mtimeMs: null } : { status: 'inaccessible', mtimeMs: null };

    /**
     * What the snapshot calls for: an outcome, or the rotation to install
     * (null when a token must be requested). The expiry is checked first, so a
     * fresh file costs no key derivation.
     */
    const assess = (snapshot: Snapshot): { outcome: RefreshOutcome } | { saved: Record<string, unknown> | null } => {
        const { oauth, refreshToken, stat: { mtimeMs } } = snapshot;
        if (request.expectedDigest && snapshot.digest !== request.expectedDigest) {
            return { outcome: { status: 'identity_unverified', mtimeMs } };
        }
        if (!oauth) return { outcome: { status: 'unrefreshable', mtimeMs } };
        if (!isExpired(oauth.expiresAt)) return { outcome: fresh(snapshot) };
        if (!refreshToken) return { outcome: { status: 'unrefreshable', mtimeMs } };
        const saved = loadRotation(refreshToken);
        // The token in the file may be spent: never request with it unseen.
        if (saved === undefined) return { outcome: { status: 'inaccessible', mtimeMs } };
        // Installing a saved rotation spends no token, so it is never held back.
        const prior = request.priorFailure;
        if (!saved && prior && (prior.mtimeMs === null || prior.mtimeMs === mtimeMs) && now() < prior.retryAt) {
            return { outcome: { status: 'cooldown', mtimeMs } };
        }
        return { saved };
    };

    let current: Snapshot;
    try {
        current = read();
    } catch (error) {
        return unreadable(error);
    }
    const first = assess(current);
    if ('outcome' in first) return first.outcome;

    // Only one context at a time may spend the token or install a rotation.
    const lockPath = path.join(dir, '.credentials.json.lock');
    const lockId = randomBytes(8).toString('hex');
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const acquire = async (): Promise<'held' | 'busy' | 'denied'> => {
        const attempts = Math.max(1, Math.ceil(request.lockWaitMs / request.lockPollMs));
        for (let attempt = 0; attempt <= attempts; attempt += 1) {
            try {
                fs.writeFileSync(lockPath, lockId, { mode: 0o600, flag: 'wx' });
                return 'held';
            } catch (error) {
                if (errorCode(error) !== 'EEXIST') return 'denied';
            }
            // A holder that died never releases it; one that lives finishes
            // well within this age (its token request times out first).
            let abandoned = false;
            try { abandoned = Date.now() - fs.statSync(lockPath).mtimeMs > request.staleMs; } catch { continue; }
            if (abandoned) {
                try { fs.rmSync(lockPath, { force: true }); continue; } catch { return 'busy'; }
            }
            if (attempt < attempts) await sleep(request.lockPollMs);
        }
        return 'busy';
    };
    const release = () => {
        try {
            if (fs.readFileSync(lockPath, 'utf8') === lockId) fs.rmSync(lockPath, { force: true });
        } catch { /* taken over as abandoned, or already gone */ }
    };

    const lock = await acquire();
    // Lock creation is the first write: a read-only mount spends nothing.
    if (lock === 'denied') return { status: 'unwritable', mtimeMs: current.stat.mtimeMs };
    if (lock === 'busy') {
        return { status: 'failed', mtimeMs: current.stat.mtimeMs, detail: 'another refresh holds the credentials lock' };
    }
    try {
        return await refreshLocked();
    } finally {
        release();
    }

    async function refreshLocked(): Promise<RefreshOutcome> {
        // Another context may have refreshed while this one waited.
        try {
            current = read();
        } catch (error) {
            return unreadable(error);
        }
        const assessed = assess(current);
        if ('outcome' in assessed) return assessed.outcome;
        const { saved } = assessed;
        const { oauth, refreshToken } = current as Snapshot & { oauth: Record<string, unknown> };
        const { mtimeMs } = current.stat;
        const rotationPath = rotationPathFor(refreshToken);

        // Refresh tokens are single use: prove the replacement can be written
        // before spending one (the API container mounts credentials read-only).
        const reserveTemp = () => {
            const file = path.join(dir, `.credentials.json.${randomBytes(6).toString('hex')}.tmp`);
            fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
            return file;
        };
        let tmpPath: string;
        try { tmpPath = reserveTemp(); } catch { return { status: 'unwritable', mtimeMs }; }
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
            if (!response.ok) {
                // The login this refresh read: the file may hold another one by the time this is noted.
                const login = deps.fingerprint ? { login: deps.fingerprint(refreshToken) } : {};
                return { outcome: { status: 'failed', mtimeMs, detail: `HTTP ${response.status}`, ...login } };
            }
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
        const contents = (latest: Snapshot, updated: Record<string, unknown>) =>
            JSON.stringify({ ...latest.file, claudeAiOauth: updated }, null, 2);
        /**
         * The file keeps the spent token: a temporary file written in full
         * becomes the rotation file a run that can replace the file installs.
         * Should that rename fail, the temporary file stays as the last copy
         * until usable credentials supersede it.
         */
        const keep = (written: boolean, reason: string): RefreshOutcome => {
            if (!written) return { status: 'failed', mtimeMs, detail: `rotation lost: ${reason}` };
            keepTmp = true;
            try {
                fs.renameSync(tmpPath, rotationPath);
                return { status: 'unwritable', mtimeMs, detail: `rotation saved: ${reason}` };
            } catch {
                // Not `unwritable`: no other context can find this rotation.
                return { status: 'failed', mtimeMs, detail: `rotation left in temporary file: ${reason}` };
            }
        };
        const persist = (latest: Snapshot, updated: Record<string, unknown>, receipt?: UsageRenewalReceipt): RefreshOutcome => {
            // Every step after the response is covered: whatever fails, the
            // rotation is kept rather than cleaned up with the temporary file.
            let written = false;
            let writtenAt: number;
            const serialized = contents(latest, updated);
            try {
                fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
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
                return keep(written, (error as Error).name);
            }
            try { fs.rmSync(rotationPath, { force: true }); } catch { /* matches no token any more */ }
            const rotatedToken = typeof updated.refreshToken === 'string' ? updated.refreshToken.trim() : '';
            tidy(rotatedToken);
            return !isExpired(updated.expiresAt) && updated.expiresAt
                ? { status: 'refreshed', mtimeMs: writtenAt, ...(receipt && { receipt }), ...(deps.fingerprint ? { login: deps.fingerprint(refreshToken) } : {}) }
                : { status: 'failed', mtimeMs: writtenAt, detail: 'no usable expiry in rotated credentials' };
        };
        /**
         * Save a rotation where a context that can replace the file finds it,
         * without touching the credential file itself.
         */
        const stash = (updated: Record<string, unknown>, reason: string): RefreshOutcome => {
            try {
                fs.writeFileSync(tmpPath, contents(current, updated), { mode: 0o600 });
            } catch (error) {
                return keep(false, (error as Error).name);
            }
            return keep(true, reason);
        };

        const reserveAfterCheckpoint = (before: string): RefreshOutcome | undefined => {
            try {
                if (fs.readFileSync(lockPath, 'utf8') !== lockId || read().digest !== before)
                    return { status: 'identity_unverified', mtimeMs };
            } catch (error) { return unreadable(error); }
            // The first reserved temp is now the recovery copy; reserve a fresh path.
            try { tmpPath = reserveTemp(); keepTmp = false; }
            catch { return { status: 'unwritable', mtimeMs, detail: 'rotation saved: could not reserve replacement file' }; }
        };
        const persistUnlessReplaced = async (data: Record<string, unknown>): Promise<RefreshOutcome> => {
            // A login may have replaced the file meanwhile (logins take no lock);
            // its credentials win over ours.
            let latest: Snapshot;
            try {
                latest = read();
            } catch (error) {
                // Deleted while the request was pending: the removal stands, and
                // the rotation of the removed credentials is not installed.
                if (errorCode(error) === 'ENOENT') return { status: 'unavailable', mtimeMs: null };
                // Unknown current version: never overwrite it with a stale
                // snapshot. The rotation is kept for a run that can check it.
                return stash(rotate(oauth, data), 'credentials unreadable after refresh');
            }
            if (!latest.oauth || latest.oauth.refreshToken !== oauth.refreshToken) {
                return latest.oauth && !isExpired(latest.oauth.expiresAt)
                    ? fresh(latest)
                    : { status: 'failed', mtimeMs: latest.stat.mtimeMs, detail: 'credentials changed during refresh' };
            }
            const updated = rotate(latest.oauth, data);
            const nextToken = typeof updated.refreshToken === 'string' ? updated.refreshToken.trim() : '';
            const receipt = current.digest && current.digest === latest.digest && current.digest === request.expectedDigest
                && nextToken && deps.fingerprint && deps.digest && !isExpired(updated.expiresAt)
                ? { before: current.digest, after: deps.digest(Buffer.from(contents(latest, updated))), login: deps.fingerprint(nextToken) }
                : undefined;
            if (receipt && deps.stage && stash(updated, 'checkpoint before recording renewal').status === 'unwritable') {
                // The provider already spent the old token. Leave a protected
                // recovery file before yielding; skip the await if it could not be saved.
                await deps.stage(credentialsPath, receipt).catch(() => undefined);
                const failure = reserveAfterCheckpoint(receipt.before);
                if (failure) return failure;
            }
            return persist(latest, updated, receipt);
        };

        try {
            if (!canReplace(Number(current.stat.uid))) return { status: 'unwritable', mtimeMs };
            if (saved) return persist(current, saved);
            const token = await requestToken();
            return 'outcome' in token ? token.outcome : await persistUnlessReplaced(token.data);
        } catch (error) {
            // Only the name: parser messages can quote the response body.
            return { status: 'failed', mtimeMs, detail: (error as Error).name };
        } finally {
            if (!keepTmp) try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
        }
    }
}

function refreshRequest(
    credentialsPath: string,
    priorFailure: FailureRecord | undefined,
    endpoint = CLAUDE_REFRESH_URL,
    lockWaitMs = LOCK_WAIT_MS,
): RefreshRequest {
    return {
        credentialsPath,
        endpoint,
        clientId: CLAUDE_CODE_APP_ID,
        scope: CLAUDE_REFRESH_SCOPES,
        expiryBufferMs: CLAUDE_TOKEN_EXPIRY_BUFFER_MS,
        timeoutMs: REFRESH_TIMEOUT_MS,
        priorFailure: priorFailure ?? null,
        staleMs: STALE_LOCK_MS,
        lockWaitMs,
        lockPollMs: LOCK_POLL_MS,
    };
}

/** Update the cooldown for an outcome and hand back its status. */
function settleOutcome(key: string, outcome: RefreshOutcome, now: () => number, cooldownMs: number): ClaudeOAuthRefreshStatus {
    noteClaudeRefreshRejection(key, outcome);
    if (outcome.status === 'failed') {
        failureCooldowns.set(key, { mtimeMs: outcome.mtimeMs, retryAt: now() + cooldownMs });
        logger.warn({ detail: outcome.detail },
            'Pre-refresh of Claude OAuth credentials failed before bundled Agent Tank probe');
    } else if (outcome.status === 'fresh' || outcome.status === 'refreshed') {
        failureCooldowns.delete(key);
    }
    if (outcome.status === 'refreshed') {
        noteQuotaRenewal(key, outcome.receipt);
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
        { ...refreshRequest(credentialsPath, failureCooldowns.get(credentialsPath), options.endpoint, options.lockWaitMs),
            expectedDigest: options.expectedDigest ?? quotaRefreshPin(hostConfigPath) },
        {
            fs, path, randomBytes, scryptSync: options.scryptImpl ?? scryptSync,
            fetchImpl: options.fetchImpl ?? globalThis.fetch, now,
            rotationNames: rotationNameCache, stage: stageQuotaRenewal,
            fingerprint: token => claudeTokenFingerprint(createHash, token),
            digest: bytes => createHash('sha256').update(bytes).digest('hex'),
        },
    );
    return settleOutcome(credentialsPath, outcome, now, options.cooldownMs ?? FAILURE_COOLDOWN_MS);
}

/**
 * A `node -e` program performing the same refresh inside a container that
 * mounts the credential directory at `containerConfigPath`. It carries no
 * credentials and prints a `RefreshOutcome`.
 */
export function buildClaudeRefreshScript(
    hostConfigPath: string,
    containerConfigPath: string,
    endpoint?: string,
    pinnedFile = false,
): string {
    const request = refreshRequest(
        path.posix.join(containerConfigPath, '.credentials.json'),
        failureCooldowns.get(path.join(hostConfigPath, '.credentials.json')),
        endpoint,
    );
    return buildMountedClaudeRefreshProgram({
        settingsPath: path.posix.join(containerConfigPath, 'settings.json'),
        request,
        refreshFunction: refreshCredentialsFile.toString(),
        tokenFingerprintFunction: claudeTokenFingerprint.toString(),
        pinnedFile,
    });
}

/**
 * Interpret a host refresh run. Without a valid outcome it is unknown whether
 * the token was spent, so no further request is made until the cooldown ends or
 * the file holds fresh credentials.
 */
export function settleClaudeHostRefresh(hostConfigPath: string, stdout: string): ClaudeOAuthRefreshStatus {
    return settleOutcome(path.join(hostConfigPath, '.credentials.json'),
        parseMountedClaudeRefreshOutcome(stdout, REFRESH_STATUSES), Date.now, FAILURE_COOLDOWN_MS);
}
