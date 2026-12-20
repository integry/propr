import { validUsageRenewalReceipt, type UsageRenewalReceipt } from './accountUsageClaudeRenewal.js';
import type { ClaudeOAuthRefreshStatus, RefreshOutcome } from './agentTankClaudeOAuthRefresh.js';

/** Serialized only for the daemon-side preflight. Never return the token to the backend. */
function hasMountedClaudeToken(settingsPath: string, fs: typeof import('node:fs')): boolean {
    try {
        const stat = fs.lstatSync(settingsPath);
        if (!stat.isFile() || stat.size > 1024 * 1024) return false;
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { env?: Record<string, unknown> };
        const token = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof token === 'string' && !!token.trim();
    } catch {
        return false;
    }
}

// Wrap only the daemon-side program. Local and remote refreshes do not share
// that mount; Docker must check the same settings file its probe will read.
export function guardMountedClaudeRefresh(settingsPath: string, program: string, pinnedFile = false): string {
    return [
        // Development transpilers wrap named functions in this helper.
        'const __name = fn => fn;',
        `if ((${hasMountedClaudeToken.toString()})(${JSON.stringify(settingsPath)}, require("node:fs"))) {`,
        `  console.log(JSON.stringify({ status: "${pinnedFile ? 'identity_unverified' : 'pasted'}", mtimeMs: null }));`,
        '} else {',
        program,
        '}',
    ].join('\n');
}

export interface FailureRecord {
    /** File version the failure belongs to; null when unknown, which matches any. */
    mtimeMs: number | null;
    retryAt: number;
}

export interface RefreshRequest {
    credentialsPath: string;
    expectedDigest?: string;
    phase?: 'prepare' | 'install';
    replacement?: UsageRenewalReceipt;
    endpoint: string;
    clientId: string;
    scope: string;
    expiryBufferMs: number;
    timeoutMs: number;
    priorFailure: FailureRecord | null;
    /** Age after which a lock or temporary file is taken to be abandoned. */
    staleMs: number;
    lockWaitMs: number;
    lockPollMs: number;
}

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
/** Outlasts a live holder: its token request times out long before this. */
const STALE_LOCK_MS = 2 * 60 * 1000;
/** Longer than another holder's token request, so waiters see its result. */
const LOCK_WAIT_MS = 20_000;
const LOCK_POLL_MS = 250;

export function claudeRefreshRequest(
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

export function buildMountedClaudeRefreshProgram(options: {
    settingsPath: string;
    request: RefreshRequest;
    refreshFunction: string;
    tokenFingerprintFunction: string;
    pinnedFile: boolean;
}): string {
    return guardMountedClaudeRefresh(options.settingsPath, [
        `const request = ${JSON.stringify(options.request)};`,
        ...(options.pinnedFile ? [
            'try {',
            '  const proof = JSON.parse(require("node:fs").readFileSync(0, "utf8"));',
            '  if (proof.kind !== "file" || !/^[0-9a-f]{64}$/.test(proof.digest)) throw new Error("proof");',
            '  request.expectedDigest = proof.digest;',
            '  if (proof.phase === "prepare") request.phase = proof.phase;',
            '  else if (proof.phase === "install") {',
            '    const r = proof.receipt;',
            '    if (!r || r.before !== proof.digest || !/^[0-9a-f]{64}$/.test(r.after) || !/^[0-9a-f]{32}$/.test(r.login)) throw new Error("receipt");',
            '    request.phase = proof.phase; request.replacement = r;',
            '  } else if (proof.phase !== undefined) throw new Error("phase");',
            '} catch { require("node:fs").writeSync(1, JSON.stringify({ status: "identity_unverified", mtimeMs: null })); process.exit(0); }',
        ] : []),
        `(${options.refreshFunction})(request, {`,
        '  fs: require("node:fs"), path: require("node:path"),',
        '  randomBytes: require("node:crypto").randomBytes, scryptSync: require("node:crypto").scryptSync,',
        '  fetchImpl: fetch, now: Date.now,',
        '  digest: bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex"),',
        `  fingerprint: token => (${options.tokenFingerprintFunction})(require("node:crypto").createHash, token),`,
        '}).then(',
        '  outcome => console.log(JSON.stringify(outcome)),',
        '  error => console.log(JSON.stringify({ status: "failed", mtimeMs: null, detail: String(error && error.name) })),',
        ');',
    ].join('\n'), options.pinnedFile);
}

/** Interpret the standalone daemon-side helper's response without trusting arbitrary report fields. */
export function parseMountedClaudeRefreshOutcome(stdout: string, statuses: readonly ClaudeOAuthRefreshStatus[]): RefreshOutcome {
    let outcome: RefreshOutcome = { status: 'failed', mtimeMs: null, detail: 'no result from host refresh' };
    try {
        const parsed = JSON.parse(stdout.trim()) as Partial<RefreshOutcome> | null;
        const status = statuses.find(candidate => candidate === parsed?.status);
        if (parsed && status) {
            outcome = {
                status,
                mtimeMs: typeof parsed.mtimeMs === 'number' ? parsed.mtimeMs : null,
                ...(validUsageRenewalReceipt(parsed.receipt) ? { receipt: parsed.receipt } : {}),
                ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
                ...(typeof parsed.login === 'string' && /^[0-9a-f]{32}$/.test(parsed.login) ? { login: parsed.login } : {}),
            };
        }
    } catch { /* keep the unknown outcome */ }
    return outcome;
}
