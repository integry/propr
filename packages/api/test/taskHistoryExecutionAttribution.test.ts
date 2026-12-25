import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Response } from 'express';
import knex, { type Knex } from 'knex';
import type { RedisClientType } from 'redis';
import type { FlatRequest } from '../requestTypes.js';
import { createTaskHistoryRoutes } from '../routes/taskHistoryRoutes.js';

after(async () => {
  const { closeConnection } = await import('@propr/core');
  await closeConnection();
});

async function createHistoryDatabase(): Promise<Knex> {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('tasks', table => {
    table.text('task_id').primary();
    table.text('repository'); table.text('task_type');
    table.integer('issue_number'); table.integer('pr_number');
    table.text('correlation_id'); table.text('initial_job_data'); table.text('model_name');
  });
  await database.schema.createTable('task_history', table => {
    table.increments('history_id'); table.text('task_id');
    table.text('state'); table.text('timestamp'); table.text('reason'); table.text('metadata');
  });
  await database.schema.createTable('llm_executions', table => {
    table.increments('execution_id'); table.text('task_id'); table.text('start_time'); table.text('end_time'); table.text('session_id'); table.float('cost_usd');
    table.integer('history_id'); table.text('conversation_id'); table.text('model_name'); table.integer('duration_ms'); table.boolean('success');
    table.integer('num_turns'); table.integer('input_tokens'); table.integer('output_tokens');
    table.integer('cache_creation_input_tokens'); table.integer('cache_read_input_tokens');
  });
  await database.schema.createTable('llm_logs', table => {
    table.increments('log_id'); table.text('draft_id'); table.text('execution_type'); table.text('start_time'); table.text('usage_metrics');
  });
  return database;
}

const nullRedis = { get: async () => null } as unknown as RedisClientType;

function responseRecorder(): { response: Response; body: () => unknown } {
  let payload: unknown;
  const response = {
    status() { return response; },
    json(value: unknown) { payload = value; return response; },
    type() { return response; },
    send(value: string) { payload = JSON.parse(value); return response; },
  } as unknown as Response;
  return { response, body: () => payload };
}

test('resumed sessions attribute each execution once to its own step, keeping exact ids authoritative', async () => {
  const database = await createHistoryDatabase();
  try {
    const taskId = 'resumed-fixture';
    await database('tasks').insert({ task_id: taskId, repository: 'acme/repo', task_type: 'goal' });
    const time = (hhmmss: string) => `2026-09-11T${hhmmss}.000Z`;
    const history = (id: number, state: string, at: string, fields: { metadata?: Record<string, unknown>; reason?: string } = {}) =>
      ({ task_id: taskId, history_id: id, state, timestamp: time(at), reason: fields.reason ?? null, metadata: JSON.stringify(fields.metadata ?? {}) });
    await database('task_history').insert([
      history(1, 'processing', '10:00:00'),
      history(2, 'claude_execution', '10:01:00', { metadata: { sessionId: 'resumed', requestedModel: 'opus', label: 'first' }, reason: 'Native goal execution started' }),
      history(3, 'processing', '10:19:00'),
      history(4, 'claude_execution', '10:20:00', { metadata: { sessionId: 'resumed', requestedModel: 'haiku', label: 'second' }, reason: 'Native goal execution started' }),
      history(5, 'claude_execution', '10:21:00', { metadata: { sessionId: 'resumed', label: 'timeline note', event: 'agent.runtime' } }),
      history(6, 'processing', '10:29:00'),
      history(7, 'claude_execution', '10:30:00', { metadata: { sessionId: 'ordinary', label: 'ordinary start' }, reason: 'Agent execution started' }),
      history(8, 'claude_execution', '10:35:10', { metadata: { sessionId: 'ordinary', label: 'ordinary completion' }, reason: 'codex agent execution completed' }),
      history(9, 'processing', '10:40:00'),
      history(10, 'claude_execution', '10:41:00', { metadata: { sessionId: 'old-session', label: 'exact' } }),
      history(11, 'completed', '10:50:00'),
      history(12, 'claude_execution', '10:51:00', { metadata: { sessionId: 'correct-session', label: 'exact session copy' } }),
    ]);
    await database('llm_executions').insert([
      { task_id: taskId, session_id: 'resumed', model_name: 'opus', input_tokens: 90_000, duration_ms: 600_000, success: 1, start_time: time('10:01:03'), end_time: time('10:11:03') },
      { task_id: taskId, session_id: 'resumed', model_name: 'haiku', input_tokens: 50, duration_ms: 2_000, success: 0, start_time: time('10:20:01'), end_time: time('10:20:03') },
      { task_id: taskId, session_id: 'ordinary', model_name: 'codex', input_tokens: 100, duration_ms: 300_000, start_time: time('10:30:05'), end_time: time('10:35:05') },
      { task_id: taskId, history_id: 10, session_id: 'correct-session', model_name: 'exact-model', input_tokens: 88, duration_ms: 1_000, start_time: time('09:00:00'), end_time: time('09:00:01') },
    ]);
    const routes = createTaskHistoryRoutes({ db: database, redisClient: nullRedis, taskQueue: {} as never });
    const recorder = responseRecorder();
    await routes.getTaskHistory({ params: { taskId } } as unknown as FlatRequest, recorder.response);
    const entries = (recorder.body() as { history: Array<{ metadata?: { label?: string; model?: string; duration?: number; success?: number; tokenUsage?: { input_tokens: number } }; promptPath?: string }> }).history;
    const item = (label: string) => {
      const entry = entries.find(candidate => candidate.metadata?.label === label);
      assert.ok(entry?.metadata, label);
      return { ...entry, metadata: entry.metadata };
    };
    const displayed = (label: string) => {
      const meta = item(label).metadata;
      return [meta.model, meta.tokenUsage?.input_tokens, meta.duration, meta.success];
    };
    assert.deepEqual(displayed('first'), ['opus', 90_000, 600_000, 1]);
    assert.deepEqual(displayed('second'), ['haiku', 50, 2_000, 0]);
    assert.equal(item('timeline note').metadata.tokenUsage, undefined);
    assert.equal(item('ordinary start').metadata.model, 'codex');
    assert.equal(item('ordinary completion').metadata.tokenUsage, undefined);
    assert.equal(item('exact').metadata.model, 'exact-model');
    assert.equal(item('exact').promptPath, '/api/execution/correct-session/prompt');
    assert.equal(item('exact session copy').metadata.tokenUsage, undefined);
    assert.equal(entries.filter(entry => entry.metadata?.tokenUsage !== undefined).length, 4);
  } finally { await database.destroy(); }
});

test('legacy same-session markers with no preparation rows match by time but ambiguous ties remain unknown', async () => {
  const database = await createHistoryDatabase();
  try {
    const taskId = 'legacy-ties';
    await database('tasks').insert({ task_id: taskId, repository: 'acme/repo', task_type: 'goal' });
    const time = (hhmmss: string) => `2026-09-11T${hhmmss}.000Z`;
    const rows = [
      { history_id: 1, state: 'claude_execution', timestamp: time('10:01:00'), session: 'legacy', label: 'first' },
      { history_id: 2, state: 'claude_execution', timestamp: time('10:20:00'), session: 'legacy', label: 'second' },
      { history_id: 3, state: 'claude_execution', timestamp: time('11:00:00'), session: 'tied', label: 'tie-one' },
      { history_id: 4, state: 'claude_execution', timestamp: time('11:00:00'), session: 'tied', label: 'tie-two' },
      { history_id: 5, state: 'claude_execution', timestamp: time('12:00:00'), session: 'overlapping', label: 'overlap' },
      { history_id: 6, state: 'claude_execution', timestamp: time('13:00:00'), session: 'absent', label: 'no execution' },
    ];
    await database('task_history').insert(rows.map(({ session, label, ...row }) => ({
      ...row, task_id: taskId, metadata: JSON.stringify({ sessionId: session, label, note: 'keep raw metadata' }),
    })));
    await database('llm_executions').insert([
      { task_id: taskId, session_id: 'legacy', model_name: 'one', start_time: time('10:00:10'), end_time: time('10:11:00') },
      { task_id: taskId, session_id: 'legacy', model_name: 'two', start_time: time('10:20:00'), end_time: time('10:20:02') },
      { task_id: taskId, session_id: 'tied', model_name: 'ambiguous', start_time: time('11:00:00'), end_time: time('11:00:01') },
      { task_id: taskId, session_id: 'overlapping', model_name: 'could-be-first', start_time: time('11:59:00'), end_time: time('12:01:00') },
      { task_id: taskId, session_id: 'overlapping', model_name: 'could-be-second', start_time: time('11:59:59'), end_time: time('12:00:01') },
    ]);
    const routes = createTaskHistoryRoutes({ db: database, redisClient: nullRedis, taskQueue: {} as never });
    const recorder = responseRecorder();
    await routes.getTaskHistory({ params: { taskId } } as unknown as FlatRequest, recorder.response);
    const entries = (recorder.body() as { history: Array<{ metadata: { label: string; note: string; model?: string; tokenUsage?: unknown } }> }).history;
    assert.deepEqual(entries.map(entry => entry.metadata.model), ['one', 'two', undefined, undefined, undefined, undefined]);
    assert.ok(entries.every(entry => entry.metadata.note === 'keep raw metadata'));
    assert.equal(entries.filter(entry => entry.metadata.tokenUsage).length, 2);
  } finally { await database.destroy(); }
});
