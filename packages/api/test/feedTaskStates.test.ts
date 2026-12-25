import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskListTestDatabase } from './fixtures/taskListDatabase.js';
import type { Request, Response } from 'express';
import { createRepositoryScopeResolver } from '../repositoryScope.js';
import { createFeedTaskStatesRoute, getFeedTaskStates } from '../routes/feedTaskStates.js';

test('Feed state batch selects the current exact repository task group with no presentation enrichment', async () => {
  const db = await createTaskListTestDatabase();
  const task = (id: string, repository: string, created_at: string, fields: Record<string, unknown> = {}) => ({ task_id: id, repository, created_at, task_type: 'issue', ...fields });
  await db('tasks').insert([
    task('old', 'demo/project', '2026-12-24T10:00:00.000Z', { issue_number: 7 }),
    task('new', 'DEMO/PROJECT', '2026-12-25T10:00:00.000Z', { pr_number: 9, initial_job_data: JSON.stringify({ issueNumber: 7 }) }),
    task('other', 'demo/other', '2026-12-25T11:00:00.000Z', { pr_number: 9 }),
  ]);
  await db('task_history').insert([
    { task_id: 'old', state: 'failed', timestamp: '2026-12-24T10:10:00.000Z' },
    { task_id: 'new', state: 'completed', timestamp: '2026-12-25T10:10:00.000Z' },
    { task_id: 'other', state: 'failed', timestamp: '2026-12-25T11:10:00.000Z' },
  ]);
  await db('plan_issues').insert({ task_id: 'new', repository: 'demo/project', issue_number: 7, status: 'closed' });
  const result = await getFeedTaskStates(db, 'demo/project', ['old', 'new', 'other']);
  assert.equal(result.states.length, 2);
  for (const state of result.states) {
    assert.equal(state.headId, 'new'); assert.equal(state.status, 'completed'); assert.equal(state.prNumber, 9); assert.equal(state.merged, false);
    assert.equal(state.planIssueStatus, 'closed');
  }
  await db('plan_issues').insert({ task_id: 'new', repository: 'demo/project', issue_number: 7, status: 'processing' });
  assert.equal((await getFeedTaskStates(db, 'demo/project', ['old'])).states[0].planIssueStatus, null, 'disagreeing linked issue rows are unknown');
  await db('notification_pull_request_state').insert({ repository: 'demo/project', pr_number: 9, merged_at: '2026-12-25T11:00:00.000Z' });
  assert.equal((await getFeedTaskStates(db, 'demo/project', ['old'])).states[0].merged, true);
  await assert.rejects(() => getFeedTaskStates(db, 'all', ['old']));
  await db('tasks').insert(task('another-pr', 'demo/project', '2026-12-25T12:00:00.000Z', { pr_number: 10, initial_job_data: JSON.stringify({ issueNumber: 7 }) }));
  await db('task_history').insert({ task_id: 'another-pr', state: 'failed', timestamp: '2026-12-25T12:10:00.000Z' });
  assert.deepEqual((await getFeedTaskStates(db, 'demo/project', ['old'])).states, [], 'ambiguous linked issue is not verified');
});


test('Feed state route checks exact repository visibility and rejects all or malformed batches', async () => {
  const db = await createTaskListTestDatabase();
  const checked: string[] = [];
  const resolver = createRepositoryScopeResolver({ configuredRepositories: async () => [{ name: 'demo/project', enabled: true }],
    checksGitHubAccess: () => true, verifyAccess: async (_req, repository) => { checked.push(repository); } });
  const handler = createFeedTaskStatesRoute(db, resolver);
  async function call(query: Record<string, unknown>) {
    const result = { status: 200, body: undefined as unknown };
    const res = { status(code: number) { result.status = code; return this; }, json(body: unknown) { result.body = body; return this; } } as unknown as Response;
    await handler({ query, user: { id: 'synthetic-user' } } as unknown as Request, res);
    return result;
  }
  assert.deepEqual(await call({ repository: 'DEMO/PROJECT', ids: 'old,new' }), { status: 200, body: { states: [] } });
  assert.deepEqual(checked, ['demo/project']);
  assert.equal((await call({ repository: 'demo/other', ids: 'old' })).status, 404);
  assert.equal((await call({ repository: 'all', ids: 'old' })).status, 400);
  assert.equal((await call({ repository: 'demo/project', ids: 'old,.' })).status, 400);
  assert.equal((await call({ repository: 'demo/project', ids: Array.from({ length: 21 }, (_, i) => `task-${i}`).join(',') })).status, 400);
});
