import { setTimeout as delay } from 'node:timers/promises';
import { CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS } from '@propr/shared';
import type { Knex } from 'knex';
import logger from '../../utils/logger.js';
import type { AgentRunSpec } from './types.js';

/** The diagnostic needs both the actual runtime's environment and the trusted CLI settings. */
export function claudeConnectorBlockConfigured(spec: AgentRunSpec | undefined, environmentBlock: boolean): boolean {
    const [option, settings] = CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS;
    return environmentBlock && spec?.profile.agentType === 'claude'
        && spec.args.some((arg, index) => arg === option && spec.args[index + 1] === settings);
}

/** Check the create/run options, not the Docker subprocess's own environment. */
export function dockerClaudeConnectorBlock(spec: AgentRunSpec | undefined, args: readonly string[]): boolean {
    if (!spec || args[0] !== 'run') return false;
    const imageIndex = args.indexOf(spec.profile.image);
    if (imageIndex < 1) return false;
    const env = args.slice(1, imageIndex).flatMap((arg, index, options) => arg === '-e' ? [options[index + 1]] : []);
    const policy = env.filter(arg => arg === 'ENABLE_CLAUDEAI_MCP_SERVERS' || arg?.startsWith('ENABLE_CLAUDEAI_MCP_SERVERS=')).at(-1);
    return claudeConnectorBlockConfigured(spec, policy === 'ENABLE_CLAUDEAI_MCP_SERVERS=false');
}

/** One policy receipt per physical launch after a provider initialization record.
 * Never copy the provider's raw record or enumerate the account's connectors.
 */
export function claudeConnectorReporter(taskId: string | undefined, configured: boolean, database?: Knex) {
    let written: Promise<void> | undefined;
    async function record(id: string): Promise<void> {
        try {
            const connection = database ?? (await import('../../db/connection.js')).db;
            // History IDs are the durable insert order; recovered settlements can
            // keep an older timestamp. Check and insert in one statement so a
            // concurrent terminal transition cannot be followed by a stale receipt.
            await connection.raw(`INSERT INTO task_history (task_id, state, timestamp, reason, metadata)
                SELECT task_id, state, ?, ?, ? FROM (
                    SELECT h.task_id, h.state FROM task_history h JOIN tasks t ON t.task_id = h.task_id
                    WHERE h.task_id = ? ORDER BY h.history_id DESC LIMIT 1
                ) WHERE lower(state) NOT IN ('completed', 'failed', 'cancelled')`, [
                new Date().toISOString(),
                'Claude.ai account connectors blocked by launch policy',
                JSON.stringify({ event: 'agent.mcp_policy', accountConnectors: 'blocked' }),
                id,
            ]);
        } catch {
            // Diagnostics do not change launch outcomes, including on an unavailable database.
            logger.warn({ taskId: id }, 'Could not record Claude connector launch policy');
        }
    }
    return {
        init: () => { if (taskId && configured) written ??= record(taskId); },
        // Never hold provider settlement behind the normal SQLite lock retry window.
        flush: () => written && Promise.race([written, delay(250, undefined, { ref: false })]),
    };
}
