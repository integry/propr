import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Request, type Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';

process.env.NODE_ENV = 'test';
const directory = await mkdtemp(join(tmpdir(), 'propr-request-body-'));
process.env.DB_FILENAME = join(directory, 'propr.sqlite');
const { closeConnection, createCategory, db, runMigrations } = await import('@propr/core');
const { createAgentRoutes } = await import('../routes/agentRoutes.js');
const { createAgentVersionRoutes } = await import('../routes/agentVersionRoutes.js');
const { createGitHubRoutes } = await import('../routes/githubRoutes.js');
const { createPlannerRoutes } = await import('../routes/plannerRoutes.js');
const { createRelevanceRoutes } = await import('../routes/relevanceRoutes.js');
const { createRepoChatRoutes } = await import('../routes/repoChatRoutes.js');
const { createRepoImprovementsRoutes } = await import('../routes/repoImprovementsRoutes.js');
const { createRepoTodoRoutes } = await import('../routes/repoTodoRoutes.js');
const { createTaskRoutes } = await import('../routes/taskRoutes.js');
const { createUserRepoPreferencesRoutes } = await import('../routes/userRepoPreferencesRoutes.js');
after(async () => {
  await closeConnection();
  await rm(directory, { recursive: true, force: true });
});

type Handler = (req: FlatRequest, res: Response) => Promise<void>;
async function call(handler: Handler, body?: unknown, authenticated = true) {
  const request = {
    params: { categoryId: 'fixture-category', todoId: 'fixture-todo', agentId: 'fixture-agent' },
    ...(body === undefined ? {} : { body }),
    ...(authenticated ? { user: { id: 'fixture-user' } } : {}),
  } as FlatRequest;
  const response = {
    statusCode: 200, body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(value: unknown) { this.body = value; return this; },
  };
  await handler(request, response as unknown as Response);
  return { status: response.statusCode, body: response.body };
}

test('absent Express 5 body uses the endpoint’s normal missing-field response', async () => {
  const planner = createPlannerRoutes({ db });
  const chat = createRepoChatRoutes();
  const todos = createRepoTodoRoutes();
  // Only test the validation boundary; a missing field must never enqueue or call an external service.
  const queue = {} as Parameters<typeof createGitHubRoutes>[0]['taskQueue'];
  const github = createGitHubRoutes({ db, taskQueue: queue, redisClient: {} as Parameters<typeof createGitHubRoutes>[0]['redisClient'] });
  const cases: Array<[Handler, string]> = [
    [github.importTasks, 'Both taskDescription and repository are required'],
    [createTaskRoutes({ db, taskQueue: queue }).revertChanges, 'Missing required parameters: repo, pr, commit, commentId, owner'],
    ...[planner.abortGeneration, planner.abortRefinement, planner.getContextStats, planner.finalize,
      planner.generate, planner.previewContext, planner.refine].map((h): [Handler, string] => [h, 'draftId is required']),
    [createRelevanceRoutes().analyzeRelevance, 'Repository is required'],
    [chat.postChat, 'repository is required and must be a string'],
    [chat.saveMessages, 'repository is required'],
    [createRepoImprovementsRoutes().postImprovements, 'repository is required and must be a string'],
    ...[todos.createTodo, todos.reorderTodos, todos.createCategory, todos.reorderCategories]
      .map((h): [Handler, string] => [h, 'repository is required']),
    [todos.updateTodo, 'Request body must be a JSON object'],
    [todos.updateCategory, 'Request body must be a JSON object'],
    [createUserRepoPreferencesRoutes().updateRepoPreferences, 'preferences object is required'],
  ];
  for (const [handler, error] of cases) {
    assert.deepEqual(await call(handler), { status: 400, body: { error } }, handler.name);
  }
  assert.deepEqual(await call(planner.validateContextRepository), {
    status: 400, body: { valid: false, error: 'Repository is required (format: owner/repo)' },
  });
});

test('bodyless agent chat passes through Express JSON parsing and the mounted agent router', async () => {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use('/api/agents', createAgentRoutes().router);
  const request = { method: 'POST', url: '/api/agents/chat', headers: {} } as Request;
  const result = await new Promise(resolve => {
    const response = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { resolve({ status: this.statusCode, body }); },
    };
    router(request, response as unknown as Response, resolve);
  });
  assert.deepEqual(result, { status: 400, body: { error: 'Invalid queries array' } });
});

test('image defaults require an explicit options object; a missing body cannot start a build', async () => {
  let lookups = 0;
  const { buildImage } = createAgentVersionRoutes({ loadAgents: async () => { lookups++; return []; } });
  assert.equal((await call(buildImage)).status, 400);
  assert.equal((await call(buildImage, [])).status, 400);
  assert.equal(lookups, 0);
  assert.equal((await call(buildImage, {})).status, 404);
  assert.equal(lookups, 1);
});

test('category name is validated before querying, and authenticated handlers keep auth precedence', async () => {
  const todos = createRepoTodoRoutes();
  let queries = 0;
  const onQuery = () => { queries++; };
  db.on('query', onQuery);
  try {
    for (const name of [23, null]) {
      assert.deepEqual(await call(todos.updateCategory, { name }), { status: 400, body: { error: 'name must be a string' } });
    }
    assert.equal((await call(todos.updateCategory, { name: 23 }, false)).status, 401);
    assert.equal((await call(createPlannerRoutes({ db }).finalize, undefined, false)).status, 401);
    assert.equal((await call(createUserRepoPreferencesRoutes().updateRepoPreferences, undefined, false)).status, 401);
    assert.equal(queries, 0);
  } finally {
    db.removeListener('query', onQuery);
  }
});

test('valid category updates still rename or reorder independently', async () => {
  await runMigrations();
  await createCategory({ categoryId: 'fixture-category', userId: 'fixture-user', repository: 'fixture/repo', name: 'First', orderIndex: 1 });
  const { updateCategory } = createRepoTodoRoutes();
  assert.equal((await call(updateCategory, { name: 'Second' })).status, 200);
  assert.equal((await call(updateCategory, { orderIndex: 3 })).status, 200);
  assert.deepEqual(await db('repo_todo_categories').select('name', 'order_index').where('category_id', 'fixture-category').first(),
    { name: 'Second', order_index: 3 });
});
