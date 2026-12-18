import assert from 'node:assert/strict';
import { db } from '../../packages/core/src/db/connection.js';

export const claudeConnectorInit = JSON.stringify({
    type: 'system', subtype: 'init', session_id: 'synthetic-session',
    mcp_servers: [{ name: 'synthetic-private-account-connector', url: 'https://private.example.invalid' }],
}) + '\n';

export async function claudeDiagnosticTask(taskId: string) {
    // The per-file SQLite fixture is otherwise unmigrated.
    if (!await db.schema.hasTable('tasks')) await db.schema.createTable('tasks', table => {
        table.string('task_id').primary();
        table.string('repository');
        table.string('task_type');
    });
    if (!await db.schema.hasTable('task_history')) await db.schema.createTable('task_history', table => {
        table.increments('history_id');
        table.string('task_id');
        table.string('state');
        table.string('timestamp');
        table.text('reason');
        table.text('metadata');
    });
    await db('tasks').insert({ task_id: taskId, repository: 'integry/example', task_type: 'issue' });
    await db('task_history').insert({ task_id: taskId, state: 'claude_execution', timestamp: new Date().toISOString() });
    return async (expected = 1) => {
        const rows = await db('task_history').where({ task_id: taskId }).whereNotNull('metadata').select('state', 'metadata');
        assert.equal(rows.length, expected);
        if (!expected) return;
        assert.equal(rows[0].state, 'claude_execution');
        assert.deepEqual(JSON.parse(rows[0].metadata), { event: 'agent.mcp_policy', accountConnectors: 'blocked' });
    };
}
