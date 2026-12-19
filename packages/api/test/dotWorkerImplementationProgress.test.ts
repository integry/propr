import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Response } from 'express';
import { closeConnection } from '@propr/core';
import type { FlatRequest } from '../requestTypes.js';
import { createTaskHistoryRoutes } from '../routes/taskHistoryRoutes.js';
import { fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

test('Task Details reads only the current implementation stage before the Dot lease completes', async t => {
  const f = await fixture(t);
  const database = f.database;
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
    table.increments('execution_id'); table.text('task_id'); table.text('start_time'); table.text('session_id'); table.float('cost_usd');
  });
  await database.schema.createTable('llm_logs', table => {
    table.increments('log_id'); table.text('draft_id'); table.text('execution_type'); table.text('start_time'); table.text('usage_metrics');
  });
  const taskId = 'progress-visible-task';
  const id = 'progress-visible-work';
  const { access_token: token } = await f.connect();
  const routes = createTaskHistoryRoutes({ db: database, taskQueue: {} as never, redisClient: { get: async () => null } as never });
  async function status() {
    let json = '';
    const response = { type() { return this; }, send(value: string) { json = value; }, status() { return this; }, json(value: unknown) { json = JSON.stringify(value); } };
    await routes.getTaskHistory({ params: { taskId } } as unknown as FlatRequest, response as unknown as Response);
    const body = JSON.parse(json);
    assert.ok(body.history.length && body.taskInfo);
    assert.ok(!json.includes('PRIVATE-FIXTURE') && !json.includes('lease_holder'));
    return body.taskInfo.dotImplementationStatus;
  }
  await database('tasks').insert({ task_id: taskId, repository: repo, task_type: 'issue', issue_number: 1 });
  const timestamp = new Date(Date.now() - 10_000).toISOString();
  await database('task_history').insert({ task_id: taskId, state: 'processing', timestamp });
  await f.queue.enqueue({ id, taskId, repository: repo, kind: 'execute', prompt: 'PRIVATE-FIXTURE input', model: 'gpt-6.3-astra', baseSha: 'b'.repeat(40), expiresAt: Date.now() + 60_000 });
  assert.equal(await status(), 'Waiting for Dot to pick up work');
  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo }));
  const fence = { repository: repo, id, lease: assignment.lease };
  assert.equal(await status(), 'Work picked up');
  const progress = { stage: 'testing', message: 'PRIVATE-FIXTURE details must not leave the queue' };
  const publish = (lease: string) => tool(f, token, 'report_dot_work_progress', { ...fence, lease, progress });
  assert.deepEqual(toolValue(await publish('0'.repeat(64))), { accepted: false });
  assert.equal(await status(), 'Work picked up');
  assert.deepEqual(toolValue(await publish(fence.lease)), { accepted: true });
  assert.equal(await status(), 'Checking the implementation');
  assert.equal(await status(), 'Checking the implementation');
  assert.equal((await f.queue.read(id))?.state, 'leased');
  assert.equal(Number((await database('task_history').count('* as n').first())?.n), 1, 'polling never fabricates task history');
  await f.queue.enqueue({ id: 'overlapping-implementation', taskId, repository: repo, kind: 'execute', prompt: 'other fixture', model: 'gpt-6.3-astra', baseSha: 'b'.repeat(40), expiresAt: Date.now() + 60_000 });
  assert.equal(await status(), undefined, 'a task cannot be attributed to one of two overlapping implementations');
  await f.queue.cancel('overlapping-implementation');
  await database('tasks').where({ task_id: taskId }).update({ repository: 'other/repository' });
  assert.equal(await status(), undefined, 'same task id never leaks a different repository’s progress');
  await database('tasks').where({ task_id: taskId }).update({ repository: repo });
  await database('dot_agent_work').where({ id }).update({ lease_expires_at: Date.now() - 2 });
  assert.equal(await status(), undefined);
  const next = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo })).assignment;
  assert.notEqual(next.lease, fence.lease);
  assert.equal(await status(), 'Work picked up', 'a re-leased assignment does not retain prior progress');
  assert.deepEqual(toolValue(await publish(fence.lease)), { accepted: false });
  assert.deepEqual(toolValue(await publish(next.lease)), { accepted: true });
  await database('task_history').insert({ task_id: taskId, state: 'pending', timestamp: new Date(Date.now() + 10_000).toISOString() });
  assert.equal(await status(), undefined, 'an earlier assignment cannot appear on a newer run of the same task');
  await database('task_history').where({ task_id: taskId, state: 'pending' }).delete();
  await f.queue.cancel(id);
  assert.equal(await status(), undefined);
  assert.deepEqual(toolValue(await publish(next.lease)), { accepted: false });
  // Real coordinator transitions carry previousState, even a same-id, same-state
  // retry. Supplemental runtime events may repeat processing without that marker.
  const processing = (ago: number, metadata: object, reason: string) => database('task_history').insert({
    task_id: taskId, state: 'processing', timestamp: new Date(Date.now() - ago).toISOString(),
    reason, metadata: JSON.stringify(metadata),
  });
  const queuedWork = { taskId, repository: repo, kind: 'execute', prompt: 'fixture', model: 'gpt-6.3-astra',
    baseSha: 'b'.repeat(40), expiresAt: Date.now() + 60_000 } as const;
  const oldId = 'retry-orphaned-implementation';
  await f.queue.enqueue({ ...queuedWork, id: oldId });
  await database('dot_agent_work').where({ id: oldId }).update({ enqueued_at: Date.now() - 6_000 });
  const claim = async () => toolValue(await tool(f, token, 'claim_dot_work', { repository: repo })).assignment;
  const old = await claim();
  const report = (work: { id: string; lease: string }, stage: string) => tool(f, token, 'report_dot_work_progress', {
    repository: repo, id: work.id, lease: work.lease, progress: { stage, message: 'PRIVATE-FIXTURE undisclosed milestone' },
  });
  await processing(4_000, { event: 'agent.runtime' }, 'Agent dot ran a CLI');
  assert.deepEqual(toolValue(await report(old, 'testing')), { accepted: true });
  assert.equal(await status(), 'Checking the implementation', 'same-run informational events cannot clear progress');
  await processing(2_000, { previousState: 'processing', attempts: 1 }, 'Starting issue processing');
  assert.equal((await f.queue.read(oldId))?.state, 'leased');
  assert.equal(await status(), undefined, 'new coordinator run must not borrow a still-live old lease milestone');
  const currentId = 'retry-current-implementation';
  await f.queue.enqueue({ ...queuedWork, id: currentId });
  assert.equal(await status(), 'Waiting for Dot to pick up work', 'old lease must not make the new assignment ambiguous');
  const current = await claim();
  assert.equal(current.id, currentId);
  assert.deepEqual(toolValue(await report(current, 'editing')), { accepted: true });
  assert.deepEqual(toolValue(await report(old, 'reporting')), { accepted: true });
  assert.equal(await status(), 'Editing the implementation', 'late progress from the predecessor cannot overwrite the current run');
  await database.schema.dropTable('dot_agent_work');
  assert.equal(await status(), undefined, 'a pre-Dot schema still serves task history');
});
