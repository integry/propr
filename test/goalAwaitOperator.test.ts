import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, mock } from 'node:test';

// A remote goal step that ends on a question pauses the goal for the answer.
// The pause and the check for an already-queued answer are one write, so an
// answer saved after the protocol's own read never stays behind a pause.
test('the question pause loses to an answer queued after the question opened, and to a stop', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'goal-await-operator-'));
  process.env.DB_FILENAME = join(directory, 'propr.sqlite');
  const { db, closeConnection, closeEventPublisher, getEventPublisher } = await import('@propr/core');
  const { createGoalExecutionControl } = await import('../src/jobs/goalAttemptState.ts');
  mock.method(getEventPublisher(), 'publishGoalUpdate', async () => true);
  try {
    await db.migrate.latest({ directory: fileURLToPath(new URL('../packages/core/src/db/migrations/', import.meta.url)) });
    const goalId = '22222222-2222-4222-8222-222222222222';
    await db('goals').insert({
      goal_id: goalId, owner_id: 'owner-1', owner_login: 'owner', repository: 'acme/web', title: 'Ship',
      objective: 'o', launch_strategy: 'direct', initial_prompt: 'p', agent_id: 'claude', agent_alias: 'claude',
      agent_type: 'claude', requested_model: 'm', desired_state: 'running', current_task_id: 'task-1',
      run_generation: 1, run_claim: 'claim-1',
    });
    const job = { goalId, taskId: 'task-1', generation: 1, claimId: 'claim-1', repoOwner: 'acme', repoName: 'web' };
    const control = createGoalExecutionControl(job);
    const addInput = async (id: string, state = 'pending') => {
      await db('goal_inputs').insert({
        input_id: id, idempotency_key: id, payload_hash: 'hash', goal_id: goalId, owner_id: 'owner-1',
        kind: 'input', operation: 'goal.input', message: `answer ${id}`, state,
      });
      return Number((await db('goal_inputs').where({ input_id: id }).first('sequence')).sequence);
    };
    const desiredState = async () => (await db('goals').where({ goal_id: goalId }).first('desired_state')).desired_state;

    // An input from before the question is not its answer.
    const boundary = await addInput('before');
    await addInput('answer');
    assert.equal(await control.awaitOperator!(boundary), 'answered');
    assert.equal(await desiredState(), 'running', 'the queued answer keeps the goal running for the next step');

    // With no answer queued, the goal pauses.
    await db('goal_inputs').where({ input_id: 'answer' }).update({ state: 'delivered' });
    assert.equal(await control.awaitOperator!(boundary), 'paused');
    assert.equal(await desiredState(), 'paused');

    // A pause, cancel or other stop that won keeps its own state.
    assert.equal(await control.awaitOperator!(boundary), 'stopped');
    assert.equal(await desiredState(), 'paused');
  } finally {
    await closeConnection();
    await closeEventPublisher();
    await rm(directory, { recursive: true, force: true });
  }
});
