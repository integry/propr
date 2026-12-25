import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import type { Request, Response } from 'express';
import knex, { type Knex } from 'knex';
import { AgentRegistry, closeConnection, closeEventPublisher, getEventPublisher } from '@propr/core';
import { up as createGoals } from '../../core/src/db/migrations/20260902000000_create_goals.js';
import { up as hardenGoals } from '../../core/src/db/migrations/20260902010000_harden_native_goals.js';
import { up as addGoalCheckpoints } from '../../core/src/db/migrations/20260903000000_add_direct_goal_checkpoints.js';
import { up as addGoalCheckpointDeclarations } from '../../core/src/db/migrations/20260906000000_add_goal_checkpoint_declarations.js';
import { up as addGoalTitles } from '../../core/src/db/migrations/20260907000000_add_goal_titles.js';
import { up as addGoalAttachments } from '../../core/src/db/migrations/20260908000000_add_goal_attachments.js';
import { up as addGoalInputDisplayBody } from '../../core/src/db/migrations/20260923000000_add_goal_input_display_body.js';
import { up as createGoalBlockers } from '../../core/src/db/migrations/20261003050000_create_goal_blockers.js';
import { up as createGoalEvents } from '../../core/src/db/migrations/20261004000000_create_goal_events.js';
import { up as addDraftLifecycle } from '../../core/src/db/migrations/20261125000000_add_goal_draft_lifecycle.js';
import { createGoalRoutes } from '../routes/goalRoutes.js';
import { withLiveOutputReads } from './liveOutputRedisFake.js';

after(async () => { await closeConnection(); await closeEventPublisher(); });

function request(key: string, goalId = 'goal-1', ownerId = 'owner-1', body: unknown = {}): Request {
  return { user: { id: ownerId, username: ownerId }, params: { goalId }, body, method: 'POST',
    get: (name: string) => name.toLowerCase() === 'idempotency-key' ? key : undefined } as unknown as Request;
}
function response() {
  const state: { status: number; body?: unknown } = { status: 200 };
  const res = { status(code: number) { state.status = code; return this; }, json(body: unknown) { state.body = body; return this; } } as unknown as Response;
  return { state, res };
}

const goal = {
  owner_id: 'owner-1', owner_login: 'alice', repository: 'acme/repo', title: 'Update docs', objective: 'Update docs',
  launch_strategy: 'direct', initial_prompt: '/goal Update docs', agent_id: 'agent-1', agent_alias: 'opencode',
  agent_type: 'opencode', requested_model: 'gpt-5.6', desired_state: 'running', run_generation: 2, run_claim: 'claim-2',
  session_id: 'session-1', claimed_at: '2026-12-01T10:00:00Z', branch_name: 'goal/update-docs',
  artifact_stats: JSON.stringify({ issues: 0, openIssues: 0, pullRequests: 0, openPullRequests: 0 }),
  artifacts_checked_at: '2000-01-01T00:00:00Z',
};

async function fixture(t: TestContext, hooks: { stop?: (reason: string | undefined) => Promise<void>; enqueue?: () => Promise<void> } = {}) {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  for (const migration of [createGoals, hardenGoals, addGoalCheckpoints, addGoalCheckpointDeclarations, addGoalTitles,
    addGoalAttachments, addGoalInputDisplayBody, createGoalBlockers, createGoalEvents, addDraftLifecycle]) await migration(database);
  await database.schema.createTable('task_history', table => { table.increments('id'); table.string('task_id'); table.string('state'); table.timestamp('timestamp'); });
  await database.schema.createTable('tasks', table => { table.string('task_id').primary(); });
  await database.schema.createTable('llm_executions', table => { table.string('execution_id').primary(); table.string('task_id'); });
  await database.schema.createTable('llm_execution_details', table => { table.string('execution_id'); });
  const publication = t.mock.method(getEventPublisher(), 'publishGoalUpdate', async () => true);
  const stopped: Array<{ task: string; reason?: string }> = [];
  const queued: string[] = [];
  const routes = createGoalRoutes({
    db: database,
    taskQueue: { getJobs: async () => [], add: async (_name: string, _data: unknown, options: { jobId: string }) => {
      queued.push(options.jobId); await hooks.enqueue?.();
    } } as never,
    redisClient: withLiveOutputReads({ get: async () => null, del: async () => 1 }) as never,
    stopExecution: async (task, options) => {
      stopped.push({ task, reason: options.cancellationReason });
      await hooks.stop?.(options.cancellationReason);
      return { success: true, containerStopped: true, removedQueuedJobs: 0 } as never;
    },
    getCapabilities: async () => [],
    getOctokit: async () => assert.fail('control fixtures must not access GitHub'),
  });
  return { database, routes, stopped, queued, publication };
}
function current(database: Knex, id = 'goal-1') { return database('goals').where({ goal_id: id }).first(); }
function receipts(database: Knex, owner = 'owner-1') { return database('goal_inputs').where({ owner_id: owner }).orderBy('sequence'); }

const conflictMessage = { error: 'Idempotency-Key was already used for a different goal, operation, or payload' };

for (const action of ['pause', 'requestModel'] as const) {
  test(`${action} owns the key before its stop boundary and a competing cancel cannot change the goal`, { timeout: 10_000 }, async t => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holdReason = action === 'pause' ? 'goal_paused' : 'goal_control_boundary';
    const f = await fixture(t, { stop: async reason => { if (reason === holdReason) { entered.resolve(); await release.promise; } } });
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAgentById', () => ({ config: { id: 'agent-1', alias: 'opencode', type: 'opencode',
      supportedModels: ['gpt-5.6', 'gpt-5.6-fast'] } } as never));
    await f.database('goals').insert({ ...goal, goal_id: 'goal-1', current_task_id: 'goal-task-1' });
    const first = response();
    const firstRequest = f.routes[action](request('shared', 'goal-1', 'owner-1', { model: 'gpt-5.6-fast' }), first.res);
    try {
      await Promise.race([entered.promise, firstRequest]);
      const persisted = await current(f.database);
      assert.equal(persisted.desired_state, 'paused');
      assert.equal((await receipts(f.database)).length, 1, 'receipt is committed before the provider stop');
      const conflicting = response();
      await f.routes.cancel(request('shared'), conflicting.res);
      assert.deepEqual(conflicting.state, { status: 409, body: conflictMessage });
      assert.equal((await current(f.database)).desired_state, 'paused');
      assert.equal((await current(f.database)).result_state, null);
      assert.deepEqual(f.stopped, [{ task: 'goal-task-1', reason: holdReason }]);
      assert.equal(f.publication.mock.callCount(), 0, 'conflicting request did not publish');
    } finally { release.resolve(); await firstRequest; }
    assert.equal(first.state.status, 200);
    assert.equal((await receipts(f.database))[0].operation, action === 'pause' ? 'goal.pause' : 'goal.model');
    assert.equal((await current(f.database)).control_generation, action === 'pause' ? 0 : 1);
    assert.equal(f.queued.length, 0);
  });
}

for (const agentType of ['codex', 'opencode'] as const) {
  test(`${agentType} resume commits one receipt and generation before queueing; cancel with its key conflicts`, { timeout: 10_000 }, async t => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture(t, { enqueue: async () => { entered.resolve(); await release.promise; } });
    await f.database('goals').insert({ ...goal, goal_id: 'goal-1', current_task_id: 'goal-task-1', agent_type: agentType,
      desired_state: 'paused', paused_at: '2026-12-01T10:00:00Z', pause_confirmed_at: '2026-12-01T10:00:00Z' });
    const first = response();
    const firstRequest = f.routes.resume(request('shared'), first.res);
    try {
      await Promise.race([entered.promise, firstRequest]);
      const [receipt] = await receipts(f.database);
      assert.equal(receipt.operation, 'goal.resume');
      assert.equal(receipt.kind, agentType === 'codex' ? 'control' : 'resume');
      assert.equal(receipt.state, agentType === 'codex' ? 'delivered' : 'pending');
      assert.equal((await current(f.database)).run_generation, 3);
      const conflicting = response();
      await f.routes.cancel(request('shared'), conflicting.res);
      assert.deepEqual(conflicting.state, { status: 409, body: conflictMessage });
      const repeat = response();
      await f.routes.resume(request('shared'), repeat.res);
      assert.equal(repeat.state.status, 200);
      assert.deepEqual(f.queued, ['goal-goal-1-3']);
      assert.deepEqual(f.stopped, []);
      assert.equal((await current(f.database)).desired_state, 'running');
      assert.equal((await current(f.database)).control_generation, 1);
      assert.equal((await receipts(f.database)).length, 1);
    } finally { release.resolve(); await firstRequest; }
    assert.equal(first.state.status, 200);
  });
}

for (const raced of [false, true]) {
  test(`a ${raced ? 'raced' : 'matching'} model receipt finishes a confirmed boundary after a stop failure, not a later run`, { timeout: 10_000 }, async t => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture(t, { stop: async () => { throw new Error('test model stop unavailable'); } });
    const registry = AgentRegistry.getInstance();
    let validations = 0;
    t.mock.method(registry, 'ensureInitialized', async () => {
      if (raced && ++validations === 1) { entered.resolve(); await release.promise; }
    });
    t.mock.method(registry, 'getAgentById', () => ({ config: { id: 'agent-1', alias: 'opencode', type: 'opencode',
      supportedModels: ['gpt-5.6', 'gpt-5.6-fast'] } } as never));
    await f.database('goals').insert({ ...goal, goal_id: 'goal-1', current_task_id: 'goal-task-1' });
    const modelRequest = () => request('model-retry', 'goal-1', 'owner-1', { model: 'gpt-5.6-fast' });
    const retry = response();
    // In the raced case the retrier already passed the initial key lookup and
    // is waiting on model validation before the winner inserts the receipt.
    const waiting = raced ? f.routes.requestModel(modelRequest(), retry.res) : undefined;
    try {
      if (waiting) await Promise.race([entered.promise, waiting]);
      await assert.rejects(f.routes.requestModel(modelRequest(), response().res), /test model stop unavailable/);
      const [receipt] = await receipts(f.database);
      assert.deepEqual([receipt.kind, receipt.state, receipt.delivered_generation, receipt.delivered_claim], ['control', 'delivered', 2, 'claim-2']);
      const paused = await current(f.database);
      assert.equal(paused.desired_state, 'paused');
      assert.equal(Boolean(paused.resume_requested), true);
      assert.equal(paused.pause_confirmed_at, null);
      assert.equal(paused.control_generation, 1);
      await f.database('goals').where({ goal_id: 'goal-1' }).update({ pause_confirmed_at: '2026-12-01T10:01:00Z' });
      if (waiting) { release.resolve(); await waiting; }
      else await f.routes.requestModel(modelRequest(), retry.res);
      assert.equal(retry.state.status, 200);
      const resumed = await current(f.database);
      assert.equal(resumed.desired_state, 'running');
      assert.equal(resumed.run_generation, 3);
      assert.equal(resumed.control_generation, 1, 'replay must not submit another model control');
      assert.equal(Boolean(resumed.resume_requested), false);
      assert.equal((await receipts(f.database)).length, 1);
      assert.deepEqual(f.queued, ['goal-goal-1-3']);
      assert.deepEqual(f.stopped, [{ task: 'goal-task-1', reason: 'goal_control_boundary' }]);
      // A later run may have another confirmed resume boundary for the same
      // model. The old model receipt does not authorize work on that run.
      await f.database('goals').where({ goal_id: 'goal-1' }).update({
        desired_state: 'paused', resume_requested: true, pause_confirmed_at: '2026-12-01T10:02:00Z',
      });
      const stale = response();
      await f.routes.requestModel(modelRequest(), stale.res);
      assert.equal(stale.state.status, 200);
      const later = await current(f.database);
      assert.equal(later.desired_state, 'paused');
      assert.equal(later.run_generation, 3);
      assert.equal(later.control_generation, 1);
      assert.deepEqual(f.queued, ['goal-goal-1-3']);
      assert.equal(f.stopped.length, 1);
    } finally { release.resolve(); await waiting; }
  });
}

test('a rejected goal control does not consume the key; a committed cancel retries stop without creating another receipt', async t => {
  let fail = true;
  const f = await fixture(t, { stop: async () => { if (fail) { fail = false; throw new Error('test stop unavailable'); } } });
  await f.database('goals').insert({ ...goal, goal_id: 'goal-1', current_task_id: 'goal-task-1' });
  const invalid = response();
  await f.routes.resume(request('retry'), invalid.res);
  assert.equal(invalid.state.status, 409);
  assert.deepEqual(await receipts(f.database), []);
  await assert.rejects(f.routes.cancel(request('retry'), response().res), /test stop unavailable/);
  assert.equal((await current(f.database)).desired_state, 'cancelled');
  assert.equal((await current(f.database)).result_state, null);
  assert.equal((await receipts(f.database)).length, 1);
  const replay = response();
  await f.routes.cancel(request('retry'), replay.res);
  assert.equal(replay.state.status, 200);
  assert.equal((await current(f.database)).result_state, 'cancelled');
  assert.equal((await receipts(f.database)).length, 1);
  assert.equal(f.stopped.length, 2);
});

test('control receipt owner scope preserves independent owners and refuses existing create/checkpoint keys', async t => {
  const f = await fixture(t);
  await f.database('goals').insert([
    { ...goal, goal_id: 'goal-1', current_task_id: 'goal-task-1', create_idempotency_key: 'create-used', claimed_at: null },
    { ...goal, goal_id: 'goal-2', current_task_id: 'goal-task-2', claimed_at: null },
    { ...goal, goal_id: 'goal-3', current_task_id: 'goal-task-3', owner_id: 'owner-2', claimed_at: null },
  ]);
  await f.database('goal_checkpoints').insert({ checkpoint_id: 'checkpoint-1', goal_id: 'goal-1', owner_id: 'owner-1', idempotency_key: 'checkpoint-used',
    operation: 'goal.checkpoint', payload_hash: 'hash', kind: 'manual', requested_generation: 2 });
  for (const key of ['create-used', 'checkpoint-used']) {
    const result = response();
    await f.routes.pause(request(key), result.res);
    assert.deepEqual(result.state, { status: 409, body: conflictMessage });
  }
  assert.equal((await current(f.database)).desired_state, 'running');
  assert.deepEqual(await receipts(f.database), []);
  const first = response();
  await f.routes.pause(request('shared'), first.res);
  assert.equal(first.state.status, 200);
  const otherGoal = response();
  await f.routes.pause(request('shared', 'goal-2'), otherGoal.res);
  assert.deepEqual(otherGoal.state, { status: 409, body: conflictMessage });
  assert.equal((await current(f.database, 'goal-2')).desired_state, 'running');
  const otherOwner = response();
  await f.routes.pause(request('shared', 'goal-3', 'owner-2'), otherOwner.res);
  assert.equal(otherOwner.state.status, 200);
  assert.equal((await receipts(f.database)).length, 1);
  assert.equal((await receipts(f.database, 'owner-2')).length, 1);
  assert.deepEqual(f.stopped, []);
});
