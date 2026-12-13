import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DOCKER_RUNTIME_CAPABILITIES } from '../packages/core/src/agents/runtime/dockerRuntime.ts';
import type { ProviderAgentRuntime } from '../packages/core/src/agents/runtime/registry.ts';
import { inspectPRCommentContainerCollision } from '../src/jobs/prCommentCollisionRecovery.ts';
import { normalizeAgentsConfig, validateAgentRuntime } from '../packages/api/routes/configAgentValidation.ts';
import knex from 'knex';
import { recordTaskAgentRunner, taskAgentRunner } from '../packages/core/src/agents/runtime/agentRunnerRecord.ts';
import { notePlacement } from '../packages/core/src/agents/runtime/agentRunPlacementLaunch.ts';
import { up as addAgentRunnerColumns } from '../packages/core/src/db/migrations/20261207100000_add_agent_runner_columns.js';

// Importing the API validation and job modules loads `@propr/core`, which opens
// the shared database connection; close it so the test process can exit.
after(async () => {
    const { closeConnection } = await import('@propr/core');
    await closeConnection();
});

function fake(kind: string, extra: Partial<ProviderAgentRuntime> = {}): ProviderAgentRuntime {
    return { kind, capabilities: { ...DOCKER_RUNTIME_CAPABILITIES }, start: () => { throw new Error('not launched'); }, ...extra } as ProviderAgentRuntime;
}

test('liveness and follow-up deferral ask the runner the task was placed on', async () => {
    const asked: string[] = [];
    const remote = (kind: string, liveness: 'running' | 'not_found') => fake(kind, { inspectTaskLiveness: async (taskId: string) => { asked.push(`${kind}:${taskId}`); return liveness; } });
    const sprites = remote('sprites', 'running');
    const fly = remote('fly-machines', 'not_found');
    const collision = await inspectPRCommentContainerCollision(['task-a', 'task-b'], async () => fly, async taskId => taskId === 'task-a' ? sprites : undefined);
    assert.equal(collision?.taskId, 'task-a');
    assert.equal(collision?.runtime, 'sprites');
    assert.equal(collision?.inspection.liveness, 'running');
    assert.deepEqual(asked, ['sprites:task-a']);
    // Without a recorded runner, the runner the agent selects is asked.
    asked.length = 0;
    assert.equal(await inspectPRCommentContainerCollision(['task-c'], async () => fly, async () => undefined), null);
    assert.deepEqual(asked, ['fly-machines:task-c']);
});

test('saving an agent accepts one runner id or an ordered list and refuses unknown ids', () => {
    const base = { id: 'a1', type: 'claude', alias: 'claude', enabled: true, dockerImage: 'img', configPath: '~/.claude', supportedModels: ['m'] } as const;
    const [list, single, blank, commas] = normalizeAgentsConfig([
        { ...base, runtime: [' Sprites ', 'docker', 'sprites'] }, { ...base, runtime: 'Docker' }, { ...base, runtime: ' ' }, { ...base, runtime: 'sprites, docker' },
    ] as any);
    assert.deepEqual(list.runtime, ['sprites', 'docker']);
    assert.equal(single.runtime, 'docker');
    assert.equal('runtime' in blank, false);
    assert.deepEqual(commas.runtime, ['sprites', 'docker']);
    const known = ['docker', 'sprites', 'fly-machines'];
    assert.equal(validateAgentRuntime(list as any, known), null);
    assert.match(validateAgentRuntime({ ...base, runtime: ['docker', 'gpu-box'] } as any, known)!, /unknown runner 'gpu-box'/);
    assert.match(validateAgentRuntime({ ...base, runtime: ['docker', 7] } as any, known)!, /invalid 'runtime'/);
    assert.match(validateAgentRuntime({ ...base, runtime: 'Bad Id' } as any, known)!, /invalid runner id/);
});


test('the runner a run was placed on is recorded on the task row and its timeline', async () => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
        await database.schema.createTable('tasks', table => { table.string('task_id').primary(); });
        await database.schema.createTable('llm_executions', table => { table.increments('id'); });
        await database.schema.createTable('task_history', table => {
            table.increments('history_id'); table.string('task_id'); table.string('state'); table.string('timestamp'); table.text('reason'); table.text('metadata');
        });
        await addAgentRunnerColumns(database);
        assert.ok(await database.schema.hasColumn('llm_executions', 'compute_runner'));
        await database('tasks').insert({ task_id: 'task-1' });
        await database('task_history').insert({ task_id: 'task-1', state: 'processing', timestamp: new Date(0).toISOString(), reason: 'started', metadata: '{}' });
        assert.equal(await taskAgentRunner('task-1', database), undefined);
        await recordTaskAgentRunner('task-1', 'sprites', { run: 'claude-issue-1', skipped: [{ runner: 'docker', reason: 'no free slot' }] }, database);
        assert.equal(await taskAgentRunner('task-1', database), 'sprites');
        // The same runner again, with nothing skipped, adds no timeline row.
        await recordTaskAgentRunner('task-1', 'sprites', {}, database);
        await recordTaskAgentRunner('task-1', 'docker', {}, database);
        assert.equal(await taskAgentRunner('task-1', database), 'docker');
        const events = (await database('task_history').where({ task_id: 'task-1' }).orderBy('history_id')).slice(1);
        assert.deepEqual(events.map(event => [event.state, event.reason]), [
            ['processing', 'Agent run placed on runner sprites; skipped docker (no free slot)'],
            ['processing', 'Agent run placed on runner docker'],
        ]);
        assert.deepEqual(JSON.parse(events[0].metadata), { event: 'agent.runner', agentRunner: { runner: 'sprites', run: 'claude-issue-1', skipped: [{ runner: 'docker', reason: 'no free slot' }] } });
        // An unknown task records nothing.
        await recordTaskAgentRunner('missing', 'docker', {}, database);
        assert.equal(await database('task_history').where({ task_id: 'missing' }).count({ n: '*' }).first().then(row => Number(row?.n)), 0);
    } finally {
        await database.destroy();
    }
});

test('a launch on a single runner replaces a runner an earlier listed placement recorded', async () => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
        await database.schema.createTable('tasks', table => { table.string('task_id').primary(); });
        await database.schema.createTable('llm_executions', table => { table.increments('id'); });
        await database.schema.createTable('task_history', table => {
            table.increments('history_id'); table.string('task_id'); table.string('state'); table.string('timestamp'); table.text('reason'); table.text('metadata');
        });
        await addAgentRunnerColumns(database);
        await database('tasks').insert([{ task_id: 'listed' }, { task_id: 'single' }]);
        const record = (taskId: string, runner: string, detail: object) => recordTaskAgentRunner(taskId, runner, detail, database);
        const note = (taskId: string, id: string, listed: boolean) => notePlacement({
            runner: { id, kind: id, settings: {}, enabled: true }, spec: { name: `run-${taskId}` } as any, options: { taskId }, refusals: [], listed,
        }, record);
        // Placed on Sprites from a list, then the agent switched to Docker alone.
        await note('listed', 'sprites', true);
        assert.equal(await taskAgentRunner('listed', database), 'sprites');
        await note('listed', 'docker', false);
        assert.equal(await taskAgentRunner('listed', database), 'docker');
        // Liveness (which prefers the recorded runner) now asks Docker, which hosts the latest execution.
        // A task that only ever ran on one runner keeps no record (its agent's selection names the runner).
        await note('single', 'docker', false);
        assert.equal(await taskAgentRunner('single', database), undefined);
        // Probes outside admission record nothing.
        await notePlacement({ runner: { id: 'sprites', kind: 'sprites', settings: {}, enabled: true }, spec: { name: 'probe' } as any, options: { taskId: 'listed', costCapExempt: true }, refusals: [], listed: false }, record);
        assert.equal(await taskAgentRunner('listed', database), 'docker');
    } finally {
        await database.destroy();
    }
});

test('a run that spilled records the runner it waited on and for how long', async () => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
        await database.schema.createTable('tasks', table => { table.string('task_id').primary(); });
        await database.schema.createTable('llm_executions', table => { table.increments('id'); });
        await database.schema.createTable('task_history', table => {
            table.increments('history_id'); table.string('task_id'); table.string('state'); table.string('timestamp'); table.text('reason'); table.text('metadata');
        });
        await addAgentRunnerColumns(database);
        await database('tasks').insert({ task_id: 'task-2' });
        await recordTaskAgentRunner('task-2', 'sprites', { run: 'r', skipped: [], spilled: { from: 'gpu-box', afterMs: 90_400 } }, database);
        const [event] = await database('task_history').where({ task_id: 'task-2' });
        assert.equal(event.reason, 'Agent run placed on runner sprites; spilled from gpu-box after waiting 1m 30s');
        assert.deepEqual(JSON.parse(event.metadata).agentRunner.spilled, { from: 'gpu-box', afterMs: 90_400 });
    } finally {
        await database.destroy();
    }
});
