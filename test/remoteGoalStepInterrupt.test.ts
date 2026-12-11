import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import type { GoalJobData } from '../packages/core/src/goalExports.ts';
import { acknowledgeWholeSessionInput, executePreparedGoal, prepareGoalAttemptInputs, processGoalJob } from '../src/jobs/processGoalJob.ts';
import type { GoalRow } from '../src/jobs/goalAttemptState.ts';

/**
 * A remote (Sprites / Fly Machines) goal step interrupted for a pause, input
 * or model change resumes only from the session state it returned and saved.
 * Without usable state the goal fails clearly; a step stopped before its agent
 * started pauses as usual. Neither acknowledges the step's input.
 */

let db: typeof import('../packages/core/src/db/connection.ts')['db'];

before(async () => {
  const connection = await import('../packages/core/src/db/connection.ts');
  await connection.runMigrations();
  db = connection.db;
});

after(async () => {
  const { closeConnection } = await import('../packages/core/src/db/connection.ts');
  const { closeStateManager } = await import('../packages/core/src/utils/workerStateManager.ts');
  const { closeEventPublisher } = await import('../packages/core/src/utils/eventPublisher.ts');
  await closeStateManager();
  await closeConnection();
  await closeEventPublisher();
});

const base = { success: false, modelUsed: 'pi', executionTimeMs: 1, logs: '', modifiedFiles: [] };

async function piGoalWithInput(id: string) {
  const job: GoalJobData = { goalId: id, taskId: `task-${id}`, repoOwner: 'acme', repoName: 'repo', generation: 2, claimId: `claim-${id}` };
  await db('goals').where({ goal_id: id }).delete();
  await db('goals').insert({
    goal_id: id, owner_id: 'owner-1', owner_login: 'alice', repository: 'acme/repo', objective: 'Ship it',
    launch_strategy: 'direct', initial_prompt: '/goal Ship it', agent_id: 'pi-agent', agent_alias: 'pi',
    agent_type: 'pi', requested_model: 'pi-anthropic/claude-opus-5-5', desired_state: 'paused', current_task_id: job.taskId,
    run_generation: job.generation, run_claim: job.claimId, claimed_at: db.fn.now(), session_id: 'session-1',
  });
  await db('goal_inputs').insert({ input_id: `input-${id}`, goal_id: id, owner_id: 'owner-1',
    idempotency_key: `input-${id}`, operation: 'goal.input', payload_hash: 'hash', message: 'Add STRINGS_VERSION.' });
  const goal = await db('goals').where({ goal_id: id }).first() as GoalRow;
  const pendingInput = await db('goal_inputs').where({ input_id: `input-${id}` }).first();
  return { job, goal, pendingInput };
}

for (const [flag, label] of [['goalSessionUnusable', 'returned no usable session'], ['goalStepNotStarted', 'never started']] as const) {
  test(`the input of a step that ${label} stays pending`, async () => {
    const { job, goal, pendingInput } = await piGoalWithInput(`ack-${flag}`);
    await acknowledgeWholeSessionInput(job, { goal, pendingInput } as never, { ...base, [flag]: true } as never);
    assert.equal((await db('goal_inputs').where({ input_id: pendingInput.input_id }).first()).state, 'pending');
    await acknowledgeWholeSessionInput(job, { goal, pendingInput } as never, base as never);
    assert.equal((await db('goal_inputs').where({ input_id: pendingInput.input_id }).first()).state, 'delivered', 'a step that saved its session delivers it');
  });
}

function dependencies(goal: Record<string, unknown>, result: Record<string, unknown>) {
  const finalize = mock.fn(async () => true);
  const markFailed = mock.fn(async () => ({ state: 'failed' }));
  const handleStopped = mock.fn(async () => ({ status: goal.desired_state === 'cancelled' ? 'cancelled' : 'paused' }));
  const acknowledgeInput = mock.fn(async () => {});
  return {
    finalize, markFailed, handleStopped, acknowledgeInput,
    deps: {
      claim: async () => goal,
      withHeartbeat: async (_job: GoalJobData, operation: () => Promise<unknown>) => operation(),
      prepare: async () => ({ ready: true, value: { goal, agent: {}, githubToken: 't', worktree: { worktreePath: '/tmp/w', branchName: 'goal/x' }, pendingInput: null } }),
      execute: async () => result,
      result: {
        loadGoal: async () => goal, fencedGoal: async () => goal, acknowledgeInput, recordMetrics: async () => {},
        handleStopped, saveProviderResult: async () => ({}), scheduleFurtherWork: async () => null,
        publishCheckpoint: async () => assert.fail('no checkpoint'), rejectCheckpoint: async () => assert.fail('no checkpoint'),
        finalizeGoal: finalize, markTaskReconciled: async () => {},
        stateManager: () => ({ markTaskCompleted: async () => assert.fail('not completed'), markTaskFailed: markFailed }),
      },
    },
  };
}

const data: GoalJobData = { goalId: 'goal-x', taskId: 'task-x', repoOwner: 'acme', repoName: 'repo', generation: 3, claimId: 'claim-x' };
const pausedGoal = {
  goal_id: data.goalId, owner_id: 'owner-1', repository: 'acme/repo', launch_strategy: 'direct', agent_type: 'pi',
  desired_state: 'paused', result_state: null, current_task_id: data.taskId, session_id: 'session-1',
  run_generation: data.generation, run_claim: data.claimId, resume_requested: true,
};

test('a paused goal whose interrupted remote step returned no usable session fails instead of resuming older state', async () => {
  const error = 'The remote goal step did not return its Pi session state, so the goal cannot resume it';
  const { deps, finalize, markFailed, handleStopped } = dependencies(pausedGoal, { ...base, error, goalSessionUnusable: true });
  assert.deepEqual(await processGoalJob({ data } as never, deps as never), { status: 'failed', goalId: data.goalId });
  assert.equal(handleStopped.mock.callCount(), 0, 'the goal is not paused for a resume');
  assert.deepEqual(finalize.mock.calls[0].arguments.slice(1), ['failed', error]);
  assert.match((markFailed.mock.calls[0].arguments[1] as Error).message, /did not return its Pi session state/);
});

test('a cancelled goal whose step returned no usable session still ends as cancelled', async () => {
  const { deps, finalize } = dependencies({ ...pausedGoal, desired_state: 'cancelled' }, { ...base, goalSessionUnusable: true });
  assert.deepEqual(await processGoalJob({ data } as never, deps as never), { status: 'cancelled' });
  assert.equal(finalize.mock.callCount(), 0);
});

test('a step stopped before its agent started pauses at the boundary as usual', async () => {
  const { deps, finalize, handleStopped } = dependencies(pausedGoal, { ...base, goalStepNotStarted: true });
  assert.deepEqual(await processGoalJob({ data } as never, deps as never), { status: 'paused' });
  assert.equal(handleStopped.mock.callCount(), 1);
  assert.equal(finalize.mock.callCount(), 0);
});

for (const runtime of ['sprites', 'fly-machines']) {
  test(`${runtime}: a first step stopped during its clone or setup pauses instead of failing, and its input stays pending`, async () => {
    // Nothing ran: Pi printed nothing and returned no session, and the goal has no saved session yet.
    const firstStep = { ...pausedGoal, session_id: null };
    const result = { ...base, error: 'The goal step was stopped at its boundary before Pi started', goalStepNotStarted: true };
    const { deps, finalize, markFailed, handleStopped } = dependencies(firstStep, result);
    assert.deepEqual(await processGoalJob({ data } as never, deps as never), { status: 'paused' });
    assert.equal(handleStopped.mock.callCount(), 1);
    assert.equal(finalize.mock.callCount(), 0, 'the goal does not fail');
    assert.equal(markFailed.mock.callCount(), 0);

    const { job, goal, pendingInput } = await piGoalWithInput(`setup-stop-${runtime}`);
    await db('goals').where({ goal_id: goal.goal_id }).update({ session_id: null });
    const unsaved = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
    await acknowledgeWholeSessionInput(job, { goal: unsaved, pendingInput } as never, result as never);
    await acknowledgeWholeSessionInput(job, { goal, pendingInput } as never, result as never);
    assert.equal((await db('goal_inputs').where({ input_id: pendingInput.input_id }).first()).state, 'pending');
  });
}

test('an input sent during a remote first step goes into the session that step was assigned, not a new one', async () => {
  // The interrupted first step returned and saved its assigned session; the goal paused and its next step was claimed.
  const { job, goal } = await piGoalWithInput('first-step-input');
  await db('goal_inputs').where({ input_id: 'input-first-step-input' }).update({ kind: 'input' });
  await db('goals').where({ goal_id: goal.goal_id }).update({ desired_state: 'running', session_id: 'assigned-session' });
  const next = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
  const calls: Array<Record<string, unknown>> = [];
  const agent = { executeTask: async (options: Record<string, unknown>) => { calls.push(options); return { ...base, success: true }; } };
  const inputs = await prepareGoalAttemptInputs(next);
  await executePreparedGoal(job, {
    goal: next, agent, githubToken: 't', worktree: { worktreePath: '/tmp/goal-first-step-input', branchName: 'goal/x' }, ...inputs,
  } as never);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeSessionId, 'assigned-session');
  assert.equal(calls[0].prompt, 'Add STRINGS_VERSION.', 'the step carries the input, not the objective again');
});
