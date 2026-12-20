/**
 * Which accounts a bundled Agent Tank Docker run probes. Claude needs either a
 * long-lived `CLAUDE_CODE_OAUTH_TOKEN` (no OAuth refresh) or OAuth credentials
 * refreshed in the host store first, and is skipped during the cooldown after
 * Anthropic's usage endpoint answers HTTP 429.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { quotaRefreshPin, resumeQuotaRenewal, stageQuotaRenewal, type UsageRenewalReceipt } from './accountUsageClaudeRenewal.js';
import { parseMountedClaudeRefreshOutcome } from './agentTankClaudeMountedToken.js';
import { usageAccount } from './accountUsageLedger.js';
import { classifyUsageFailure } from './accountUsageFailure.js';
import logger from '../utils/logger.js';
import { executeDockerCommand } from '../claude/docker/dockerExecutor.js';
import { retryOnSqliteContention } from '../db/sqliteRetry.js';
import type { BundledUsageProof } from './agentTankBundledProof.js';
import { configuredClaudeProbeToken, pastedClaudeProbeToken } from './agentTankClaudeOAuthSelection.js';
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

const MOUNTED_CLAUDE_CONTINUITY_BUDGET_MS = 2_000;
const MOUNTED_CLAUDE_INSTALL_TIMEOUT_MS = 10_000;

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
    proof?: BundledUsageProof,
): Promise<ClaudeOAuthRefreshStatus> {
    if (backendSharesHostFilesystem()) {
        const local = await ensureFreshClaudeCredentials(source.hostPath, { expectedDigest: proof?.digest });
        if (local !== 'unwritable' && local !== 'inaccessible') return local;
    }

    const pinned = proof?.kind === 'file' && quotaRefreshPin(source.hostPath) === proof.digest;
    const run = (input?: MountRefreshInput) => mountedClaudeRefresh(source, image, { input, timeout: refreshTimeoutMs });
    try {
        if (!pinned || !proof) {
            const result = await run(proof);
            return result === undefined ? 'failed' : settleClaudeHostRefresh(source.hostPath, result, !proof);
        }
        const prepared = await run({ ...proof, phase: 'prepare' });
        if (prepared === undefined) return 'failed';
        const staged = parseMountedClaudeRefreshOutcome(prepared, ['staged', 'recoverable']);
        if (staged.status !== 'staged' && staged.status !== 'recoverable')
            return settleClaudeHostRefresh(source.hostPath, prepared, false);
        const { receipt } = staged;
        if (!receipt || receipt.before !== proof.digest) return 'identity_unverified';
        return await installMountedClaudeRotation(source, image, { proof, receipt, staged: staged.status === 'staged' });
    } catch (error) {
        logger.warn({ error: (error as Error).message }, 'Claude credential refresh container threw');
        return settleClaudeHostRefresh(source.hostPath, '');
    }
}

type MountRefreshInput = BundledUsageProof & { phase?: 'prepare' | 'install'; receipt?: UsageRenewalReceipt };

async function prepareMountedQuotaContinuity(file: string, receipt: UsageRenewalReceipt, staged: boolean): Promise<boolean> {
    const expiresAt = performance.now() + MOUNTED_CLAUDE_CONTINUITY_BUDGET_MS;
    const mayBind = () => performance.now() < expiresAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), MOUNTED_CLAUDE_CONTINUITY_BUDGET_MS);
    });
    try {
        return await Promise.race([timeout, retryOnSqliteContention(
            () => staged ? stageQuotaRenewal(file, receipt, mayBind) : resumeQuotaRenewal(file, receipt),
            { operation: 'bind mounted Claude quota renewal', sharesBudget: true },
            { maxAttempts: 1, maxTotalMs: MOUNTED_CLAUDE_CONTINUITY_BUDGET_MS },
        ).catch(() => false)]);
    } finally { clearTimeout(timer); }
}

async function installMountedClaudeRotation(source: BundledCredentialSource, image: string, input: {
    proof: BundledUsageProof; receipt: UsageRenewalReceipt; staged: boolean;
}): Promise<ClaudeOAuthRefreshStatus> {
    const file = path.join(source.hostPath, '.credentials.json');
    const { proof, receipt, staged } = input;
    // The provider already exchanged the old token. SQLite continuity is best
    // effort, not permission to restore authentication under the file lock.
    const inherited = await prepareMountedQuotaContinuity(file, receipt, staged);
    // Keep a separate bounded budget for the network-free install. With no
    // helper outcome, repeat the same receipt once. The existing pinned digest
    // check prevents rewriting newly installed or switched credentials; a
    // typed outcome (including identity rejection) is not retried.
    const install = () => mountedClaudeRefresh(source, image, {
        timeout: MOUNTED_CLAUDE_INSTALL_TIMEOUT_MS, input: { ...proof, receipt, phase: 'install' },
    }).catch(() => undefined);
    const first = await install();
    const installed = first?.trim() ? first : await install();
    if (installed === undefined) return 'failed';
    const reported = parseMountedClaudeRefreshOutcome(installed, ['refreshed']);
    const exact = reported.receipt?.before === receipt.before && reported.receipt.after === receipt.after && reported.receipt.login === receipt.login;
    return settleClaudeHostRefresh(source.hostPath, installed, inherited && exact);
}

async function mountedClaudeRefresh(source: BundledCredentialSource, image: string,
    { input, timeout }: { input?: MountRefreshInput; timeout: number }): Promise<string | undefined> {
    const installOnly = input?.phase === 'install';
    const refreshProgram = buildClaudeRefreshScript(source.hostPath, source.entry.configPath, undefined, !!input);
    const result = await executeDockerCommand('docker', [
        'run', '--rm', ...(input ? ['--interactive'] : []), ...(installOnly ? ['--network', 'none'] : []),
        '--user', '0:0', '--entrypoint', 'node', '--name', `propr-agent-tank-refresh-${randomBytes(6).toString('hex')}`,
        '-e', 'PROPR_AGENT_TYPE=agent-tank', '--mount', [
            'type=bind', mountField('source', source.hostPath), mountField('target', source.entry.configPath),
        ].join(','), image, '-e', refreshProgram,
    ], {
        timeout, costCapExempt: true, ...(input ? { stdinData: JSON.stringify(input) } : {}),
        ...(installOnly ? {} : { networkPolicyExempt: 'Claude credential refresh runs only ProPR code and calls the provider token endpoint' }),
    });
    if (result.exitCode === 125) {
        logger.warn('Claude credential refresh container could not start');
        return undefined;
    }
    return result.exitCode === 0 ? result.stdout || '' : '';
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
    proof?: BundledUsageProof,
): Promise<ClaudeProbeAuth | undefined> {
    const token = configuredClaudeProbeToken(source.agent)
        || (backendSharesHostFilesystem() ? pastedClaudeProbeToken(source.hostPath) : undefined);
    if (token) return { kind: 'token', token };
    // A daemon-side pasted token is verified by the read-only bootstrap. It
    // must not fall through to a writable refresh of an unrelated file login.
    if (proof?.kind === 'pasted') return { kind: 'mounted' };
    if (proof?.kind === 'configured') return { kind: 'unverified' };
    const status = await refreshClaudeCredentials(source, image, refreshTimeoutMs, proof);
    if (status === 'identity_unverified') return { kind: 'unverified' };
    await noteClaudeProbeRefresh(source.agent.id, source.hostPath, status);
    if (proof && status === 'refreshed') return { kind: 'advanced' };
    if (status === 'pasted') return { kind: 'mounted' };
    if (PROBEABLE_CLAUDE_STATUSES.has(status)) return { kind: 'login' };
    logger.debug({ agentAlias: source.entry.alias, status },
        'Skipping Claude in bundled Agent Tank: credentials are not known to be usable');
    return undefined;
}

type ClaudeProbeAuth = { kind: 'login' } | { kind: 'mounted' } | { kind: 'unverified' } | { kind: 'advanced' } | { kind: 'token'; token: string };

// A missing mount retry may have dropped Claude from the probe. Never give
// the remaining providers the old token or attribute a result to a file login.
export function stageClaudeProbeAuth(source: BundledCredentialSource | undefined, auth: ClaudeProbeAuth | undefined):
    { args: string[]; token?: string; login?: ClaudeProbeLogin } {
    if (!source || !auth || auth.kind === 'unverified' || auth.kind === 'advanced') return { args: [] };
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
    options: { operator?: boolean; lastSuccessAt?: number; ledgerManaged?: boolean; refreshTimeoutMs: number; proof?: BundledUsageProof },
): Promise<AdmittedProbeSources> {
    const admitted: AdmittedProbeSources = { probeable: [], unmeasured: {}, backedOffStatuses: {}, backedOffAliases: {} };
    for (const source of sources) {
        const provider = source.entry.provider;
        if (provider === 'claude') {
            // Exact-account reads already enforce their credential-scoped SQLite throttle.
            const backedOff = options.ledgerManaged ? undefined : claudeRateLimitBackoff(source, options);
            if (backedOff) {
                admitted.unmeasured[provider] = backedOff.error ?? '';
                admitted.backedOffStatuses[provider] = backedOff;
                admitted.backedOffAliases[provider] = source.entry.alias;
                continue;
            }
            admitted.claudeAuth = await claudeProbeAuth(source, image, options.refreshTimeoutMs, options.proof);
            if (admitted.claudeAuth?.kind === 'unverified' || admitted.claudeAuth?.kind === 'advanced') {
                admitted.backedOffStatuses[provider] = { name: provider, usage: {}, ...(admitted.claudeAuth.kind === 'unverified'
                    ? { identityUnverified: true } : { credentialProbeAdvanced: true }) };
                admitted.backedOffAliases[provider] = source.entry.alias;
                continue;
            }
            if (!admitted.claudeAuth) {
                admitted.unmeasured[provider] = CLAUDE_CREDENTIALS_UNUSABLE_ISSUE;
                continue;
            }
        }
        admitted.probeable.push(source);
    }
    return admitted;
}
