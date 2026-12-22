import { inheritUsageReadGuard } from './accountUsageReadGuard.js';
/**
 * Provider logins that need an operator: a run refreshed (and so rotated) a
 * provider's OAuth tokens, but the refreshed copy could not be written back to
 * the canonical store. The stored refresh token is then dead, and every later
 * run of that login fails with "OAuth session expired" until the copy is
 * recovered or someone logs in again. Recorded by the worker, shown by Agent
 * Tank on the provider, in every process (Redis when configured).
 *
 * An issue resolves itself once the canonical token file changes (a recovery,
 * a write-back or a new login replaced the dead token), or after a day.
 */
import path from 'node:path';
import { bindAccountUsageIdentity, localUsageCredentialRoot } from './accountUsageIdentity.js';
import { createHash } from 'node:crypto';
import logger from '../utils/logger.js';
import { failFastRedisConfig, withFailFastRedis } from '../utils/failFastRedis.js';
import { readRegularFileInside } from '../agents/credentials/broker.js';
import type { AgentStatusResponse } from './agentTankTypes.js';

export interface CredentialRecoveryIssue {
    /** ProPR provider name (`claude`, `codex`, ...). */
    provider: string;
    /** Where the refreshed credentials still are, e.g. `Fly app agents, Machine 1234, /home/node/.claude`. */
    location: string;
    /** Why they were not written back. */
    reason: string;
    taskId?: string;
    /** Canonical store and the sha256 of each token file when the write-back failed: a different file resolves the issue. */
    canonicalRoot: string;
    canonical: Record<string, string | null>;
    recordedAt: number;
}

const REDIS_KEY = 'propr:credential-recovery:issues';
const MAX_AGE_MS = 24 * 60 * 60_000;
const local = new Map<string, CredentialRecoveryIssue>();

export interface CredentialRecoveryIssueStore {
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    all(): Promise<Record<string, string>>;
}

function redisStore(): CredentialRecoveryIssueStore | undefined {
    const config = failFastRedisConfig();
    if (!config) return;
    const label = 'Credential recovery issues';
    return {
        set: (key, value) => withFailFastRedis(config, label, async client => {
            await client.hset(REDIS_KEY, key, value);
            await client.pexpire(REDIS_KEY, MAX_AGE_MS);
        }),
        delete: key => withFailFastRedis(config, label, async client => { await client.hdel(REDIS_KEY, key); }),
        all: () => withFailFastRedis(config, label, client => client.hgetall(REDIS_KEY)),
    };
}

let store: CredentialRecoveryIssueStore | null | undefined;
const issueStore = () => (store === undefined ? (store = redisStore() ?? null) : store) ?? undefined;

/** Test hook: replaces the shared store (`null`: this process only). */
export function setCredentialRecoveryIssueStore(next: CredentialRecoveryIssueStore | null | undefined): void {
    store = next;
    local.clear();
}

/** sha256 of each file of `canonicalRoot` now; `null` for a missing one. */
export function canonicalCredentialHashes(canonicalRoot: string, files: readonly string[]): Record<string, string | null> {
    return Object.fromEntries(files.map(file => {
        let read: ReturnType<typeof readRegularFileInside>;
        try { read = readRegularFileInside(canonicalRoot, file, 1024 * 1024); } catch { read = undefined; }
        return [file, read && read !== 'oversized' ? createHash('sha256').update(read.content).digest('hex') : null];
    }));
}

export async function recordCredentialRecoveryIssue(key: string, issue: Omit<CredentialRecoveryIssue, 'recordedAt'>): Promise<void> {
    const value: CredentialRecoveryIssue = { ...issue, recordedAt: Date.now() };
    local.set(key, value);
    await issueStore()?.set(key, JSON.stringify(value)).catch(error => {
        logger.warn({ error: (error as Error).message }, 'Could not share a credential recovery issue');
    });
}

export async function clearCredentialRecoveryIssue(key: string): Promise<void> {
    local.delete(key);
    await issueStore()?.delete(key).catch(() => {});
}

function parse(value: string): CredentialRecoveryIssue | undefined {
    try {
        const issue = JSON.parse(value) as CredentialRecoveryIssue;
        return typeof issue?.provider === 'string' && typeof issue.reason === 'string' && typeof issue.canonicalRoot === 'string'
            && typeof issue.recordedAt === 'number' && issue.canonical && typeof issue.canonical === 'object' ? issue : undefined;
    } catch { return undefined; }
}

/** Unresolved issues, by key: the canonical token is still the one the failed write-back left. */
export async function listCredentialRecoveryIssues(now = Date.now()): Promise<Record<string, CredentialRecoveryIssue>> {
    const issues = new Map(local);
    const shared = await issueStore()?.all().catch(() => undefined);
    for (const [key, value] of Object.entries(shared ?? {})) {
        const issue = parse(value);
        if (issue) issues.set(key, issue);
    }
    const open: Record<string, CredentialRecoveryIssue> = {};
    for (const [key, issue] of issues) {
        const current = canonicalCredentialHashes(issue.canonicalRoot, Object.keys(issue.canonical));
        const unchanged = Object.entries(issue.canonical).every(([file, hash]) => current[file] === hash);
        if (now - issue.recordedAt < MAX_AGE_MS && unchanged) open[key] = issue;
        else void clearCredentialRecoveryIssue(key);
    }
    return open;
}

export const credentialRecoveryMessage = (issue: CredentialRecoveryIssue) =>
    `Credentials need recovery: a run refreshed the ${issue.provider} login but its new token was not written back (${issue.reason}). `
    + `Recover it from ${issue.location}, or log in again; until then ${issue.provider} runs fail to authenticate.`;

/** Agent Tank statuses with each provider's open credential recovery issue as its error. */
export async function withCredentialRecoveryIssues(agents: Record<string, AgentStatusResponse>): Promise<Record<string, AgentStatusResponse>> {
    const issues = Object.values(await listCredentialRecoveryIssues().catch(() => ({})));
    if (!issues.length) return agents;
    const marked = { ...agents };
    const scoped = Object.values(agents).some(status => status.accountProvider);
    for (const issue of issues) {
        if (scoped) {
            for (const [alias, status] of Object.entries(marked)) {
                if (status.identityUnverified) continue;
                const root = localUsageCredentialRoot(status);
                const scope = (status as AgentStatusResponse & {accountScope?: string}).accountScope;
                if (scope && root === path.resolve(issue.canonicalRoot) && status.accountProvider === issue.provider) {
                    marked[alias] = inheritUsageReadGuard(status, bindAccountUsageIdentity({ ...status, error: credentialRecoveryMessage(issue) }, scope, root));
                }
            }
            continue;
        }
        const status = marked[issue.provider] ?? { name: issue.provider, usage: {} };
        marked[issue.provider] = { ...status, error: credentialRecoveryMessage(issue) };
    }
    return marked;
}
