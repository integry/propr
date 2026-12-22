/** The Docker usage probe's explicit Claude token sources. Remote staging
 * deliberately doesn't use either of them; it copies .credentials.json only. */
import type { AgentConfig } from '../agents/types.js';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../agents/credentials/broker.js';

export const CLAUDE_PROBE_SETTINGS = 'settings.json';

export function configuredClaudeProbeToken(agent: AgentConfig): string | undefined {
    return agent.envVars?.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined;
}

export function pastedClaudeProbeToken(root: string): string | undefined {
    try {
        const file = readRegularFileInside(root, CLAUDE_PROBE_SETTINGS, MAX_RETURNED_CREDENTIAL_BYTES);
        if (!file || file === 'oversized') return undefined;
        const parsed = JSON.parse(file.content.toString('utf8')) as { env?: Record<string, unknown> };
        const token = parsed?.env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof token === 'string' && token.trim() ? token.trim() : undefined;
    } catch { return undefined; }
}
