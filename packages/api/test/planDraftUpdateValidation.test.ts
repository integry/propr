import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import type { DraftStatus } from '@propr/shared';
import { createPlannerRoutes } from '../routes/plannerRoutes.js';
import { unscopedRepositoryResolver } from './repositoryScopeTestHelpers.js';

after(closeConnection);

const draftId = '30000000-0000-4000-8000-000000000001';
const missingId = '30000000-0000-4000-8000-000000000002';
const ownerId = '123';
const documentedStatuses = [
  'draft', 'generating', 'refining', 'review', 'approved', 'executed', 'executing', 'pr_created', 'merged', 'failed',
] as const satisfies readonly DraftStatus[];

async function setup(t: TestContext) {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
  const seed = (id: string) => db('task_drafts').insert({
    draft_id: id, user_id: ownerId, repository: 'acme/repo', status: 'draft', name: 'Initial plan',
    initial_prompt: 'Initial prompt', updated_at: '2021-01-01T00:00:00.000Z',
    plan_json: JSON.stringify([{ id: 'initial', title: 'Initial', body: 'Initial body', implementation: 'Initial steps' }]),
  });
  await seed(draftId);
  const row = (id = draftId) => db('task_drafts').where({ draft_id: id }).first();
  const routes = createPlannerRoutes({ db, repositoryScope: unscopedRepositoryResolver });
  const update = async (body: Record<string, unknown>, userId: string | null = ownerId, id = draftId) => {
    const response = { statusCode: 200, body: {} as Record<string, unknown> };
    const res = {
      status(code: number) { response.statusCode = code; return res; },
      json(value: Record<string, unknown>) { response.body = value; return res; },
    };
    await routes.updateDraft({ params: { id }, ...(userId !== null && { user: { id: userId } }), body } as never, res as never);
    return response;
  };
  return { row, update, seed };
}

const otherEdits = {
  name: 'Should not be saved', initial_prompt: 'Should not be saved', status: 'review',
  plan_json: [{ id: 'replacement', title: 'Replacement', body: 'Replacement body', implementation: 'Replacement steps' }],
  context_config: { mode: 'import' }, chat_history: [{ role: 'user', content: 'Not saved' }],
};

test('draft update rejects each invalid status with 400 before any other edit is persisted', async t => {
  const { row, update } = await setup(t);
  const invalidStatuses = [null, '', ' ', 'bogus', 'Review', 'all', 'active', 'constructor', '__proto__', 5, true, {}, ['review']];
  for (const status of invalidStatuses) {
    await t.test(JSON.stringify(status), async () => {
      const before = await row();
      const response = await update({ ...otherEdits, status });
      assert.equal(response.statusCode, 400);
      assert.match(String(response.body.error), /status/i);
      assert.deepEqual(await row(), before);
    });
  }
});

test('draft update rejects wrong non-null name and initial_prompt types atomically', async t => {
  const { row, update } = await setup(t);
  for (const field of ['name', 'initial_prompt']) {
    for (const value of [5, true, { a: 1 }, ['text']]) {
      await t.test(`${field} ${JSON.stringify(value)}`, async () => {
        const before = await row();
        const response = await update({ ...otherEdits, [field]: value });
        assert.equal(response.statusCode, 400);
        assert.match(String(response.body.error), new RegExp(field));
        assert.deepEqual(await row(), before);
      });
    }
  }
});

test('all known statuses, exact string text, nullable metadata and omitted fields retain their existing semantics', async t => {
  const { row, update, seed } = await setup(t);
  // Validate each enum value on a separately seeded idle draft, not by changing
  // a previous test's executing publication into a different status.
  for (const [index, status] of documentedStatuses.entries()) {
    const id = `30000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`;
    await seed(id);
    assert.equal((await update({ status }, ownerId, id)).statusCode, 200);
    const stored = await row(id);
    assert.equal(stored.status, status);
    assert.equal(stored.name, 'Initial plan');
    assert.equal(stored.initial_prompt, 'Initial prompt');
  }
  assert.equal((await update({ status: 'failed' })).statusCode, 200);
  const text = { name: '  Plan 🧪  ', initial_prompt: '  Prompt\nwith exact whitespace\n' };
  assert.equal((await update(text)).statusCode, 200);
  assert.equal((await row()).name, text.name);
  assert.equal((await row()).initial_prompt, text.initial_prompt);
  assert.equal((await row()).status, 'failed');
  for (const value of ['', null]) {
    const response = await update({ name: value, initial_prompt: value });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.task_title, value);
    assert.equal((await row()).name, value);
    assert.equal((await row()).initial_prompt, value);
  }
  assert.equal((await update({ context_config: { mode: 'import' } })).statusCode, 200);
  assert.equal((await row()).name, null);
  assert.equal((await row()).initial_prompt, null);
  assert.equal((await row()).status, 'failed');
});

test('authorization, missing draft and ID checks remain ahead of metadata validation', async t => {
  const { row, update } = await setup(t);
  const before = await row();
  const invalid = { status: 'bogus', name: 5 };
  assert.equal((await update(invalid, null)).statusCode, 401);
  assert.equal((await update(invalid, '456')).statusCode, 403);
  assert.equal((await update(invalid, ownerId, missingId)).statusCode, 404);
  assert.equal((await update(invalid, ownerId, 'not-a-uuid')).statusCode, 400);
  assert.deepEqual(await row(), before);
});
