/**
 * What the usage probe's Claude pre-refresh says about the agent's stored
 * login. Kept apart from `agentTankClaudeOAuthRefresh.ts`, which must stay
 * free of module imports beyond its logger (its refresh is serialized into a
 * container).
 */

import { clearAgentAuthFailure, recordClaudeLoginRejected } from '../agents/credentials/agentAuthFailures.js';
import { claudeRejectedRefreshLogin, type ClaudeOAuthRefreshStatus } from './agentTankClaudeOAuthRefresh.js';

/**
 * A refresh the token endpoint rejected marks the login that refresh read as
 * expired, while the store still holds it (see `agentAuthFailures.ts`); a
 * successful one clears an earlier failure. Any other status, including a
 * cooldown, says nothing new. Never throws.
 */
export async function noteClaudeProbeRefresh(
    agentId: string, hostConfigPath: string, status: ClaudeOAuthRefreshStatus,
): Promise<void> {
    if (status === 'refreshed') {
        await clearAgentAuthFailure(agentId);
        return;
    }
    const rejected = status === 'failed' ? claudeRejectedRefreshLogin(hostConfigPath) : undefined;
    if (rejected) await recordClaudeLoginRejected(agentId, hostConfigPath, 'probe', rejected);
}
