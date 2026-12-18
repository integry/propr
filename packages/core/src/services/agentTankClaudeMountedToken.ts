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
