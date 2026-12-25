/* eslint-disable max-lines -- goal route regressions share one database and route fixture */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsExtra from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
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
import { GOAL_CREATION_CONTRACT } from '@propr/shared';
import { createGoalRoutes } from '../routes/goalRoutes.js';
import { withLiveOutputReads } from './liveOutputRedisFake.js';

function request(userId: string, params: Record<string, string> = {}, body: unknown = {}): Request {
    return {
        user: { id: userId, username: userId }, params, body, method: 'GET',
        get: () => undefined,
    } as unknown as Request;
}

function response() {
    const state: { status: number; body?: unknown; headers: Record<string, string> } = { status: 200, headers: {} };
    const res = {
        status(code: number) { state.status = code; return this; },
        json(body: unknown) { state.body = body; return this; },
        send(body?: unknown) { state.body = body; return this; },
        setHeader(name: string, value: string) { state.headers[name.toLowerCase()] = value; return this; },
    } as unknown as Response;
    return { res, state };
}

test('goal routes keep metadata owner-scoped and queue ordinary input on the same task/session', async () => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    const published: Array<{ goalId: string; desiredState?: string; resultState?: string; ownerId?: string }> = [];
    const publication = mock.method(getEventPublisher(), 'publishGoalUpdate', async payload => {
        const stored = await database('goals').where({ goal_id: payload.goalId }).first();
        published.push({ goalId: payload.goalId, desiredState: stored?.desired_state,
            resultState: stored?.result_state, ownerId: payload.ownerId });
        return true;
    });
    const queued: Array<{ name: string; data: Record<string, unknown>; options: { jobId: string } }> = [];
    const stopped: string[] = [];
    const stopAttempts = new Map<string, number>();
    const capabilityRequests: Array<{ force?: boolean } | undefined> = [];
    let attachmentProcessCount = 0;
    try {
        await createGoals(database);
        await hardenGoals(database);
        await addGoalCheckpoints(database);
        await addGoalCheckpointDeclarations(database);
        await addGoalTitles(database);
        await addGoalAttachments(database);
        await addGoalInputDisplayBody(database);
        await createGoalBlockers(database);
        await createGoalEvents(database);
        await addDraftLifecycle(database);
        await database.schema.createTable('task_history', table => {
            table.increments('id');
            table.string('task_id');
            table.string('state');
            table.timestamp('timestamp');
        });
        await database.schema.createTable('tasks', table => {
            table.string('task_id').primary();
        });
        await database.schema.createTable('llm_executions', table => {
            table.string('execution_id').primary();
            table.string('task_id');
        });
        await database.schema.createTable('llm_execution_details', table => {
            table.string('execution_id');
        });
        const common = {
            owner_login: 'alice', repository: 'acme/repo', title: 'Ship Reliable Goal Delivery', objective: 'Ship it',
            launch_strategy: 'direct', initial_prompt: '/goal Ship it\n\nSaved policy',
            agent_id: 'agent-1', agent_alias: 'opencode', agent_type: 'opencode', requested_model: 'gpt-5.6',
            desired_state: 'paused', run_generation: 2, run_claim: 'claim-2', session_id: 'thread-1',
            branch_name: 'goal/ship-it', worktree_path: '/worktrees/goal-1',
            pause_confirmed_at: new Date().toISOString(),
            artifact_stats: JSON.stringify({ issues: 0, openIssues: 0, pullRequests: 0, openPullRequests: 0 }),
            artifacts_checked_at: '2000-01-01T00:00:00.000Z',
        };
        await database('goals').insert([
            { ...common, goal_id: 'goal-1', owner_id: 'owner-1', current_task_id: 'goal-task-1' },
            { ...common, goal_id: 'goal-2', owner_id: 'owner-2', current_task_id: 'goal-task-2' },
            {
                ...common, goal_id: 'goal-3', owner_id: 'owner-2', current_task_id: 'goal-task-3',
                desired_state: 'running', pause_confirmed_at: null, claimed_at: new Date().toISOString(),
            },
            {
                ...common, goal_id: 'goal-4', owner_id: 'owner-2', current_task_id: 'goal-task-4',
                desired_state: 'running', pause_confirmed_at: null, claimed_at: new Date().toISOString(),
            },
            {
                ...common, goal_id: 'goal-5', owner_id: 'owner-2', current_task_id: 'goal-task-5',
                desired_state: 'running', pause_confirmed_at: null, claimed_at: new Date().toISOString(),
            },
            {
                ...common, goal_id: 'goal-6', owner_id: 'owner-2', current_task_id: 'goal-task-6',
                desired_state: 'running', pause_confirmed_at: null, claimed_at: null, session_id: null,
            },
            {
                ...common, goal_id: 'goal-7', owner_id: 'owner-2', current_task_id: 'goal-task-7',
                agent_alias: 'codex', agent_type: 'codex',
            },
            {
                ...common, goal_id: 'goal-8', owner_id: 'owner-2', current_task_id: 'goal-task-8',
                launch_strategy: 'orchestrate', desired_state: 'running', pause_confirmed_at: null,
                claimed_at: new Date().toISOString(),
            },
            {
                ...common, goal_id: 'goal-9', owner_id: 'owner-2', current_task_id: 'goal-task-9',
                desired_state: 'running', pause_confirmed_at: null, claimed_at: new Date().toISOString(),
            },
        ]);
        await database('tasks').insert({ task_id: 'goal-task-9' });
        await database('task_history').insert({ task_id: 'goal-task-9', state: 'claude_execution', timestamp: new Date().toISOString() });
        await database('llm_executions').insert({ execution_id: 'goal-execution-9', task_id: 'goal-task-9' });
        await database('llm_execution_details').insert({ execution_id: 'goal-execution-9' });
        const routes = createGoalRoutes({
            db: database,
            taskQueue: {
                getJobs: async () => [],
                add: async (name: string, data: Record<string, unknown>, options: { jobId: string }) => {
                    queued.push({ name, data, options });
                },
            } as never,
            redisClient: withLiveOutputReads({
                get: async (key: string) => key === 'agent:output:goal-task-1' ? [
                    JSON.stringify({ type: 'assistant', timestamp: '2026-09-02T20:00:00Z', message: {
                        content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [
                            { id: 'todo-1', content: 'Inspect API', status: 'completed' },
                            { id: 'todo-2', content: 'Run tests', status: 'in_progress' },
                        ] } }], usage: { input_tokens: 12, output_tokens: 4 },
                    } }),
                ].join('\n') : null,
                del: async () => 1,
            }) as never,
            stopExecution: async taskId => {
                stopped.push(taskId);
                const attempt = (stopAttempts.get(taskId) ?? 0) + 1;
                stopAttempts.set(taskId, attempt);
                return (taskId === 'goal-task-2' || taskId === 'goal-task-9') && attempt === 1
                    ? { success: true, containerStopped: false, removedQueuedJobs: 0, abortSignalled: true } as never
                    : { success: true, containerStopped: true, removedQueuedJobs: 0 } as never;
            },
            getCapabilities: async options => {
                capabilityRequests.push(options);
                return [{
                    agentId: 'agent-1',
                    agentAlias: 'agent-1',
                    agentType: 'claude',
                    goalCapable: true,
                    lifecycle: null,
                    controls: { liveInput: false, inputAtBoundary: true, modelAtBoundary: true, pauseAtBoundary: true },
                }, {
                    agentId: 'codex-agent',
                    agentAlias: 'codex-agent',
                    agentType: 'codex',
                    goalCapable: true,
                    lifecycle: null,
                    controls: { liveInput: true, inputAtBoundary: true, modelAtBoundary: true, pauseAtBoundary: true },
                }];
            },
            generateTitle: async () => 'Preview-enabled goal',
            uploadIdentity: async files => files.map(file => ({ name: file.originalname, size: file.size })),
            processAttachments: async (files, goalId) => {
                attachmentProcessCount += files.length;
                return files.map((file, index) => ({
                    id: `attachment-${index + 1}`,
                    originalName: file.originalname,
                    storedPath: `/tmp/git-processor/goal-attachments/${goalId}/attachment-${index + 1}.webp`,
                    mimeType: file.mimetype,
                    size: file.size,
                    tokenEstimate: 12,
                    type: 'image' as const,
                }));
            },
            removeTemporaryUploads: async () => undefined,
            loadVisualPreviewSettings: async () => ({
                enabled: true,
                types: ['image'],
                instructions: 'Capture the completed dashboard.',
            }),
            getOctokit: async () => ({
                request: async (endpoint: string) => endpoint.includes('/pulls/{pull_number}')
                    ? { data: { body: [
                        '<!-- propr-visual-preview -->',
                        '## Visual preview',
                        '',
                        '### Dashboard',
                        '',
                        '![Dashboard](https://github.com/user-attachments/assets/preview-1)',
                        '',
                        'Current dashboard state.',
                      ].join('\n') } }
                    : { data: {} },
            }) as never,
        });

        const listed = response();
        await routes.list(request('owner-1'), listed.res);
        assert.equal(listed.state.status, 200);
        const listedGoals = (listed.state.body as { goals: Array<{ id: string; title: string; launchStrategy: string; initialPrompt: string; liveSummary: { currentTask: string; todos: unknown[]; tokenUsage: { input_tokens: number } } }> }).goals;
        assert.deepEqual(listedGoals.map(goal => goal.id), ['goal-1']);
        assert.equal(listedGoals[0].launchStrategy, 'direct');
        assert.equal(listedGoals[0].title, 'Ship Reliable Goal Delivery');
        assert.equal(listedGoals[0].initialPrompt, '/goal Ship it\n\nSaved policy');
        assert.equal(listedGoals[0].liveSummary.currentTask, 'Run tests');
        assert.equal(listedGoals[0].liveSummary.todos.length, 2);
        assert.equal(listedGoals[0].liveSummary.tokenUsage.input_tokens, 12);
        assert.equal((await database('goals').where({ goal_id: 'goal-1' }).first()).artifacts_checked_at, '2000-01-01T00:00:00.000Z');

        await database('goals').where({ goal_id: 'goal-1' }).update({ final_pr_number: 42 });
        const previews = response();
        await routes.previews(request('owner-1', { goalId: 'goal-1' }), previews.res);
        assert.deepEqual(previews.state.body, {
            previews: [{
                type: 'image',
                title: 'Dashboard',
                description: 'Current dashboard state.',
                url: 'https://github.com/user-attachments/assets/preview-1',
            }],
        });

        const invalidStrategy = response();
        await routes.create(request('owner-1', {}, {
            repository: 'acme/repo', objective: 'Ship it', agentId: 'agent-1', model: 'gpt-5.6',
            launchStrategy: 'planner',
        }), invalidStrategy.res);
        assert.equal(invalidStrategy.state.status, 400);
        assert.deepEqual(invalidStrategy.state.body, { error: 'launchStrategy must be direct or orchestrate' });

        const invalidCheckpointInterval = response();
        await routes.create(request('owner-1', {}, {
            repository: 'acme/repo', objective: 'Ship it', agentId: 'agent-1', model: 'gpt-5.6',
            launchStrategy: 'direct', checkpointIntervalMinutes: 4,
        }), invalidCheckpointInterval.res);
        assert.equal(invalidCheckpointInterval.state.status, 400);
        assert.match((invalidCheckpointInterval.state.body as { error: string }).error, /integer from 5 to 120/);

        const orchestratedCheckpointInterval = response();
        await routes.create(request('owner-1', {}, {
            repository: 'acme/repo', objective: 'Ship it', agentId: 'agent-1', model: 'gpt-5.6',
            launchStrategy: 'orchestrate', checkpointIntervalMinutes: 15,
        }), orchestratedCheckpointInterval.res);
        assert.equal(orchestratedCheckpointInterval.state.status, 400);
        assert.match((orchestratedCheckpointInterval.state.body as { error: string }).error, /only applies to direct goals/);

        const registry = AgentRegistry.getInstance();
        mock.method(registry, 'ensureInitialized', async () => {});
        mock.method(registry, 'getAgentById', (agentId: string) => ({ config: {
            id: agentId, alias: agentId, type: agentId === 'codex-agent' ? 'codex' : 'claude',
            supportedModels: ['gpt-5.6', 'gpt-5.6-fast'],
        } } as never));
        const recheckRequest = request('owner-1');
        (recheckRequest as unknown as { query: Record<string, string> }).query = { recheck: 'true' };
        const rechecked = response();
        await routes.capabilities(recheckRequest, rechecked.res);
        assert.equal(rechecked.state.status, 200);
        assert.deepEqual(capabilityRequests, [{ force: true }]);
        const capabilityLimits = (rechecked.state.body as { agents: Array<{ agentType: string; objectiveMaxCharacters: number | null }> }).agents;
        assert.equal(capabilityLimits.find(agent => agent.agentType === 'codex')?.objectiveMaxCharacters, 3_994);
        assert.equal(capabilityLimits.find(agent => agent.agentType === 'claude')?.objectiveMaxCharacters, 4_000);

        const oversizedCodexPrompt = response();
        const oversizedCodexRequest = request('owner-1', {}, {
            repository: 'acme/repo', objective: '😀'.repeat(4_000), agentId: 'codex-agent', model: 'gpt-5.6',
            launchStrategy: 'direct',
        });
        oversizedCodexRequest.get = () => 'oversized-codex-prompt';
        await routes.create(oversizedCodexRequest, oversizedCodexPrompt.res);
        assert.equal(oversizedCodexPrompt.state.status, 400);
        assert.match((oversizedCodexPrompt.state.body as { error: string }).error, /Final Codex goal prompt/);

        const previewGoalRequest = request('owner-1', {}, {
            repository: 'acme/repo', objective: 'Ship the preview', agentId: 'agent-1', model: 'gpt-5.6',
            launchStrategy: 'direct',
        });
        previewGoalRequest.get = () => 'preview-goal';
        const previewGoal = response();
        await routes.create(previewGoalRequest, previewGoal.res);
        assert.equal(previewGoal.state.status, 201);
        const previewGoalId = (previewGoal.state.body as { goal: { id: string } }).goal.id;
        const storedPreviewPrompt = (await database('goals').where({ goal_id: previewGoalId }).first()).initial_prompt;
        const storedPreviewContext = await database('goal_inputs').where({ goal_id: previewGoalId }).first();
        assert.equal(storedPreviewPrompt, '/goal Ship the preview');
        assert.equal(storedPreviewContext.kind, 'context');
        assert.equal(storedPreviewContext.operation, 'goal.context');
        assert.equal(storedPreviewContext.state, 'pending');
        assert.match(storedPreviewContext.message, /VISUAL PREVIEW REQUIREMENT/);
        assert.match(storedPreviewContext.message, /Capture the completed dashboard/);
        assert.match(storedPreviewContext.message, /already-open draft PR at checkpoint boundaries/);
        queued.length = 0;

        const creation = (rechecked.state.body as { creation: typeof GOAL_CREATION_CONTRACT }).creation;
        assert.deepEqual(creation, GOAL_CREATION_CONTRACT);
        assert.deepEqual(creation.maxParallelTasks, { min: 1, max: 32 });
        assert.equal(creation.ultrafix.grantsMerge, false);

        const createWith = async (key: string, options: Record<string, unknown>, files: Express.Multer.File[] = []) => {
            const created = response();
            const createOptionsRequest = request('owner-1', {}, {
                repository: 'acme/repo', objective: 'Ship options', agentId: 'agent-1', model: 'gpt-5.6',
                launchStrategy: 'direct', ...options,
            });
            createOptionsRequest.get = () => key;
            createOptionsRequest.files = files;
            await routes.create(createOptionsRequest, created.res);
            return created.state;
        };
        for (const maxParallelTasks of [0, 33, 1.5]) {
            const rejected = await createWith(`parallel-${maxParallelTasks}`, { maxParallelTasks });
            assert.equal(rejected.status, 400, `maxParallelTasks ${maxParallelTasks}`);
            assert.deepEqual(rejected.body, { error: 'maxParallelTasks must be an integer from 1 to 32' });
        }
        const rejectedUltrafix = await createWith('ultrafix-string', { ultrafix: 'yes' });
        assert.equal(rejectedUltrafix.status, 400);
        const unsupportedModel = await createWith('unsupported-model', { model: 'unknown-model' });
        assert.equal(unsupportedModel.status, 400);
        assert.equal(await database('goals').where({ create_idempotency_key: 'unsupported-model' }).first(), undefined);
        for (const maxParallelTasks of [1, 8, 9, 32]) {
            const accepted = await createWith(`parallel-${maxParallelTasks}`, { maxParallelTasks });
            assert.equal(accepted.status, 201, `maxParallelTasks ${maxParallelTasks}: ${JSON.stringify(accepted.body)}`);
            const stored = await database('goals').where({ create_idempotency_key: `parallel-${maxParallelTasks}` }).first();
            assert.equal(stored.max_parallel_tasks, maxParallelTasks);
        }

        const ultrafixGoal = await createWith('ultrafix-enabled', { ultrafix: true, maxParallelTasks: 32 });
        assert.equal(ultrafixGoal.status, 201);
        const ultrafixRow = await database('goals').where({ create_idempotency_key: 'ultrafix-enabled' }).first();
        assert.equal(Boolean(ultrafixRow.ultrafix), true);
        const ultrafixContext = await database('goal_inputs').where({ goal_id: ultrafixRow.goal_id, kind: 'context' }).first();
        assert.match(ultrafixContext.message, /Ultrafix policy: Enabled/);
        assert.match(ultrafixContext.message, /Run at most 32 implementation tasks/);
        const queuedBeforeRetry = queued.length;
        const ultrafixRetry = await createWith('ultrafix-enabled', { ultrafix: true, maxParallelTasks: 32 });
        assert.equal(ultrafixRetry.status, 200);
        assert.equal((ultrafixRetry.body as { goal: { id: string } }).goal.id, ultrafixRow.goal_id);
        const ultrafixChanged = await createWith('ultrafix-enabled', { ultrafix: false, maxParallelTasks: 32 });
        assert.equal(ultrafixChanged.status, 409);
        assert.equal(queued.length, queuedBeforeRetry);
        assert.equal(await database('goals').where({ create_idempotency_key: 'ultrafix-enabled' }).count({ count: '*' }).first()
            .then(row => Number(row?.count)), 1);

        for (const [key, options] of [['ultrafix-omitted', {}], ['ultrafix-false', { ultrafix: false }]] as const) {
            assert.equal((await createWith(key, options)).status, 201);
            const disabledRow = await database('goals').where({ create_idempotency_key: key }).first();
            assert.equal(Boolean(disabledRow.ultrafix), false);
            const disabledContext = await database('goal_inputs').where({ goal_id: disabledRow.goal_id, kind: 'context' }).first();
            assert.match(disabledContext.message, /Ultrafix policy: Disabled/);
        }
        // Omitted and explicit false share one payload identity.
        assert.equal((await createWith('ultrafix-omitted', { ultrafix: false })).status, 200);
        queued.length = 0;

        await database('goals').where({ goal_id: 'goal-1' }).update({
            create_idempotency_key: 'create-key-1',
            create_idempotency_operation: 'goal.create',
            create_payload_hash: 'different-payload',
        });
        const mismatchedCreate = response();
        const createRequest = request('owner-1', {}, {
            repository: 'acme/repo', objective: 'Different goal', agentId: 'agent-1', model: 'gpt-5.6',
            launchStrategy: 'direct',
        });
        createRequest.get = () => 'create-key-1';
        await routes.create(createRequest, mismatchedCreate.res);
        assert.equal(mismatchedCreate.state.status, 409);

        const hidden = response();
        await routes.get(request('owner-1', { goalId: 'goal-2' }), hidden.res);
        assert.equal(hidden.state.status, 404);

        const taskHidden = response();
        let nextCalled = false;
        await routes.requireGoalTaskOwnership(
            request('owner-2', { taskId: 'goal-task-1' }),
            taskHidden.res,
            () => { nextCalled = true; },
        );
        assert.equal(taskHidden.state.status, 404);
        assert.equal(nextCalled, false);

        const genericMutation = response();
        const mutationRequest = request('owner-1', { taskId: 'goal-task-1' });
        mutationRequest.method = 'POST';
        await routes.requireGoalTaskOwnership(mutationRequest, genericMutation.res, () => { nextCalled = true; });
        assert.equal(genericMutation.state.status, 409);

        const metricHidden = response();
        await routes.requireGoalTaskOwnership(
            request('owner-2', { correlationId: 'goal-1' }), metricHidden.res, () => { nextCalled = true; },
        );
        assert.equal(metricHidden.state.status, 404);

        const continued = response();
        const inputRequest = request('owner-1', { goalId: 'goal-1' }, { message: 'Focus on the API first.' });
        inputRequest.get = () => 'owner-input-1';
        await routes.input(inputRequest, continued.res);
        assert.equal(continued.state.status, 200);
        assert.equal(queued.length, 1);
        assert.equal(queued[0].name, 'processGoal');
        assert.deepEqual(queued[0].options, { jobId: 'goal-goal-1-3', attempts: 1 });
        assert.deepEqual({ ...queued[0].data, claimId: undefined }, {
            goalId: 'goal-1', taskId: 'goal-task-1', repoOwner: 'acme', repoName: 'repo',
            generation: 3, claimId: undefined, recovery: false,
        });
        assert.equal(typeof queued[0].data.claimId, 'string');
        const savedInput = await database('goal_inputs').where({ goal_id: 'goal-1' }).first();
        assert.equal(savedInput.message, 'Focus on the API first.');
        assert.equal(savedInput.display_message, 'Focus on the API first.');
        assert.equal(savedInput.attachment_count, 0);
        assert.equal(savedInput.state, 'pending');
        const duplicateInput = response();
        await routes.input(inputRequest, duplicateInput.res);
        assert.equal(duplicateInput.state.status, 200);
        assert.equal(queued.length, 1);
        assert.equal(Number((await database('goal_inputs').where({ goal_id: 'goal-1' }).count('* as count').first()).count), 1);
        const mismatchedInput = response();
        const mismatchedRequest = request('owner-1', { goalId: 'goal-1' }, { message: 'A different payload.' });
        mismatchedRequest.get = () => 'owner-input-1';
        await routes.input(mismatchedRequest, mismatchedInput.res);
        assert.equal(mismatchedInput.state.status, 409);
        const missingKeyInput = response();
        await routes.input(request('owner-1', { goalId: 'goal-1' }, { message: 'No key.' }), missingKeyInput.res);
        assert.equal(missingKeyInput.state.status, 400);
        const updated = await database('goals').where({ goal_id: 'goal-1' }).first();
        assert.equal(updated.session_id, 'thread-1');
        assert.equal(updated.current_task_id, 'goal-task-1');
        assert.equal(updated.worktree_path, '/worktrees/goal-1');
        assert.equal(updated.desired_state, 'running');

        const attachmentInput = request('owner-2', { goalId: 'goal-8' }, { message: 'Match the attached reference.' });
        attachmentInput.get = () => 'owner-attachment-input-1';
        attachmentInput.files = [{ originalname: '日本 résumé.png', mimetype: 'image/png', size: 128 }] as Express.Multer.File[];
        const attachmentResponse = response();
        await routes.input(attachmentInput, attachmentResponse.res);
        assert.equal(attachmentResponse.state.status, 200);
        const storedAttachmentInput = await database('goal_inputs').where({ goal_id: 'goal-8' }).first();
        assert.match(storedAttachmentInput.message, /Match the attached reference/);
        assert.match(storedAttachmentInput.message, /日本 résumé\.png/);
        assert.match(storedAttachmentInput.message, /\/tmp\/git-processor\/goal-attachments\/goal-8/);
        assert.equal(storedAttachmentInput.display_message, 'Match the attached reference.');
        assert.equal(storedAttachmentInput.attachment_count, 1);
        assert.equal(JSON.parse((await database('goals').where({ goal_id: 'goal-8' }).first()).attachments).length, 1);
        await routes.input(attachmentInput, response().res);
        assert.equal(attachmentProcessCount, 1);
        // Only the synthetic attachment read is mocked: exercise the owner-
        // scoped download handler with the persisted Unicode display name.
        const read = mock.method(fsExtra, 'readFile', async (file: unknown) => {
            assert.equal(file, '/tmp/git-processor/goal-attachments/goal-8/attachment-1.webp');
            return Buffer.from('synthetic goal attachment');
        });
        try {
            const downloaded = response();
            await routes.attachment(request('owner-2', { goalId: 'goal-8', attachmentId: 'attachment-1' }), downloaded.res);
            assert.equal(downloaded.state.status, 200);
            assert.equal(downloaded.state.headers['content-type'], 'image/png');
            const disposition = downloaded.state.headers['content-disposition'];
            assert.match(disposition, /^[\x20-\x7e]+$/);
            assert.equal(decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(disposition)![1]), '日本 résumé.png');
            assert.deepEqual(downloaded.state.body, Buffer.from('synthetic goal attachment'));
            const denied = response();
            await routes.attachment(request('owner-1', { goalId: 'goal-8', attachmentId: 'attachment-1' }), denied.res);
            assert.equal(denied.state.status, 404);
            assert.equal(read.mock.callCount(), 1);
        } finally { read.mock.restore(); }

        const runningWholeSessionInput = response();
        const runningInputRequest = request('owner-2', { goalId: 'goal-3' }, { message: 'Apply this at a safe boundary.' });
        runningInputRequest.get = () => 'owner-running-input-1';
        await routes.input(runningInputRequest, runningWholeSessionInput.res);
        assert.equal(runningWholeSessionInput.state.status, 200);
        const boundary = await database('goals').where({ goal_id: 'goal-3' }).first();
        assert.equal(boundary.desired_state, 'paused');
        assert.equal(Boolean(boundary.resume_requested), true);
        assert.equal(boundary.control_generation, 1);
        assert.ok(stopped.includes('goal-task-3'));

        const preSessionInput = response();
        const preSessionRequest = request('owner-2', { goalId: 'goal-6' }, { message: 'Keep the initial goal, then apply this correction.' });
        preSessionRequest.get = () => 'owner-pre-session-input-1';
        await routes.input(preSessionRequest, preSessionInput.res);
        assert.equal(preSessionInput.state.status, 200);
        const preSessionBoundary = await database('goals').where({ goal_id: 'goal-6' }).first();
        assert.equal(preSessionBoundary.desired_state, 'running');
        assert.equal(preSessionBoundary.run_generation, 2);
        assert.equal(preSessionBoundary.control_generation, 1);
        assert.equal(stopped.includes('goal-task-6'), false);
        assert.equal((await database('goal_inputs').where({ goal_id: 'goal-6' }).first()).state, 'pending');

        const nativeResume = response();
        const nativeResumeRequest = request('owner-2', { goalId: 'goal-7' });
        nativeResumeRequest.get = () => 'owner-native-resume-1';
        await routes.resume(nativeResumeRequest, nativeResume.res);
        assert.equal(nativeResume.state.status, 200);
        assert.equal(queued.length, 2);
        const nativeResumeRecord = await database('goal_inputs').where({ goal_id: 'goal-7', operation: 'goal.resume' }).first();
        assert.equal(nativeResumeRecord.kind, 'control');
        assert.equal(nativeResumeRecord.state, 'delivered');
        assert.equal(nativeResumeRecord.message, '');

        const pauseRequest = request('owner-2', { goalId: 'goal-4' });
        pauseRequest.get = () => 'owner-pause-1';
        await routes.pause(pauseRequest, response().res);
        await routes.pause(pauseRequest, response().res);
        assert.equal(stopped.filter(taskId => taskId === 'goal-task-4').length, 2);

        const modelRequest = request('owner-2', { goalId: 'goal-5' }, { model: 'gpt-5.6-fast' });
        modelRequest.get = () => 'owner-model-1';
        await routes.requestModel(modelRequest, response().res);
        const modelBoundary = await database('goals').where({ goal_id: 'goal-5' }).first();
        assert.equal(modelBoundary.requested_model, 'gpt-5.6-fast');
        assert.equal(modelBoundary.desired_state, 'paused');
        assert.equal(Boolean(modelBoundary.resume_requested), true);
        assert.equal(modelBoundary.control_generation, 1);
        assert.ok(stopped.includes('goal-task-5'));

        const cancelled = response();
        const cancelRequest = request('owner-2', { goalId: 'goal-2' });
        cancelRequest.get = () => 'owner-cancel-1';
        await routes.cancel(cancelRequest, cancelled.res);
        assert.equal((await database('goals').where({ goal_id: 'goal-2' }).first()).result_state, null);
        await routes.cancel(cancelRequest, cancelled.res);
        assert.equal(cancelled.state.status, 200);
        assert.ok(stopped.includes('goal-task-2'));
        assert.equal(stopped.filter(taskId => taskId === 'goal-task-2').length, 2);
        assert.equal((await database('goals').where({ goal_id: 'goal-2' }).first()).result_state, 'cancelled');

        // Finished/reconciled goals may have had their checkout reclaimed.
        // Every continuation entry point must keep the terminal generation fixed.
        const terminalBefore = await database('goals').where({ goal_id: 'goal-5' }).first();
        await database('goals').where({ goal_id: 'goal-5' }).update({ result_state: 'completed', desired_state: 'paused', worktree_path: '/missing/reclaimed-checkout' });
        const queuedBeforeTerminal = queued.length;
        for (const action of ['resume', 'input'] as const) {
            const terminalRequest = request('owner-2', { goalId: 'goal-5' }, { message: 'continue' });
            terminalRequest.get = () => `terminal-${action}`;
            const rejected = response();
            await routes[action](terminalRequest, rejected.res);
            assert.equal(rejected.state.status, 409);
        }
        assert.equal(queued.length, queuedBeforeTerminal);
        assert.equal((await database('goals').where({ goal_id: 'goal-5' }).first()).run_generation, terminalBefore.run_generation);

        const hiddenDelete = response();
        await routes.remove(request('owner-1', { goalId: 'goal-9' }), hiddenDelete.res);
        assert.equal(hiddenDelete.state.status, 404);
        assert.ok(await database('goals').where({ goal_id: 'goal-9' }).first());

        const stoppingDelete = response();
        await routes.remove(request('owner-2', { goalId: 'goal-9' }), stoppingDelete.res);
        assert.equal(stoppingDelete.state.status, 409);
        assert.equal((await database('goals').where({ goal_id: 'goal-9' }).first()).desired_state, 'cancelled');

        // A Pi session store the worker cannot remove keeps the goal, so deleting it again retries the removal.
        const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-route-pi-sessions-'));
        const previousSessionsRoot = process.env.PI_GOAL_SESSIONS_PATH;
        process.env.PI_GOAL_SESSIONS_PATH = sessionsRoot;
        const sessionDir = path.join(sessionsRoot, 'goal-9');
        fs.mkdirSync(sessionDir);
        fs.writeFileSync(path.join(sessionDir, '2026-11-28_session-1.jsonl'), '{}\n');
        try {
            const realRm = fs.promises.rm;
            const deniedRm = mock.method(fs.promises, 'rm', async (target: fs.PathLike, options?: fs.RmOptions) => {
                if (String(target) === sessionDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
                return realRm(target, options);
            });
            const denied = response();
            try {
                await routes.remove(request('owner-2', { goalId: 'goal-9' }), denied.res);
            } finally {
                deniedRm.mock.restore();
            }
            assert.equal(denied.state.status, 409);
            assert.match((denied.state.body as { message: string }).message, /permission denied.*delete it again to retry/s);
            assert.ok(await database('goals').where({ goal_id: 'goal-9' }).first());
            assert.ok(await database('tasks').where({ task_id: 'goal-task-9' }).first());
            assert.ok(fs.existsSync(sessionDir));

            const deleted = response();
            await routes.remove(request('owner-2', { goalId: 'goal-9' }), deleted.res);
            assert.equal(deleted.state.status, 204);
            assert.equal(fs.existsSync(sessionDir), false);
        } finally {
            if (previousSessionsRoot === undefined) delete process.env.PI_GOAL_SESSIONS_PATH;
            else process.env.PI_GOAL_SESSIONS_PATH = previousSessionsRoot;
            fs.rmSync(sessionsRoot, { recursive: true, force: true });
        }
        assert.equal(await database('goals').where({ goal_id: 'goal-9' }).first(), undefined);
        assert.equal(await database('tasks').where({ task_id: 'goal-task-9' }).first(), undefined);
        assert.equal(await database('task_history').where({ task_id: 'goal-task-9' }).first(), undefined);
        assert.equal(await database('llm_executions').where({ task_id: 'goal-task-9' }).first(), undefined);
        assert.equal(await database('llm_execution_details').where({ execution_id: 'goal-execution-9' }).first(), undefined);
        const jobsBeforeDraft = queued.length;
        const capabilityChecksBeforeDraft = capabilityRequests.length;
        const draftOptions = { draft: true, objective: '', maxParallelTasks: 5 };
        const draftFiles = [{ originalname: 'dashboard-reference.png', mimetype: 'image/png', size: 128 }] as Express.Multer.File[];
        const draft = await createWith('save-draft', draftOptions, draftFiles);
        assert.equal(draft.status, 201);
        const draftGoal = (draft.body as { goal: { id: string; desiredState: string } }).goal;
        const draftParams = { goalId: draftGoal.id };
        assert.equal(draftGoal.desiredState, 'draft');
        const savedDraft = await database('goals').where({ goal_id: draftGoal.id }).first();
        assert.equal(savedDraft.run_claim, null);
        assert.equal(await database('goal_inputs').where({ goal_id: draftGoal.id }).first(), undefined);
        assert.equal(capabilityRequests.length, capabilityChecksBeforeDraft);
        assert.equal((await createWith('save-draft', draftOptions, draftFiles)).status, 200);
        assert.equal((await createWith('save-draft', { maxParallelTasks: 5 })).status, 409);
        const blankStart = response();
        await routes.startDraft(request('owner-1', draftParams), blankStart.res);
        assert.equal(blankStart.state.status, 400);
        const hiddenStart = response();
        await routes.startDraft(request('owner-2', draftParams), hiddenStart.res);
        assert.equal(hiddenStart.state.status, 404);
        const draftCancel = response();
        await routes.cancel(request('owner-1', draftParams), draftCancel.res);
        assert.equal(draftCancel.state.status, 409);
        assert.equal(queued.length, jobsBeforeDraft);

        const objective = 'Complete the analytics dashboard and capture .propr/previews/dashboard.png';
        const editDraft = response();
        await routes.updateDraft(request('owner-1', draftParams, { objective }), editDraft.res);
        assert.equal(editDraft.state.status, 200);
        assert.equal((editDraft.state.body as { goal: { objective: string } }).goal.objective, objective);
        const draftEvents = database('goal_events').where({ goal_id: draftGoal.id }).orderBy('sequence');
        assert.deepEqual(await draftEvents.clone().pluck('state'), ['draft']);

        const starts = [response(), response()];
        await Promise.all(starts.map(({ res }) => routes.startDraft(request('owner-1', draftParams), res)));
        assert.deepEqual(starts.map(({ state }) => state.status), [200, 200]);
        assert.equal(queued.length, jobsBeforeDraft + 1);
        assert.equal(queued.at(-1)?.data.input, `/goal ${objective}`);
        assert.equal(queued.at(-1)?.data.taskId, savedDraft.current_task_id);
        assert.deepEqual(await draftEvents.pluck('state'), ['draft', 'queued']);
        const draftContext = await database('goal_inputs').where({ goal_id: draftGoal.id, kind: 'context' }).pluck('message');
        assert.equal(draftContext.length, 1);
        assert.match(draftContext[0], /Run at most 5 implementation tasks/);
        assert.match(draftContext[0], /dashboard-reference\.png/);

        const lateEdit = response();
        await routes.updateDraft(request('owner-1', draftParams, { objective: 'Overwrite a running goal' }), lateEdit.res);
        assert.equal(lateEdit.state.status, 409);
        assert(published.some(event => event.desiredState === 'running'));
        assert(published.some(event => event.desiredState === 'paused'));
        assert(published.some(event => event.resultState === 'cancelled'));
        assert(published.some(event => event.goalId === 'goal-9' && event.ownerId === 'owner-2'));
    } finally {
        publication.mock.restore();
        await database.destroy();
        await closeConnection();
        // Goal transitions now publish a push event; close the publisher's Redis
        // client so a test process is not held open by best-effort telemetry.
        await closeEventPublisher();
    }
});
