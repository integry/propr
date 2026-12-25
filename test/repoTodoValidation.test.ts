import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import knex from 'knex';
import { up as migrateTodos } from '../packages/core/src/db/migrations/20260317000000_create_repo_todos.js';
import { installSqliteRetry } from '../packages/core/src/db/sqliteRetry.js';

// Only a disposable in-memory database with ordinary synthetic metadata.
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
installSqliteRetry(db);
after(() => db.destroy());
await migrateTodos(db);
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
const service = await import('../packages/core/src/services/repoTodosService.js');
await mock.module('@propr/core', { namedExports: { ...service, db } });
await mock.module('../packages/api/demoMode.js', { namedExports: { isDemoMode: () => false } });
await mock.module('../packages/api/repositoryScope.js', { namedExports: {
  resolveRepositoryScope: async () => ({ repository: 'fixture/repo' }),
  repositoryScopeOrRespond: async (_req: unknown, _res: unknown, repository: string) => repository.toLowerCase(),
} });
await mock.module('../packages/api/services/creatorProjection.js', { namedExports: {
  creatorFrom: () => null, projectCreator: async () => null, projectCreators: async () => new Map(), rememberCreator: async () => undefined,
} });
const { createRepoTodoRoutes } = await import('../packages/api/routes/repoTodoRoutes.js');
const routes = createRepoTodoRoutes();
const app = express();
app.use(rateLimit({ windowMs: 60_000, limit: 600 }));
app.use(express.json());
app.use((req, _res, next) => { req.user = { id: 'fixture-user', username: 'fixture-user' } as typeof req.user; next(); });
const base = '/api/repos/todos';
app.post(`${base}/categories`, routes.createCategory);
app.put(`${base}/categories/:categoryId`, routes.updateCategory);
app.delete(`${base}/categories/:categoryId`, routes.deleteCategory);
app.post(`${base}/categories/reorder`, routes.reorderCategories);
app.post(base, routes.createTodo);
app.put(`${base}/:todoId`, routes.updateTodo);
app.post(`${base}/reorder`, routes.reorderTodos);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${base}`;
async function request(method: string, suffix: string, body?: unknown) {
  const response = await fetch(url + suffix, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
}
const repository = 'fixture/repo';
const userId = 'fixture-user';
const ownCategory = await service.createCategory({ categoryId: 'owned-category', userId, repository: 'Fixture/Repo', name: 'Ordinary category' });
const unrelatedCategory = await service.createCategory({ categoryId: 'unavailable-category', userId: 'fixture-second-user', repository, name: 'Ordinary second fixture' });
const otherRepositoryCategory = await service.createCategory({ categoryId: 'different-repository-category', userId, repository: 'fixture/other', name: 'Ordinary different repository' });
const first = await service.createTodo({ todoId: 'first', userId, repository, categoryId: ownCategory.categoryId, content: 'Ordinary first todo' });
const second = await service.createTodo({ todoId: 'second', userId, repository, content: 'Ordinary second todo' });
const own = (id: string) => service.getTodo(id, userId);

async function expect400(method: string, suffix: string, body: unknown, field: string) {
  const response = await request(method, suffix, body);
  assert.equal(response.status, 400);
  assert.ok(String(response.body.error).startsWith(field), JSON.stringify(response.body));
  return response.body.error as string;
}

test('create and update reject wrong field types without modifying the list', async () => {
  const count = (await service.getTodosForRepository(userId, repository)).length;
  for (const [field, value] of [['categoryId', {}], ['categoryId', true], ['orderIndex', 'x'], ['orderIndex', -1], ['orderIndex', 1.5], ['content', 5]] as const) {
    await expect400('POST', '', { repository, content: 'Ordinary item', [field]: value }, field);
  }
  for (const [field, value] of [['categoryId', []], ['content', {}], ['isCompleted', 'yes'], ['orderIndex', null], ['orderIndex', Number.MAX_SAFE_INTEGER + 1]] as const) {
    await expect400('PUT', `/${first.todoId}`, { [field]: value }, field);
  }
  assert.equal((await service.getTodosForRepository(userId, repository)).length, count);
  assert.deepEqual(await own(first.todoId), first);
});

test('category availability uses one response for out-of-scope or absent identifiers', async () => {
  const expected = await expect400('POST', '', { repository, categoryId: 'missing-category', content: 'Ordinary item' }, 'categoryId');
  for (const categoryId of [unrelatedCategory.categoryId, otherRepositoryCategory.categoryId]) {
    assert.equal(await expect400('POST', '', { repository, content: 'Ordinary item', categoryId }, 'categoryId'), expected);
    assert.equal(await expect400('PUT', `/${first.todoId}`, { categoryId, content: 'Unapplied edit' }, 'categoryId'), expected);
  }
  assert.deepEqual(await own(first.todoId), first);
});

test('every reorder item is validated before any update; category refusal rolls back the whole batch', async () => {
  for (const item of [null, {}, { id: second.todoId, orderIndex: {} }]) {
    await expect400('POST', '/reorder', { repository, items: [{ id: first.todoId, orderIndex: 9 }, item] }, 'items[1]');
  }
  await expect400('POST', '/reorder', { repository, items: [
    { id: first.todoId, orderIndex: 9, categoryId: null },
    { id: second.todoId, orderIndex: 10, categoryId: 'missing-category' },
  ] }, 'items[1].categoryId');
  assert.deepEqual(await own(first.todoId), first);
  assert.deepEqual(await own(second.todoId), second);
  await expect400('POST', '/categories/reorder', { repository, items: [{ id: ownCategory.categoryId, orderIndex: 3 }, null] }, 'items[1]');
  assert.equal((await service.getCategoriesForRepository(userId, repository))[0].orderIndex, ownCategory.orderIndex);
  await expect400('POST', '/categories', { repository, name: 'New category', orderIndex: 'invalid' }, 'orderIndex');
  await expect400('PUT', `/categories/${ownCategory.categoryId}`, { orderIndex: -1 }, 'orderIndex');
});

test('valid category case matching, nullable moves, integer reorder, independent edits and category deletion still work', async () => {
  const created = await request('POST', '', { repository, content: 'Ordinary new todo', categoryId: ownCategory.categoryId });
  assert.equal(created.status, 201);
  assert.equal(created.body.orderIndex, 1);
  assert.equal(created.body.categoryId, ownCategory.categoryId);
  const moved = await request('POST', '/reorder', { repository, items: [
    { id: first.todoId, orderIndex: 4, categoryId: null }, { id: second.todoId, orderIndex: 0, categoryId: ownCategory.categoryId },
    { id: 'stale-reorder-id', orderIndex: 7 },
  ] });
  assert.equal(moved.status, 200);
  assert.equal((await own(first.todoId))?.categoryId, null);
  assert.equal((await own(first.todoId))?.orderIndex, 4);
  assert.equal((await own(second.todoId))?.categoryId, ownCategory.categoryId);
  assert.equal((await request('PUT', `/${first.todoId}`, { content: '', isCompleted: true })).status, 200);
  assert.equal((await own(first.todoId))?.isCompleted, true);
  assert.equal((await own(first.todoId))?.content, '');
  assert.deepEqual(await request('DELETE', `/categories/${ownCategory.categoryId}`), { status: 200, body: { success: true } });
  assert.deepEqual(await request('DELETE', `/categories/${ownCategory.categoryId}`), { status: 200, body: { success: false } });
  assert.deepEqual(await request('DELETE', `/categories/${unrelatedCategory.categoryId}`), { status: 200, body: { success: false } });
  assert.equal((await own(second.todoId))?.categoryId, null);
  assert.equal((await own(created.body.todoId))?.categoryId, null);
  await expect400('POST', '', { repository, content: 'Ordinary stale category selection', categoryId: ownCategory.categoryId }, 'categoryId');
});

test('a legacy nonnumeric order value does not poison the next valid append', async () => {
  // Synthetic pre-fix row, not a malformed request replay.
  await db('repo_todos').insert({ todo_id: 'legacy-order', user_id: userId, repository, category_id: null, content: 'Ordinary legacy fixture', order_index: 'old-order' });
  const created = await request('POST', '', { repository, content: 'Ordinary fresh todo' });
  assert.equal(created.status, 201);
  assert.equal(created.body.orderIndex, 5);
  const next = await request('POST', '', { repository, content: 'Ordinary next todo' });
  assert.equal(next.status, 201);
  assert.equal(next.body.orderIndex, 6);
  assert.equal((await db('repo_todos').where('todo_id', 'legacy-order').first()).order_index, 'old-order');
});

test('direct service boundaries validate before database writes', async () => {
  await assert.rejects(service.createTodo({ todoId: 'invalid-service', userId, repository, content: 3 as never }), { name: 'RepoTodoValidationError' });
  await assert.rejects(service.updateTodo(first.todoId, userId, { isCompleted: 1 as never }), { name: 'RepoTodoValidationError' });
  await assert.rejects(service.batchReorderTodos(userId, repository, [null as never]), { name: 'RepoTodoValidationError' });
  assert.equal(await own('invalid-service'), null);
});
