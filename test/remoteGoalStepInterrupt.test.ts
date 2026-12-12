import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import type { GoalJobData } from '../packages/core/src/goalExports.ts';
import {
  acknowledgeWholeSessionInput, executePreparedGoal, handleStoppedGoal, pauseStalledGoalStep, prepareGoalAttemptInputs, processGoalJob, scheduleFurtherWork,
} from '../src/jobs/processGoalJob.ts';
import { fencedGoal } from '../src/jobs/goalAttemptState.ts';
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

/**
 * A remote Antigravity invocation whose conversation store could not be saved
 * (for example because it is too large) fails the same way on every retry: the
 * correction it carried stays pending, so an automatic continuation would send
 * the same correction into the same failure again.
 */
async function antigravityGoalWithCorrection(id: string) {
  const job: GoalJobData = { goalId: id, taskId: `task-${id}`, repoOwner: 'acme', repoName: 'repo', generation: 4, claimId: `claim-${id}` };
  await db('goal_inputs').where({ goal_id: id }).delete();
  await db('goals').where({ goal_id: id }).delete();
  await db('goals').insert({
    goal_id: id, owner_id: 'owner-1', owner_login: 'alice', repository: 'acme/repo', objective: 'Ship it',
    launch_strategy: 'direct', initial_prompt: '/goal Ship it', agent_id: 'antigravity-agent', agent_alias: 'antigravity',
    agent_type: 'antigravity', requested_model: 'antigravity-gemini-4-carbon', desired_state: 'running', current_task_id: job.taskId,
    run_generation: job.generation, run_claim: job.claimId, claimed_at: db.fn.now(),
    session_id: 'conversation-1', conversation_id: 'conversation-1', worktree_path: '/tmp/goal-agy',
  });
  await db('goal_inputs').insert({ input_id: `correction-${id}`, goal_id: id, owner_id: 'owner-1', kind: 'input',
    idempotency_key: `correction-${id}`, operation: 'goal.input', payload_hash: 'hash', message: 'Also handle negative numbers.' });
  const goal = await db('goals').where({ goal_id: id }).first() as GoalRow;
  return { job, goal };
}

function antigravityWorker(job: GoalJobData, goal: GoalRow, result: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const enqueue = mock.fn(async () => true);
  const finalize = mock.fn(async () => true);
  const markFailed = mock.fn(async () => ({ state: 'failed' }));
  const deps = {
    claim: async () => goal,
    withHeartbeat: async (_job: GoalJobData, operation: () => Promise<unknown>) => operation(),
    prepare: async () => ({ ready: true, value: { goal, agent: {}, githubToken: 't', worktree: { worktreePath: '/tmp/goal-agy', branchName: 'goal/agy' }, pendingInput: null } }),
    execute: async () => result,
    result: {
      loadGoal: async (goalId: string) => await db('goals').where({ goal_id: goalId }).first() ?? null,
      fencedGoal, acknowledgeInput: acknowledgeWholeSessionInput, recordMetrics: async () => {},
      handleStopped: async () => null, saveProviderResult: async () => ({}),
      // The production retry decision, with only the queue replaced.
      scheduleFurtherWork: (data: GoalJobData, latest: GoalRow, attempt: never, checkpoint?: boolean) =>
        scheduleFurtherWork(data, latest, attempt, checkpoint, enqueue as never),
      publishCheckpoint: async () => assert.fail('no checkpoint'), rejectCheckpoint: async () => assert.fail('no checkpoint'),
      publishVisualPreviews: async () => {}, finalizeGoal: finalize, markTaskReconciled: async () => {},
      stateManager: () => ({ markTaskCompleted: async () => assert.fail('not completed'), markTaskFailed: markFailed }),
      ...overrides,
    },
  };
  return { deps, enqueue, finalize, markFailed };
}

const unsavedStore = 'Could not save the Antigravity conversation store returned by the remote goal invocation: goal session archive is too large';

test('a remote Antigravity step whose store could not be saved fails without queuing a retry, and its correction stays pending', async () => {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const { job, goal } = await antigravityGoalWithCorrection('agy-unsaved-store');
    const { deps, enqueue, finalize, markFailed } = antigravityWorker(job, goal,
      { ...base, modelUsed: 'antigravity-gemini-4-carbon', error: unsavedStore, exitCode: 1, goalSessionUnusable: true });
    assert.deepEqual(await processGoalJob({ data: job } as never, deps as never), { status: 'failed', goalId: goal.goal_id });
    assert.equal(enqueue.mock.callCount(), 0, `attempt ${attempt} schedules no automatic retry`);
    assert.deepEqual(finalize.mock.calls[0].arguments.slice(1), ['failed', unsavedStore], 'the goal fails, so Continue is available');
    assert.equal(markFailed.mock.callCount(), 1);
    const correction = await db('goal_inputs').where({ input_id: 'correction-agy-unsaved-store' }).first();
    assert.equal(correction.state, 'pending', 'the correction is not acknowledged, so Continue replays it');
  }
});

test('without the unusable-session signal the same failure would queue the same correction again', async () => {
  // Guards the regression above: the pending correction alone drives an automatic continuation.
  const { job, goal } = await antigravityGoalWithCorrection('agy-unsaved-store-control');
  const { deps, enqueue } = antigravityWorker(job, goal, { ...base, error: unsavedStore, exitCode: 1 });
  assert.deepEqual(await processGoalJob({ data: job } as never, deps as never), { status: 'continuing' });
  assert.equal(enqueue.mock.callCount(), 1);
});

/**
 * A step stopped before Antigravity started never reaches the point where a
 * started step settles controls. A requeued step must have a new control
 * request to act on; otherwise every attempt stops the same way and loops.
 */
const taskStates = () => {
  const updates: Array<{ taskId: string; state: string; reason?: string }> = [];
  return {
    updates,
    manager: {
      updateTaskState: async (taskId: string, state: string, options: { reason?: string } = {}) => { updates.push({ taskId, state, reason: options.reason }); return {} as never; },
      markTaskCancelled: async (taskId: string) => { updates.push({ taskId, state: 'cancelled' }); return { state: 'cancelled' } as never; },
    },
  };
};

const notStarted = { ...base, modelUsed: 'antigravity-gemini-4-carbon', error: 'The goal step was stopped at its boundary before Antigravity started', goalStepNotStarted: true };

function stalledStepWorker(job: GoalJobData, goal: GoalRow, beforeFallbackPause: () => Promise<void> = async () => {}) {
  const states = taskStates();
  // One queue for every path, so a test counts each requeue once.
  const enqueue = (...args: unknown[]) => (worker.enqueue as (...a: unknown[]) => Promise<boolean>)(...args);
  const worker: ReturnType<typeof antigravityWorker> = antigravityWorker(job, goal, notStarted, {
    handleStopped: (data: GoalJobData, stoppedGoal: GoalRow, latest: GoalRow | null, options = {}) =>
      handleStoppedGoal(data, stoppedGoal, latest, { ...options, stateManager: states.manager as never, enqueue: enqueue as never }),
    pauseStalledStep: async (data: GoalJobData, stalled: GoalRow, latest: GoalRow) => {
      // The worker has read `latest`; an operator request can still land before its write.
      await beforeFallbackPause();
      return pauseStalledGoalStep(data, stalled, latest, { stateManager: states.manager as never, enqueue: enqueue as never });
    },
  });
  return { ...worker, states };
}

for (const step of ['first', 'later'] as const) {
  test(`a ${step} step that never started with no new control request pauses the goal instead of requeueing it`, async () => {
    const { job, goal } = await antigravityGoalWithCorrection(`agy-stalled-${step}`);
    if (step === 'first') await db('goals').where({ goal_id: goal.goal_id }).update({ session_id: null, conversation_id: null });
    // The previous step already acted on the request that stopped it: nothing new since this attempt was prepared.
    const prepared = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
    const { deps, enqueue, finalize, states } = stalledStepWorker(job, prepared);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const outcome = await processGoalJob({ data: job } as never, deps as never);
      if (attempt === 1) assert.deepEqual(outcome, { status: 'paused', reason: 'goal_step_not_started_without_control' });
      else assert.deepEqual(outcome, { status: 'paused' }, 'the paused goal stays paused');
    }
    assert.equal(enqueue.mock.callCount(), 0, 'no attempt is requeued');
    assert.equal(finalize.mock.callCount(), 0);
    const paused = await db('goals').where({ goal_id: goal.goal_id }).first();
    assert.equal(paused.desired_state, 'paused');
    assert.ok(paused.pause_confirmed_at, 'the pause is confirmed, so Resume is available');
    assert.ok(!paused.resume_requested, 'the goal waits for the operator');
    assert.match(states.updates[0].reason ?? '', /stopped before its agent started, but no pause, input or model change was requested/);
    const correction = await db('goal_inputs').where({ input_id: `correction-agy-stalled-${step}` }).first();
    assert.equal(correction.state, 'pending', 'the input stays pending for the resume');
  });

  test(`a ${step} step that never started for a new input requeues once with the input`, async () => {
    const { job, goal } = await antigravityGoalWithCorrection(`agy-new-input-${step}`);
    if (step === 'first') await db('goals').where({ goal_id: goal.goal_id }).update({ session_id: null, conversation_id: null });
    const prepared = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
    // The input arrived after the attempt was prepared, and stopped it before agy started.
    await db('goals').where({ goal_id: goal.goal_id }).update({ control_generation: db.raw('control_generation + 1') });
    const { deps, enqueue } = stalledStepWorker(job, prepared);
    assert.deepEqual(await processGoalJob({ data: job } as never, deps as never), { status: 'continuing' });
    assert.equal(enqueue.mock.callCount(), 1);
    assert.equal((await db('goals').where({ goal_id: goal.goal_id }).first()).desired_state, 'running');
  });
}

for (const [label, setup, settled] of [
  ['an early pause is acknowledged, since the goal did pause', { pending: false, resumeRequested: false }, true],
  ['an early pause with a queued input leaves the input\'s request pending until the goal resumes with it', { pending: true, resumeRequested: false }, false],
] as const) {
  test(`a step that never started: ${label}`, async () => {
    const id = `agy-early-${setup.pending ? 'input' : 'pause'}`;
    const { job, goal } = await antigravityGoalWithCorrection(id);
    if (!setup.pending) await db('goal_inputs').where({ goal_id: id }).delete();
    await db('goals').where({ goal_id: id }).update({
      session_id: null, conversation_id: null, desired_state: 'paused', resume_requested: setup.resumeRequested,
      control_generation: 1, control_ack_generation: 0,
    });
    const paused = await db('goals').where({ goal_id: id }).first() as GoalRow;
    const { deps, enqueue } = stalledStepWorker(job, paused);
    const outcome = await processGoalJob({ data: job } as never, deps as never);
    assert.deepEqual(outcome, { status: 'paused' });
    const after = await db('goals').where({ goal_id: id }).first();
    assert.ok(after.pause_confirmed_at);
    assert.equal(Number(after.control_ack_generation), settled ? 1 : 0);
    if (setup.pending) assert.equal((await db('goal_inputs').where({ goal_id: id }).first()).state, 'pending');
    assert.equal(enqueue.mock.callCount(), 0, 'a pause waits for the operator');
  });
}

/**
 * The fallback pause is decided from a read of the goal. A Cancel or model
 * change saved between that read and the write keeps the same generation and
 * claim, so the write must also be fenced on what was read, and the request
 * that won must be acted on. These run the real writes against SQLite.
 */
test('a Cancel that lands just before the stalled-step fallback pause still ends the goal as cancelled', async () => {
  const { job, goal } = await antigravityGoalWithCorrection('agy-stalled-cancel-race');
  const prepared = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
  // The cancel route's write for a claimed goal: same generation and claim.
  const cancel = async () => {
    const changed = await db('goals').where({
      goal_id: goal.goal_id, owner_id: goal.owner_id, run_generation: goal.run_generation, run_claim: goal.run_claim,
    }).whereNull('result_state').update({ desired_state: 'cancelled', paused_at: null, updated_at: db.fn.now() });
    assert.equal(changed, 1);
  };
  const { deps, enqueue, finalize, states } = stalledStepWorker(job, prepared, cancel);
  assert.deepEqual(await processGoalJob({ data: job } as never, deps as never), { status: 'cancelled' });
  const after = await db('goals').where({ goal_id: goal.goal_id }).first();
  assert.equal(after.desired_state, 'cancelled', 'the fallback pause did not overwrite the Cancel');
  assert.equal(after.result_state, 'cancelled', 'the cancellation is finalized');
  assert.deepEqual(states.updates.map(update => update.state), ['cancelled'], 'the task is cancelled, not paused');
  assert.equal(enqueue.mock.callCount(), 0);
  assert.equal(finalize.mock.callCount(), 0);
});

test('a model change that lands just before the stalled-step fallback pause keeps its queued resume and requeues', async () => {
  const { job, goal } = await antigravityGoalWithCorrection('agy-stalled-model-race');
  const prepared = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
  // The model route's write for a running, claimed goal: same generation and claim.
  const changeModel = async () => {
    const changed = await db('goals').where({
      goal_id: goal.goal_id, owner_id: goal.owner_id, run_generation: goal.run_generation, run_claim: goal.run_claim,
    }).whereNull('result_state').update({
      requested_model: 'antigravity-claude-sonnet-5-5', control_generation: db.raw('control_generation + 1'),
      desired_state: 'paused', paused_at: db.fn.now(), pause_confirmed_at: null, resume_requested: true, updated_at: db.fn.now(),
    });
    assert.equal(changed, 1);
  };
  const { deps, enqueue, finalize } = stalledStepWorker(job, prepared, changeModel);
  assert.deepEqual(await processGoalJob({ data: job } as never, deps as never), { status: 'paused' });
  const after = await db('goals').where({ goal_id: goal.goal_id }).first();
  assert.ok(after.resume_requested, 'the queued resume is kept');
  assert.equal(after.requested_model, 'antigravity-claude-sonnet-5-5');
  assert.ok(after.pause_confirmed_at, 'the boundary is confirmed for the resume');
  assert.equal(Number(after.control_ack_generation), Number(prepared.control_ack_generation), 'the model change waits for the resumed step');
  assert.equal(enqueue.mock.callCount(), 1, 'the resume with the new model is queued');
  assert.equal(finalize.mock.callCount(), 0);
});

test('an input that lands just before the stalled-step fallback pause on a running goal requeues with it', async () => {
  const { job, goal } = await antigravityGoalWithCorrection('agy-stalled-input-race');
  const prepared = await db('goals').where({ goal_id: goal.goal_id }).first() as GoalRow;
  const { deps, enqueue } = stalledStepWorker(job, prepared, async () => {
    await db('goals').where({ goal_id: goal.goal_id, desired_state: 'running' })
      .update({ control_generation: db.raw('control_generation + 1') });
  });
  assert.deepEqual(await processGoalJob({ data: job } as never, deps as never), { status: 'continuing' });
  assert.equal((await db('goals').where({ goal_id: goal.goal_id }).first()).desired_state, 'running');
  assert.equal(enqueue.mock.callCount(), 1);
});
