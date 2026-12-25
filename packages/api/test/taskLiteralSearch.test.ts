import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskListTestDatabase } from './fixtures/taskListDatabase.js';
import { getTasksFromDb, type TaskQuery } from '../routes/taskHelpers.js';

const previewReader = {
  project: async (sources: unknown[]) => sources.map(() => ({ previews: [] })),
} as unknown as NonNullable<TaskQuery['previewReader']>;

test('task searches match literal decoded text and preserve metadata and grouping', async () => {
  const db = await createTaskListTestDatabase();
  const entries = [
    { id: 'plain', title: 'say hi', issue: 41 },
    { id: 'quotes', title: 'say "hi"', issue: 42 },
    { id: 'slash', title: 'back\\slash', issue: 43 },
    { id: 'path', title: 'my_app', issue: 44 },
    { id: 'dash', title: 'my-app', issue: 45 },
    { id: 'percent', title: '100% duty', issue: 46 },
    { id: 'number', title: '1000 cpu', issue: 47 },
    { id: 'unicode', title: 'ÜNÏ', issue: 48 },
    { id: 'newer', title: 'Follow-up', issue: 42 },
  ];
  const createdAt = (index: number) => new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString();
  await db('tasks').insert([
    ...entries.map((entry, index) => ({
      task_id: entry.id, repository: 'fixture/repo', task_type: 'issue',
      issue_number: entry.issue, created_at: createdAt(index),
      initial_job_data: JSON.stringify({ title: entry.title }),
    })),
    { task_id: 'nested', repository: 'fixture/other', task_type: 'issue', issue_number: 50,
      created_at: createdAt(9), initial_job_data: JSON.stringify({ issueRef: { title: 'Nested "title"' }, details: { 'field_key': 'Résumé', count: 73, actual: true } }) },
    { task_id: 'legacy', repository: 'fixture/other', task_type: 'issue', issue_number: 51,
      created_at: createdAt(10), initial_job_data: 'Legacy back\\slash' },
  ]);
  await db('task_history').insert((await db('tasks').select('task_id', 'created_at')).map(row => ({
    task_id: row.task_id, timestamp: row.created_at, state: row.task_id === 'newer' ? 'processing' : 'completed',
  })));
  const page = async (search: string, options: Partial<TaskQuery> = {}) => {
    const result = await getTasksFromDb({ db, previewReader, status: 'all', repository: 'all', limit: 20, offset: 0, search, ...options });
    return { total: result.total, ...(result.totalRuns === undefined ? {} : { totalRuns: result.totalRuns }),
      ids: (result.tasks as Array<{ id: string }>).map(task => task.id) };
  };

  const cases: Array<[string, string[]]> = [
    ['say "hi"', ['quotes']],
    ['back\\slash', ['slash']],
    ['my_app', ['path']],
    ['%', ['percent']],
    ['100%', ['percent']],
    ['_', ['path']],
    ['ünï', ['unicode']],
    ['42', ['newer', 'quotes']],
    ['fixture/repo', entries.slice().reverse().map(entry => entry.id)],
  ];
  for (const [query, expected] of cases) {
    assert.deepEqual(await page(query, { repository: 'fixture/repo' }), { total: expected.length, ids: expected });
  }

  for (const [query, expected] of [
    ['nested "title"', 'nested'], ['field_key', 'nested'], ['résumé', 'nested'],
    ['73', 'nested'], ['true', 'nested'], ['legacy back\\slash', 'legacy'],
  ]) {
    assert.deepEqual(await page(query, { repository: 'fixture/other' }), { total: 1, ids: [expected] });
    assert.deepEqual(await page(query, { repository: 'fixture/other', groupByTask: true }), { total: 1, totalRuns: 1, ids: [expected] });
  }

  // A single slash in decoded data is not two slashes from JSON's syntax.
  assert.deepEqual(await page('back\\\\slash'), { total: 0, ids: [] });
  assert.deepEqual(await page('back\\\\slash', { groupByTask: true }), { total: 0, totalRuns: 0, ids: [] });

  // Grouped selection sees the old title but returns the current run too.
  assert.deepEqual(await page('say "hi"', { groupByTask: true }), { total: 1, totalRuns: 2, ids: ['newer', 'quotes'] });
  assert.deepEqual(await page('say "hi"', { groupByTask: true, status: 'completed' }), { total: 0, totalRuns: 0, ids: [] });
  assert.deepEqual(await page('say "hi"', { groupByTask: true, status: 'active' }), { total: 1, totalRuns: 2, ids: ['newer', 'quotes'] });
  assert.deepEqual(await page('say "hi"', { groupByTask: true, forReview: true }), { total: 0, totalRuns: 0, ids: [] });
  assert.deepEqual(await page('say "hi"', { status: 'completed', forReview: true }), { total: 1, ids: ['quotes'] });

  for (const [query, expected] of cases.slice(1, 7)) {
    assert.deepEqual(await page(query, { repository: 'fixture/repo', groupByTask: true }), {
      total: expected.length, totalRuns: expected.length, ids: expected,
    });
  }
  assert.deepEqual(await page('say', { repository: 'fixture/repo', groupByTask: true, limit: 1, offset: 1 }),
    { total: 2, totalRuns: 3, ids: ['plain'] });
  assert.deepEqual(await page('say', { repository: 'fixture/repo', limit: 1, offset: 1 }),
    { total: 2, ids: ['plain'] });
});
