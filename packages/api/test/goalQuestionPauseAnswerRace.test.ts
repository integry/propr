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
 * A remote Claude or Codex goal step that ends on a question pauses the goal.
 * An answer whose request read the goal as running, and was saved only after
 * that pause, must still resume the goal: the worker's pause could not see it.
 */

let database: Knex;
const queued: Array<Record<string, unknown>> = [];
let beforeInputSaved: (goalId: string) => Promise<void> = async () => {};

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
        id: agentId, alias: 'claude', type: 'claude', runtime: 'fly-machines', defaultModel: 'claude-opus-5-5', supportedModels: ['claude-opus-5-5'],
    } } as never));
});

after(async () => {
    mock.restoreAll();
    await database.destroy();
    await closeConnection();
    await closeEventPublisher();
});

beforeEach(() => { queued.length = 0; });

function routes() {
    return createGoalRoutes({
        db: database,
        taskQueue: { getJobs: async () => [], add: async (_name: string, data: Record<string, unknown>) => { queued.push(data); } } as never,
        redisClient: withLiveOutputReads({ get: async () => null, del: async () => 1 }) as never,
        stopExecution: async () => ({ success: true, containerStopped: false, removedQueuedJobs: 0, abortSignalled: true }) as never,
        getCapabilities: async () => [],
        // Runs after the route read the goal and before it saves the input.
        uploadIdentity: async () => { await beforeInputSaved(currentGoal); return []; },
        processAttachments: async () => [],
        removeTemporaryUploads: async () => {},
    });
}

let currentGoal = '';

async function runningGoal(goalId: string, agentType: 'claude' | 'codex') {
    currentGoal = goalId;
    await database('goals').insert({
        goal_id: goalId, owner_id: 'owner-1', owner_login: 'alice', repository: 'acme/repo', title: 'Ship it', objective: 'Ship it',
        launch_strategy: 'direct', initial_prompt: '/goal Ship it', agent_id: `${agentType}-agent`, agent_alias: agentType, agent_type: agentType,
        requested_model: 'claude-opus-5-5', desired_state: 'running', run_generation: 1, run_claim: `claim-${goalId}`,
        current_task_id: `task-${goalId}`, claimed_at: new Date().toISOString(), session_id: `session-${goalId}`,
        branch_name: `goal/${goalId}`, worktree_path: `/worktrees/${goalId}`,
        artifact_stats: JSON.stringify({ issues: 0, openIssues: 0, pullRequests: 0, openPullRequests: 0 }),
        artifacts_checked_at: '2000-01-01T00:00:00.000Z',
    });
}

/** The worker's question pause, as `awaitOperator` writes it; `confirmed` once the attempt has also ended. */
function questionPause(confirmed: boolean) {
    return async (goalId: string) => {
        await database('goals').where({ goal_id: goalId }).update({
            desired_state: 'paused', paused_at: database.fn.now(), resume_requested: false,
            pause_confirmed_at: confirmed ? database.fn.now() : null,
        });
    };
}

for (const agentType of ['claude', 'codex'] as const) {
    test(`a ${agentType} answer saved after the question paused the goal resumes it once the attempt ends`, async () => {
        const goalId = `${agentType}-answer-unconfirmed`;
        await runningGoal(goalId, agentType);
        beforeInputSaved = questionPause(false);
        const { res, state } = response();
        await routes().input(request({ goalId }, { message: 'Yes, keep it.' }, `answer-${goalId}`), res);
        assert.equal(state.status, 200, JSON.stringify(state.body));
        const goal = await database('goals').where({ goal_id: goalId }).first();
        assert.equal(goal.desired_state, 'paused');
        assert.equal(Boolean(goal.resume_requested), true, 'the attempt confirms the pause and enqueues the requested resume');
        assert.deepEqual(queued, []);
        const input = await database('goal_inputs').where({ goal_id: goalId, operation: 'goal.input' }).first();
        assert.equal(input.state, 'pending');
    });

    test(`a ${agentType} answer saved after the question pause was confirmed starts the continuation at once`, async () => {
        const goalId = `${agentType}-answer-confirmed`;
        await runningGoal(goalId, agentType);
        beforeInputSaved = questionPause(true);
        const { res, state } = response();
        await routes().input(request({ goalId }, { message: 'Yes, keep it.' }, `answer-${goalId}`), res);
        assert.equal(state.status, 200, JSON.stringify(state.body));
        const goal = await database('goals').where({ goal_id: goalId }).first();
        assert.equal(goal.desired_state, 'running');
        assert.equal(goal.run_generation, 2);
        assert.deepEqual(queued.map(job => job.goalId), [goalId]);
    });
}

test('an answer that reaches a still-running goal only signals the running step', async () => {
    const goalId = 'claude-answer-running';
    await runningGoal(goalId, 'claude');
    beforeInputSaved = async () => {};
    const before = await database('goals').where({ goal_id: goalId }).first();
    await routes().input(request({ goalId }, { message: 'Yes, keep it.' }, `answer-${goalId}`), response().res);
    const goal = await database('goals').where({ goal_id: goalId }).first();
    assert.equal(goal.desired_state, 'running');
    assert.equal(goal.control_generation, before.control_generation + 1);
    assert.equal(Boolean(goal.resume_requested), false);
    assert.deepEqual(queued, []);
});
