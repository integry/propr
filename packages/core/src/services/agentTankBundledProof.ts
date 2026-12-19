import { AGENT_TANK_AGY_ONBOARDING, AGENT_TANK_CLAUDE_PROFILE_KEYS } from './agentTankBundledConfig.js';

/** Probe-only pin. It crosses the Docker boundary on stdin; no bytes or
 * fingerprints are written to task output, environment, or command arguments. */
export interface BundledUsageProof {
    kind: 'configured' | 'pasted' | 'file';
    digest: string;
    file: string;
}

export const UNVERIFIED_DOCKER_USAGE = 'PROPR_AGENT_TANK_IDENTITY_UNVERIFIED';

type ProbeFileIO = {
    read(relative: string): Buffer | undefined;
    write(relative: string, value: string | Buffer): void;
};
type ProbeSnapshotRuntime = {
    fs: typeof import('node:fs');
    path: typeof import('node:path');
    createHash: typeof import('node:crypto').createHash;
    scryptSync: typeof import('node:crypto').scryptSync;
};

/** Shared by the async API path and the standalone probe bootstrap. */
export function usageTokenDigestInput(token: string): [string, string, number] {
    return [token, 'propr-usage-probe-token', 32];
}

/** Fingerprint of a Claude OAuth token for probe identity and proof. Uses a
 * memory-hard KDF rather than a fast digest because the input is a bearer
 * secret. Self-contained, as it is also serialized into the probe bootstrap. */
export function usageTokenDigest(scrypt: typeof import('node:crypto').scryptSync, token: string): string {
    return scrypt(...usageTokenDigestInput(token)).toString('hex');
}

function readBoundUsageFile(root: string, relative: string, { fs, path }: ProbeSnapshotRuntime): Buffer | undefined {
    let fd: number | undefined;
    try {
        fd = fs.openSync(path.join(root, relative), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
        const bytes = fs.readFileSync(fd);
        return bytes.length <= 1024 * 1024 ? bytes : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}

function boundClaudeSettingsToken(io: ProbeFileIO): string | undefined {
    try {
        const settings = io.read('settings.json');
        const value = settings && JSON.parse(settings.toString()).env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof value === 'string' ? value.trim() || undefined : undefined;
    } catch { return undefined; }
}

function verifyAndStageLogin(proof: BundledUsageProof, selected: { provider: string; explicit?: string }, io: ProbeFileIO,
    { sha, tokenDigest }: { sha: (value: string | Buffer) => string; tokenDigest: (token: string) => string }): void {
    const { provider, explicit } = selected;
    if (proof.kind === 'configured') {
        if (provider !== 'claude' || !explicit || tokenDigest(explicit) !== proof.digest) throw new Error('credential');
        return;
    }
    if (proof.kind === 'pasted') {
        if (provider !== 'claude') throw new Error('provider');
        const token = explicit || boundClaudeSettingsToken(io);
        if (!token || tokenDigest(token) !== proof.digest) throw new Error('credential');
        // When the native gate already forwarded the selected token, the
        // image uses that exact environment input rather than a settings file.
        if (!explicit) io.write('settings.json', JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }));
        return;
    }
    if (proof.kind !== 'file') throw new Error('kind');
    if (provider === 'claude' && (explicit || boundClaudeSettingsToken(io))) throw new Error('selection');
    const content = io.read(proof.file);
    if (!content || sha(content) !== proof.digest) throw new Error('credential');
    io.write(proof.file, content);
}

function stageDisplayContext(provider: string, onboardingPath: string, claudeProfileKeys: string[], io: ProbeFileIO): void {
    if (provider === 'agy') {
        const onboarding = io.read(onboardingPath);
        if (onboarding) io.write(onboardingPath, onboarding);
    }
    if (provider === 'claude') {
        try {
            const profile = io.read('.claude.json');
            if (profile) {
                const state = JSON.parse(profile.toString());
                const allowed = Object.fromEntries(claudeProfileKeys.filter(key => key in state).map(key => [key, state[key]]));
                io.write('.claude.json', JSON.stringify(allowed));
            }
        } catch { /* Optional display/onboarding state cannot authenticate a probe. */ }
    }
}

/** Serialized into a trusted bootstrap. Verify and stage exactly the same bytes
 * rather than re-reading a host bind which may have changed since inspection. */
function stageVerifiedUsageInputs(configFile: string, onboardingPath: string, claudeProfileKeys: string[],
    runtime: ProbeSnapshotRuntime) {
    const { fs, path, createHash, scryptSync } = runtime;
    const proof = JSON.parse(fs.readFileSync(0, 'utf8')) as BundledUsageProof;
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (config.agents.length !== 1 || !/^[0-9a-f]{64}$/.test(proof.digest)) throw new Error('proof');
    const agent = config.agents[0];
    const root = fs.mkdtempSync(path.join(path.dirname(configFile), 'verified-'));
    const file = proof.file;
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(file) || file.split('/').some(part => part === '.' || part === '..')) throw new Error('path');
    const io: ProbeFileIO = {
        read: relative => readBoundUsageFile(agent.configPath, relative, runtime),
        write: (relative, value) => {
            const destination = path.join(root, relative);
            fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
            fs.writeFileSync(destination, value, { mode: 0o600 });
        },
    };
    verifyAndStageLogin(proof, { provider: agent.provider, explicit: process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() }, io,
        { sha: value => createHash('sha256').update(value).digest('hex'), tokenDigest: token => usageTokenDigest(scryptSync, token) });
    stageDisplayContext(agent.provider, onboardingPath, claudeProfileKeys, io);
    agent.configPath = root;
    fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
}

export function isUsageProofMismatch(proof: BundledUsageProof | undefined, exitCode: number | null, stderr: string): boolean {
    return !!proof && exitCode === 78 && stderr.trim().split('\n').includes(UNVERIFIED_DOCKER_USAGE);
}

/** Self-contained command for existing images; only uses their standard Node
 * installation and hands the existing image wrapper a private verified copy. */
export function verifiedCredentialBootstrap(): string {
    return [
        'const __name = fn => fn;',
        ...[usageTokenDigestInput, usageTokenDigest, readBoundUsageFile, boundClaudeSettingsToken, verifyAndStageLogin, stageDisplayContext].map(fn => fn.toString()),
        'try {',
        `  (${stageVerifiedUsageInputs.toString()})(process.argv[1], ${JSON.stringify(AGENT_TANK_AGY_ONBOARDING.path)}, ${JSON.stringify(AGENT_TANK_CLAUDE_PROFILE_KEYS)},`,
        "    { fs: require('node:fs'), path: require('node:path'), createHash: require('node:crypto').createHash, scryptSync: require('node:crypto').scryptSync });",
        `} catch { console.error('${UNVERIFIED_DOCKER_USAGE}'); process.exit(78); }`,
    ].join('\n');
}
