import type { AgentConfig } from '../agents/types.js';

/** Only persisted agents can own subscription quota. Stock Dot projections do not.
 * Read the roster and every pinned login revision at the same SQLite snapshot,
 * without touching tokens in any other system setting. */
export async function readUsageConfigSnapshot(keys: string[]) {
    const { db } = await import('../db/connection.js');
    const rows: { key: string; value: string }[] = await db('system_configs').select('key', 'value')
        .whereIn('key', ['agents', ...new Set(keys)]);
    const agents = new Map<string, AgentConfig>(), revisions = new Map<string, string>();
    for (const row of rows) {
        const value: unknown = JSON.parse(row.value);
        if (row.key === 'agents') {
            if (!Array.isArray(value)) throw new Error('Invalid usage agent configuration');
            for (const agent of value as AgentConfig[]) agents.set(agent.id, agent);
        } else {
            if (typeof value !== 'string') throw new Error('Invalid usage credential revision');
            revisions.set(row.key, value);
        }
    }
    return { agents, revisions };
}
