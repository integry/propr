/**
 * What the usage probe says about the agent's stored Claude login: its
 * pre-refresh, and the usage it then measured with that login. Kept apart from
 * `agentTankClaudeOAuthRefresh.ts`, which must stay free of module imports
 * beyond its logger (its refresh is serialized into a container).
 */

import { clearClaudeLoginRejected, recordClaudeLoginRejected, storedClaudeLogin } from '../agents/credentials/agentAuthFailures.js';
import { claudeAcceptedRefreshLogin, claudeRejectedRefreshLogin, type ClaudeOAuthRefreshStatus } from './agentTankClaudeOAuthRefresh.js';
import { isUsableAgentTankStatus, type AgentStatusResponse } from './agentTankTypes.js';

/**
 * A refresh the token endpoint rejected marks the login that refresh read as
 * expired, while the store still holds it (see `agentAuthFailures.ts`); a
 * successful one clears a failure recorded for the login it refreshed, never
 * one recorded meanwhile for another login. Any other status, including a
 * cooldown or a token still current, says nothing new: whether that login
 * works is for the measurement to tell (see {@link noteClaudeProbeMeasured}).
 * Never throws.
 */
export async function noteClaudeProbeRefresh(
    agentId: string, hostConfigPath: string, status: ClaudeOAuthRefreshStatus,
): Promise<void> {
    const observedAt = Date.now();
    if (status === 'refreshed') {
        await clearClaudeLoginRejected(agentId, claudeAcceptedRefreshLogin(hostConfigPath), observedAt);
        return;
    }
    const rejected = status === 'failed' ? claudeRejectedRefreshLogin(hostConfigPath) : undefined;
    if (rejected) await recordClaudeLoginRejected(agentId, hostConfigPath, { source: 'probe', login: rejected, observedAt });
}

/** The Claude login a usage probe stages from the agent's store, read just before the probe reads it. */
export interface ClaudeProbeLogin {
    agentId: string;
    /** Fingerprint of the stored login; undefined when none is readable here. */
    login: string | undefined;
}

/** Capture the login stored in `hostConfigPath` now, as the probe of `agentId` is about to read it. */
export function stageClaudeProbeLogin(agentId: string, hostConfigPath: string): ClaudeProbeLogin {
    return { agentId, login: storedClaudeLogin(hostConfigPath) };
}

/**
 * A Claude usage measurement taken with the login staged for the probe
 * (`staged`) proves that login works, whether or not its token had to be
 * refreshed first: a failure recorded for it, observed before `measuredAt`,
 * is cleared. A failure recorded for another login stays, so a re-login
 * landing while the probe ran is never cleared by it. A row with an error,
 * no usage, or no row at all says nothing. Never throws.
 */
export async function noteClaudeProbeMeasured(
    staged: ClaudeProbeLogin | undefined, status: AgentStatusResponse | undefined, measuredAt: number,
): Promise<void> {
    if (!staged || !isUsableAgentTankStatus(status)) return;
    await clearClaudeLoginRejected(staged.agentId, staged.login, measuredAt);
}
