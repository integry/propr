import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS } from '@propr/shared';
import knex from 'knex';
import { closeConnection } from '../src/db/connection.js';
import { AgentRunSpecBuilder, agentRunNetwork } from '../src/agents/runtime/agentRunSpec.js';
import { claudeConnectorBlockConfigured, claudeConnectorReporter, dockerClaudeConnectorBlock } from '../src/agents/runtime/claudeConnectorDiagnostic.js';
import { renderDockerRunArgs } from '../src/agents/runtime/dockerRunArgs.js';

after(closeConnection);

const builder = () => new AgentRunSpecBuilder({
    agentType: 'claude', image: 'test/agent', name: 'task', stdin: false,
    workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: true },
    network: agentRunNetwork('bridge'),
}).env('ENABLE_CLAUDEAI_MCP_SERVERS', 'true').command('claude', ...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS);

test('Claude launch receipts require the restrictive settings and effective environment', () => {
    const spec = builder().build();
    const args = renderDockerRunArgs(spec);
    assert.ok(dockerClaudeConnectorBlock(spec, args));
    assert.ok(claudeConnectorBlockConfigured(spec, true));
    assert.equal(dockerClaudeConnectorBlock(spec, args.filter(arg => arg !== 'ENABLE_CLAUDEAI_MCP_SERVERS=false')), false);
    assert.equal(dockerClaudeConnectorBlock(spec, ['run', '--name', 'task', spec.profile.image, '-e', 'ENABLE_CLAUDEAI_MCP_SERVERS=false']), false);
    assert.equal(claudeConnectorBlockConfigured(spec, false), false);
    assert.equal(claudeConnectorBlockConfigured({ ...spec, args: ['claude', '--version'] }, true), false);
    assert.equal(claudeConnectorBlockConfigured({ ...spec, profile: { ...spec.profile, agentType: 'codex' } }, true), false);
});

test('record only for one confirmed initialized Claude launch, not unavailable or terminal runs', async t => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => database.destroy());
    await database.schema.createTable('tasks', table => table.string('task_id').primary());
    await database.schema.createTable('task_history', table => {
        table.increments('history_id');
        table.string('task_id');
        table.string('state');
        table.string('timestamp');
        table.text('reason');
        table.text('metadata');
    });
    const start = () => claudeConnectorReporter('task-1', true, database);
    await database('tasks').insert({ task_id: 'task-1' });
    const taskState = (state: string) => database('task_history').insert({ task_id: 'task-1', state, timestamp: new Date().toISOString() });
    await taskState('claude_execution');
    const notStarted = start();
    assert.equal(notStarted.flush(), undefined);
    const notBlocked = claudeConnectorReporter('task-1', false, database);
    notBlocked.init();
    assert.equal(notBlocked.flush(), undefined);

    const confirmed = start();
    confirmed.init();
    confirmed.init();
    await confirmed.flush();
    const taskless = claudeConnectorReporter('unknown', true, database);
    taskless.init();
    await taskless.flush();

    await taskState('cancelled');
    const late = start();
    late.init();
    await late.flush();
    const rows = await database('task_history').whereNotNull('metadata');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'claude_execution');
    assert.deepEqual(JSON.parse(rows[0].metadata), { event: 'agent.mcp_policy', accountConnectors: 'blocked' });
});
