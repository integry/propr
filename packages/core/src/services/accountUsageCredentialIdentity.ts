import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AgentConfig } from '../agents/types.js';
import { claudeLoginFingerprint } from '../agents/credentials/claudeRunLogin.js';
import { readCredentialStoreFile } from '../agents/credentials/credentialStoreWriter.js';
import { resolveAgentTankCredentialPath } from '../config/agentConfigPaths.js';
import { getConfigStrict, saveConfig } from '../config/configStore.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { nonClaudeUsageFileLogin } from './codexUsageFormatting.js';
import { claudeUsageFile, type ClaudeUsageFile } from './accountUsageClaudeRenewal.js';
import { accountUsageTokenDigest } from './accountUsageTokenDigest.js';
import type { BundledUsageProof } from './agentTankBundledProof.js';
import { AGENT_TANK_LOGIN_FILES } from './agentTankBundledConfig.js';
import { CLAUDE_PROBE_SETTINGS, configuredClaudeProbeToken, pastedClaudeProbeToken } from './agentTankClaudeOAuthSelection.js';
import { bundledDockerAvailable } from './agentTankBundledTransport.js';
import { credentialProbePathHasIdentity } from './agentTankBundledMounts.js';
import { supportsAgentTankUsage, toAgentTankAgent } from './agentTankTypes.js';

export function usageCredentialRoot(agent: AgentConfig): string | undefined {
    try {
        const root = resolveAgentTankCredentialPath(agent.type, agent.configPath);
        return root ? path.resolve(root) : undefined;
    } catch { return undefined; }
}

function revisionKey(agent: AgentConfig, root = usageCredentialRoot(agent)): string {
    return 'agent_usage_login:' + createHash('sha256').update(JSON.stringify([agent.type, root ?? agent.id])).digest('hex');
}

/** Changes to which account a settings row measures also clear the old view. */
export function usageAccountConfigurationChanged(before: AgentConfig[], after: AgentConfig[]): boolean {
    const identities = (agents: AgentConfig[]) => agents
        .filter(agent => agent.enabled && supportsAgentTankUsage(toAgentTankAgent(agent.type)))
        .map(agent => JSON.stringify([agent.type, agent.id, agent.alias, agent.configPath, agent.runtime,
            agent.type === 'claude' ? configuredClaudeProbeToken(agent) : undefined]))
        .sort();
    return JSON.stringify(identities(before)) !== JSON.stringify(identities(after));
}

// Keep only local invalidation stamps, not credentials or derived keys. A completed
// revision must still fence a read which already took its database snapshot.
const localRevision = new Map<string, string>();
const unverifiedRevisions = new Map<string, string>();

/** Publish only after a successful operator login/credential write. A pending
 * durable revision immediately withholds this store in the originating API. */
export async function noteUsageCredentialChange(agent: AgentConfig): Promise<void> {
    if (!supportsAgentTankUsage(toAgentTankAgent(agent.type))) return;
    const key = revisionKey(agent);
    // Fail closed on this process if the file changed but the shared revision
    // could not be recorded. An actual login still succeeds independently.
    const revision = randomUUID();
    localRevision.set(key, revision);
    unverifiedRevisions.set(key, revision);
    try {
        if (!await saveConfig(key, revision)) throw new Error('Could not invalidate previous agent usage');
        if (unverifiedRevisions.get(key) === revision) unverifiedRevisions.delete(key);
    } finally {
        await getEventPublisher().publishUsageUpdate({ accountChanged: true });
    }
}

const fileMark = (stat: BigIntStats) => [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');

async function fileRevision(file: string): Promise<string | undefined> {
    try {
        const stat = await lstat(file, { bigint: true });
        if (!stat.isFile() || await realpath(file) !== file || !await credentialProbePathHasIdentity(file)) return;
        return fileMark(stat);
    } catch { return; }
}

// At the response boundary there must be no per-alias await or new digest.
function stillSameFile(file: string, expected: string | undefined): boolean {
    try {
        const stat = lstatSync(file, { bigint: true });
        return stat.isFile() && fileMark(stat) === expected && realpathSync.native(file) === file;
    } catch (error) {
        return expected === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
}

function credentialDigest(content: Buffer | undefined): string | undefined {
    return content && createHash('sha256').update(content).digest('hex');
}

interface UsageCredentialIdentity { claudeFile?: ClaudeUsageFile; scope: string; probe: string; proof?: BundledUsageProof }
interface SourceWitness {
    key: string;
    verify: () => Promise<boolean>;
    matches: (revisions: ReadonlyMap<string, string>) => boolean;
}
const sourceWitnesses = new WeakMap<UsageCredentialIdentity, SourceWitness>();
export function usageRevisionKey(identity: UsageCredentialIdentity): string | undefined {
    return sourceWitnesses.get(identity)?.key;
}
export function usageCredentialMatchesSnapshot(identity: UsageCredentialIdentity, revisions: ReadonlyMap<string, string>): boolean {
    return sourceWitnesses.get(identity)?.matches(revisions) === true;
}

function rememberSource(identity: UsageCredentialIdentity, key: string, revision: string,
    checks: { sameSource: () => Promise<boolean>; filesCurrent: () => boolean }): UsageCredentialIdentity {
    const stamp = localRevision.get(key);
    sourceWitnesses.set(identity, {
        key,
        verify: async () => await checks.sameSource() && revision === await getConfigStrict(key, '') && !unverifiedRevisions.has(key),
        matches: revisions => !unverifiedRevisions.has(key) && localRevision.get(key) === stamp
            && (revisions.get(key) ?? '') === revision && checks.filesCurrent(),
    });
    return identity;
}

/** A scan can await unrelated aliases after binding this proof. Recheck the
 * original source without another digest or putting validation data on the proof. */
export async function usageCredentialStillCurrent(identity: UsageCredentialIdentity): Promise<boolean> {
    try { return await sourceWitnesses.get(identity)?.verify() ?? false; }
    catch { return false; }
}

/** Bind to the actual subscription credential the usage probe copies. Task
 * API keys and provider config files are not authentication for this probe. */
export async function usageCredentialIdentity(agent: AgentConfig, root: string | undefined): Promise<UsageCredentialIdentity> {
    const key = revisionKey(agent, root);
    if (unverifiedRevisions.has(key)) throw new Error('Current usage login is not verified');
    const docker = bundledDockerAvailable();
    const dockerClaude = agent.type === 'claude' && docker;
    const configured = dockerClaude ? configuredClaudeProbeToken(agent) : undefined;
    if (configured) return tokenIdentity(key, 'configured', configured);

    const settings = dockerClaude && root ? await verifiedClaudeSettings(root) : undefined;
    if (settings?.token) return tokenIdentity(key, 'pasted', settings.token, settings);

    return fileIdentity(agent, root, key, { docker, dockerClaude, settings });
}

async function fileIdentity(agent: AgentConfig, root: string | undefined, key: string,
    { docker, dockerClaude, settings }: { docker: boolean; dockerClaude: boolean; settings?: Awaited<ReturnType<typeof verifiedClaudeSettings>> }) {
    const credential = AGENT_TANK_LOGIN_FILES[toAgentTankAgent(agent.type)];
    const file = credential && root && await fileRevision(path.join(root, credential));
    if (!file || !credential || !root) throw new Error('Usage credentials are not visible to ProPR');
    const revision = await getConfigStrict(key, '');
    // Preserve visible Claude history across a normal access-token rotation,
    // but do not accept even that rotation mid-flight as the original probe.
    const content = readCredentialStoreFile(root, credential);
    const digest = credentialDigest(content);
    const login = agent.type === 'claude' ? claudeLoginFingerprint(content)
        : nonClaudeUsageFileLogin(agent.type, content, digest, credentialDigest);
    if (!login || !digest || unverifiedRevisions.has(key)) throw new Error('Current usage login is not verified');
    const claudeFile = agent.type === 'claude' ? await claudeUsageFile({ root, key, revision, login, digest }) : undefined;
    const identity: UsageCredentialIdentity = { claudeFile, scope: JSON.stringify([revision, 'file', claudeFile?.canonical ?? login]), probe: JSON.stringify([revision, 'file', digest, file, settings?.file]),
        ...(docker ? { proof: { kind: 'file', digest, file: credential } } : {}) };
    return rememberSource(identity, key, revision, { sameSource: async () => {
        if (file !== await fileRevision(path.join(root, credential))) return false;
        if (!dockerClaude) return true;
        const current = await verifiedClaudeSettings(root);
        return !current.token && current.file === settings?.file;
    }, filesCurrent: () => stillSameFile(path.join(root, credential), file)
        && (!dockerClaude || stillSameFile(path.join(root, CLAUDE_PROBE_SETTINGS), settings?.file)) });
}

async function verifiedClaudeSettings(root: string): Promise<{ root: string; file?: string; token?: string }> {
    const settingsPath = path.join(root, CLAUDE_PROBE_SETTINGS);
    if (!await credentialProbePathHasIdentity(settingsPath)) throw new Error('Usage credentials are not visible to ProPR');
    const file = await fileRevision(settingsPath);
    return { root, file, token: file ? pastedClaudeProbeToken(root) : undefined };
}

async function tokenIdentity(key: string, origin: 'configured' | 'pasted', token: string,
    pasted?: { root: string; file?: string }) {
    const file = pasted?.file;
    const revision = await getConfigStrict(key, '');
    if (unverifiedRevisions.has(key)) throw new Error('Current usage login is not verified');
    const login = await accountUsageTokenDigest(token);
    const identity = rememberSource({ scope: JSON.stringify([revision, origin, login]), probe: JSON.stringify([revision, origin, login, file]),
        proof: { kind: origin, digest: login, file: CLAUDE_PROBE_SETTINGS } }, key, revision, { sameSource: async () => {
        if (!pasted) return true;
        const current = await verifiedClaudeSettings(pasted.root);
        return current.file === file && current.token === token;
    }, filesCurrent: () => !pasted || stillSameFile(path.join(pasted.root, CLAUDE_PROBE_SETTINGS), file) });
    // Reject a change during the native job for single-account callers as well.
    if (!await usageCredentialStillCurrent(identity)) throw new Error('Current usage login is not verified');
    return identity;
}
