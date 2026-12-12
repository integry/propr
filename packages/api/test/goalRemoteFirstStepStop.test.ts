import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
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

/**
 * A remote (Sprites / Fly Machines) Pi goal step reports its session only
 * after the run returns, so during the first step no session ID is saved yet.
 * Pause, model change and input must still stop that step: its assigned
 * session comes back with the interrupted run and the next step resumes it.
 * On Docker, Pi saves the session ID early in the first step, and the routes
 * keep waiting for it (the worker stops the step once it is durable).
 */

let database: Knex;
const stopped: Array<{ taskId: string; cancellationReason?: string }> = [];
const queued: Array<Record<string, unknown>> = [];
let runtime = 'fly-machines';

function request(params: Record<string, string>, body: unknown, key: string): Request {
    return {
        user: { id: 'owner-1', username: 'alice' }, params, body, method: 'POST',
        get: (header: string) => header.toLowerCase() === 'idempotency-key' ? key : undefined,
    } as unknown as Request;
}

function response() {
    const state: { status: number; body?: unknown } = { status: 200 };
    const res = {
        status(code: number) { state.status = code; return this; },
        json(body: unknown) { state.body = body; return this; },
        send(body?: unknown) { state.body = body; return this; },
    } as unknown as Response;
    return { res, state };
}

before(async () => {
    database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    for (const migrate of [createGoals, hardenGoals, addGoalCheckpoints, addGoalCheckpointDeclarations, addGoalTitles,
        addGoalAttachments, addGoalInputDisplayBody, createGoalBlockers, createGoalEvents, addDraftLifecycle]) {
        await migrate(database);
    }
    await database.schema.createTable('task_history', table => {
        table.increments('id'); table.string('task_id'); table.string('state'); table.timestamp('timestamp');
    });
    await database.schema.createTable('tasks', table => { table.string('task_id').primary(); });
    await database.schema.createTable('llm_executions', table => { table.string('execution_id').primary(); table.string('task_id'); });
    await database.schema.createTable('llm_execution_details', table => { table.string('execution_id'); });
    mock.method(getEventPublisher(), 'publishGoalUpdate', async () => true);
    const registry = AgentRegistry.getInstance();
    mock.method(registry, 'ensureInitialized', async () => {});
    mock.method(registry, 'getAgentById', (agentId: string) => ({ config: {
        id: agentId, alias: 'pi', type: 'pi', runtime, defaultModel: 'pi-anthropic/claude-opus-5-5',
        supportedModels: ['pi-anthropic/claude-opus-5-5', 'pi-anthropic/claude-sonnet-5-5'],
    } } as never));
});

after(async () => {
    mock.restoreAll();
    await database.destroy();
    await closeConnection();
    await closeEventPublisher();
});

beforeEach(() => {
    stopped.length = 0;
    queued.length = 0;
});

function routes() {
    return createGoalRoutes({
        db: database,
        taskQueue: { getJobs: async () => [], add: async (_name: string, data: Record<string, unknown>) => { queued.push(data); } } as never,
        redisClient: withLiveOutputReads({ get: async () => null, del: async () => 1 }) as never,
        stopExecution: async (taskId, options) => {
            stopped.push({ taskId, cancellationReason: options.cancellationReason });
            return { success: true, containerStopped: false, removedQueuedJobs: 0, abortSignalled: true } as never;
        },
        getCapabilities: async () => [],
        uploadIdentity: async () => [],
        processAttachments: async () => [],
        removeTemporaryUploads: async () => {},
    });
}

/** A Pi goal whose first step is claimed and running: no session ID is saved yet. */
async function firstStepGoal(goalId: string) {
    await database('goals').insert({
        goal_id: goalId, owner_id: 'owner-1', owner_login: 'alice', repository: 'acme/repo', title: 'Ship it', objective: 'Ship it',
        launch_strategy: 'direct', initial_prompt: '/goal Ship it', agent_id: 'pi-agent', agent_alias: 'pi', agent_type: 'pi',
        requested_model: 'pi-anthropic/claude-opus-5-5', desired_state: 'running', run_generation: 1, run_claim: `claim-${goalId}`,
        current_task_id: `task-${goalId}`, claimed_at: new Date().toISOString(), session_id: null,
        branch_name: `goal/${goalId}`, worktree_path: `/worktrees/${goalId}`,
        artifact_stats: JSON.stringify({ issues: 0, openIssues: 0, pullRequests: 0, openPullRequests: 0 }),
        artifacts_checked_at: '2000-01-01T00:00:00.000Z',
    });
}

const controls = {
    pause: { send: (goalId: string) => routes().pause(request({ goalId }, {}, `pause-${goalId}`), response().res), reason: 'goal_paused' },
    'model change': {
        send: (goalId: string) => routes().requestModel(request({ goalId }, { model: 'pi-anthropic/claude-sonnet-5-5' }, `model-${goalId}`), response().res),
        reason: 'goal_control_boundary',
    },
    input: {
        send: (goalId: string) => routes().input(request({ goalId }, { message: 'Add STRINGS_VERSION.' }, `input-${goalId}`), response().res),
        reason: 'goal_control_boundary',
    },
} as const;

for (const remote of ['fly-machines', 'sprites']) {
    for (const [name, control] of Object.entries(controls)) {
        test(`${name === 'input' ? 'an' : 'a'} ${name} during the first ${remote} step stops it for a resume of its assigned session`, async () => {
            runtime = remote;
            const goalId = `${remote}-${name.replace(' ', '-')}`;
            await firstStepGoal(goalId);
            await control.send(goalId);
            assert.deepEqual(stopped, [{ taskId: `task-${goalId}`, cancellationReason: control.reason }]);
            const goal = await database('goals').where({ goal_id: goalId }).first();
            assert.equal(goal.desired_state, 'paused');
            assert.equal(goal.pause_confirmed_at, null, 'the worker confirms the pause once the interrupted step returned');
            assert.equal(goal.run_claim, `claim-${goalId}`, 'the running step keeps its claim, so it can save its session');
            assert.equal(Boolean(goal.resume_requested), name !== 'pause');
            if (name === 'input') {
                const input = await database('goal_inputs').where({ goal_id: goalId, operation: 'goal.input' }).first();
                assert.equal(input.state, 'pending', 'the input waits for the resumed session');
            }
            assert.deepEqual(queued, [], 'no new step starts before the interrupted one returns its session');
        });
    }
}

test('on Docker a pause or model change during the first step still waits for the saved session ID', async () => {
    runtime = 'docker';
    for (const name of ['pause', 'model change'] as const) {
        const goalId = `docker-${name.replace(' ', '-')}`;
        await firstStepGoal(goalId);
        await controls[name].send(goalId);
        assert.deepEqual(stopped, []);
        assert.equal((await database('goals').where({ goal_id: goalId }).first()).desired_state, 'paused');
    }
});

test('on Docker an input during the first step stays queued for the worker, which stops once the session ID is saved', async () => {
    runtime = 'docker';
    await firstStepGoal('docker-input');
    await controls.input.send('docker-input');
    assert.deepEqual(stopped, []);
    const goal = await database('goals').where({ goal_id: 'docker-input' }).first();
    assert.equal(goal.desired_state, 'running');
    assert.equal(goal.control_generation, 1);
    assert.equal((await database('goal_inputs').where({ goal_id: 'docker-input', operation: 'goal.input' }).first()).state, 'pending');
});
