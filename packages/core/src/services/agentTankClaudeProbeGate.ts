/**
 * Which accounts a bundled Agent Tank Docker run probes. Claude needs either a
 * long-lived `CLAUDE_CODE_OAUTH_TOKEN` (no OAuth refresh) or OAuth credentials
 * refreshed in the host store first, and is skipped during the cooldown after
 * Anthropic's usage endpoint answers HTTP 429.
 */
import { randomBytes } from 'node:crypto';
import { usageAccount } from './accountUsageLedger.js';
import { classifyUsageFailure } from './accountUsageFailure.js';
import logger from '../utils/logger.js';
import { executeDockerCommand } from '../claude/docker/dockerExecutor.js';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../agents/credentials/broker.js';
import {
    buildClaudeRefreshScript,
    ensureFreshClaudeCredentials,
    settleClaudeHostRefresh,
    type ClaudeOAuthRefreshStatus,
} from './agentTankClaudeOAuthRefresh.js';
import { noteClaudeProbeRefresh, stageClaudeProbeLogin, type ClaudeProbeLogin } from './agentTankClaudeLoginOutcome.js';
import { isUsableAgentTankStatus, type AgentStatusResponse } from './agentTankTypes.js';
import { backendSharesHostFilesystem, mountField } from './agentTankBundledMounts.js';
import { CLAUDE_CREDENTIALS_UNUSABLE_ISSUE, PROBEABLE_CLAUDE_STATUSES } from './agentTankBundledRemote.js';
import type { BundledCredentialSource } from './agentTankBundledSources.js';

// Aggregate probes run outside the SQL ledger. Never use a provider-wide cooldown:
// each configured account has its own credential store and Retry-After.
const cooldowns = new Map<string, { started: number; until: number }>();
function cooldownKey({ entry, agent, hostPath }: BundledCredentialSource): string {
    return usageAccount(entry.alias, entry.provider, [agent.id, agent.configPath, hostPath, Array.isArray(agent.runtime) ? JSON.stringify(agent.runtime) : agent.runtime ?? 'docker']).scope;
}

function readPastedClaudeOAuthToken(hostPath: string): string | undefined {
    if (!backendSharesHostFilesystem()) return undefined;
    try {
        const file = readRegularFileInside(hostPath, 'settings.json', MAX_RETURNED_CREDENTIAL_BYTES);
        if (!file || file === 'oversized') return undefined;
        const parsed = JSON.parse(file.content.toString('utf8')) as { env?: Record<string, unknown> };
        const token = parsed?.env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof token === 'string' && token.trim() ? token.trim() : undefined;
    } catch {
        return undefined;
    }
}

/** The account's long-lived Claude token, from its env vars or a pasted `settings.json`. */
function resolveClaudeOAuthToken(source: BundledCredentialSource): string | undefined {
    return source.agent.envVars?.CLAUDE_CODE_OAUTH_TOKEN?.trim() || readPastedClaudeOAuthToken(source.hostPath);
}

export function recordClaudeRateLimitCooldown(source: BundledCredentialSource | undefined, status: AgentStatusResponse | undefined): void {
    if (!source || !status) return;
    const key = cooldownKey(source);
    if (isUsableAgentTankStatus(status)) {
        cooldowns.delete(key);
        return;
    }
    const delay = classifyUsageFailure(status.error ?? '')?.retryAfterMs;
    if (!delay) return;
    const now = Date.now();
    for (const [scope, cooldown] of cooldowns) if (cooldown.until <= now) cooldowns.delete(scope);
    cooldowns.set(key, { started: now, until: Math.max(cooldowns.get(key)?.until ?? 0, now + delay) });
}

/**
 * The status row to show instead of probing Claude while its cooldown runs,
 * else undefined. Operator refreshes bypass the cooldown.
 */
function claudeRateLimitBackoff(
    source: BundledCredentialSource,
    options: { operator?: boolean; lastSuccessAt?: number },
): AgentStatusResponse | undefined {
    if (options.operator) return undefined;
    const key = cooldownKey(source);
    const cooldown = cooldowns.get(key);
    if (!cooldown) return undefined;
    const remainingSec = Math.ceil((cooldown.until - Date.now()) / 1000);
    // A newer successful measurement in shared storage can also clear this
    // process's deadline, e.g. after a manual refresh on another worker.
    if (remainingSec <= 0 || (options.lastSuccessAt ?? 0) > cooldown.started) {
        cooldowns.delete(key);
        return undefined;
    }
    const message = `Claude usage API is rate-limited; retrying in ${remainingSec}s.`;
    return { name: source.entry.provider, usage: {}, error: message, windows: [] };
}

export function resetClaudeRateLimitCooldown(): void {
    cooldowns.clear();
}

/**
 * Refresh expired Claude credentials where the rotated token can be persisted:
 * in this process when it can read and replace the file, otherwise in a
 * container that mounts the daemon-visible directory. That container runs only
 * the refresh, never a provider CLI, so it alone gets a writable mount.
 *
 * Only a backend that shares the daemon's filesystem may judge the credentials
 * locally. Inside the backend container a host path that also exists here can
 * still name a different directory (explicit absolute paths are not mapped),
 * so a local `fresh` would say nothing about the store the probe mounts. There
 * the daemon-mounted refresh is the only evidence that admits Claude.
 */
async function refreshClaudeCredentials(
    source: BundledCredentialSource,
    image: string,
    refreshTimeoutMs: number,
): Promise<ClaudeOAuthRefreshStatus> {
    if (backendSharesHostFilesystem()) {
        const local = await ensureFreshClaudeCredentials(source.hostPath);
        if (local !== 'unwritable' && local !== 'inaccessible') return local;
    }

    try {
        const result = await executeDockerCommand('docker', [
            'run', '--rm', '--user', '0:0', '--entrypoint', 'node',
            '--name', `propr-agent-tank-refresh-${randomBytes(6).toString('hex')}`,
            '-e', 'PROPR_AGENT_TYPE=agent-tank',
            '--mount', [
                'type=bind',
                mountField('source', source.hostPath),
                mountField('target', source.entry.configPath),
            ].join(','),
            image,
            '-e', buildClaudeRefreshScript(source.hostPath, source.entry.configPath),
        ], {
            timeout: refreshTimeoutMs, costCapExempt: true,
            networkPolicyExempt: 'Claude credential refresh runs only ProPR code and calls the provider token endpoint',
        });
        // 125: the daemon never started the container, so no token was spent.
        if (result.exitCode === 125) {
            logger.warn({ stderr: (result.stderr || '').slice(0, 500) },
                'Claude credential refresh container could not start');
            return 'failed';
        }
        return settleClaudeHostRefresh(source.hostPath, result.exitCode === 0 ? result.stdout || '' : '');
    } catch (error) {
        logger.warn({ error: (error as Error).message }, 'Claude credential refresh container threw');
        return settleClaudeHostRefresh(source.hostPath, '');
    }
}

/**
 * Whether the probe may read this Claude account: a long-lived token needs no
 * refresh; otherwise expired OAuth credentials are refreshed in the host store
 * first, so single-use refresh tokens are persisted instead of discarded on
 * container exit. Anything else is either still expired or unknown. Agent Tank
 * would then retry the refresh inside the container: traffic the cooldown must
 * stop, and a rotated token that dies with the container if it works.
 */
async function claudeProbeAuth(
    source: BundledCredentialSource,
    image: string,
    refreshTimeoutMs: number,
): Promise<ClaudeProbeAuth | undefined> {
    const token = resolveClaudeOAuthToken(source);
    if (token) return { kind: 'token', token };
    const status = await refreshClaudeCredentials(source, image, refreshTimeoutMs);
    await noteClaudeProbeRefresh(source.agent.id, source.hostPath, status);
    if (status === 'pasted') return { kind: 'mounted' };
    if (PROBEABLE_CLAUDE_STATUSES.has(status)) return { kind: 'login' };
    logger.debug({ agentAlias: source.entry.alias, status },
        'Skipping Claude in bundled Agent Tank: credentials are not known to be usable');
    return undefined;
}

type ClaudeProbeAuth = { kind: 'login' } | { kind: 'mounted' } | { kind: 'token'; token: string };

// A missing mount retry may have dropped Claude from the probe. Never give
// the remaining providers the old token or attribute a result to a file login.
export function stageClaudeProbeAuth(source: BundledCredentialSource | undefined, auth: ClaudeProbeAuth | undefined):
    { args: string[]; token?: string; login?: ClaudeProbeLogin } {
    if (!source || !auth) return { args: [] };
    if (auth.kind === 'mounted') return { args: ['-e', 'PROPR_AGENT_TANK_REQUIRE_PASTED_TOKEN=1'] };
    if (auth.kind === 'token') return { args: ['-e', 'CLAUDE_CODE_OAUTH_TOKEN'], token: auth.token };
    return { args: [], login: stageClaudeProbeLogin(source.agent.id, source.hostPath) };
}

export interface AdmittedProbeSources {
    claudeAuth?: ClaudeProbeAuth;
    probeable: BundledCredentialSource[];
    /** Why each account left out keeps its last measurement on display, stale (see `recordLastKnown`). */
    unmeasured: Record<string, string>;
    /** Explicit rate-limited rows for accounts skipped during the Claude cooldown. */
    backedOffStatuses: Record<string, AgentStatusResponse>;
    backedOffAliases: Record<string, string>;
}

/**
 * The accounts a bundled Docker probe may read. Claude is skipped during its
 * rate-limit cooldown, and otherwise needs a long-lived token or OAuth
 * credentials pre-refreshed in the host store before they are mounted
 * read-only into the disposable container.
 */
export async function admitBundledProbeSources(
    sources: BundledCredentialSource[],
    image: string,
    options: { operator?: boolean; lastSuccessAt?: number; refreshTimeoutMs: number },
): Promise<AdmittedProbeSources> {
    const admitted: AdmittedProbeSources = { probeable: [], unmeasured: {}, backedOffStatuses: {}, backedOffAliases: {} };
    for (const source of sources) {
        const provider = source.entry.provider;
        if (provider === 'claude') {
            const backedOff = claudeRateLimitBackoff(source, options);
            if (backedOff) {
                admitted.unmeasured[provider] = backedOff.error ?? '';
                admitted.backedOffStatuses[provider] = backedOff;
                admitted.backedOffAliases[provider] = source.entry.alias;
                continue;
            }
            admitted.claudeAuth = await claudeProbeAuth(source, image, options.refreshTimeoutMs);
            if (!admitted.claudeAuth) {
                admitted.unmeasured[provider] = CLAUDE_CREDENTIALS_UNUSABLE_ISSUE;
                continue;
            }
        }
        admitted.probeable.push(source);
    }
    return admitted;
}
