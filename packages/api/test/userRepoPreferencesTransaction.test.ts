import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';

process.env.NODE_ENV = 'test';
const directory = await mkdtemp(join(tmpdir(), 'propr-repo-preferences-'));
process.env.DB_FILENAME = join(directory, 'propr.sqlite');
const { closeConnection, db, runMigrations } = await import('@propr/core');
const { createUserRepoPreferencesRoutes } = await import('../routes/userRepoPreferencesRoutes.js');
const routes = createUserRepoPreferencesRoutes();

before(async () => { await runMigrations(); });
after(async () => {
  await closeConnection();
  await rm(directory, { recursive: true, force: true });
});

const userId = 'preferences-owner-fixture';
const otherId = 'preferences-other-fixture';
type ResponseBody = { success?: boolean; preferences?: Record<string, { starred?: boolean; hidden?: boolean }> };

async function call(handler: (req: Request, res: Response) => Promise<void>, id: string | null, body?: unknown) {
  const request = { ...(id ? { user: { id } } : {}), body } as Request;
  const response = {
    statusCode: 200, body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(value: unknown) { this.body = value; return this; },
  };
  await handler(request, response as unknown as Response);
  return { status: response.statusCode, body: response.body as ResponseBody };
}

const save = (id: string, preferences: unknown) => call(routes.updateRepoPreferences, id, { preferences });
const read = (id: string) => call(routes.getRepoPreferences, id);
const row = (id: string) => db('system_configs').where({ key: `user_repo_prefs_${id}` }).first();

test('concurrent independent clicks use one transaction per read/merge/write and keep every change', async () => {
  assert.equal((await save(userId, { 'fixture/baseline': { starred: true } })).status, 200);
  assert.equal((await save(otherId, { 'fixture/other': { hidden: true } })).status, 200);
  const otherBefore = await row(otherId);
  const createdBefore = (await row(userId)).created_at;

  const queries: Array<{ sql: string; __knexTxId?: string }> = [];
  const onQuery = (query: { sql: string; __knexTxId?: string }) => {
    if (query.sql.includes('system_configs')) queries.push({ sql: query.sql, __knexTxId: query.__knexTxId });
  };
  db.on('query', onQuery);
  const patches = [
    { 'fixture/first': { starred: true } },
    { 'fixture/second': { hidden: true } },
    { 'fixture/third': { starred: true } },
  ];
  try {
    const responses = await Promise.all(patches.map(patch => save(userId, patch)));
    for (const [index, response] of responses.entries()) {
      assert.equal(response.status, 200);
      assert.equal(response.body.success, true);
      const [name, value] = Object.entries(patches[index])[0];
      assert.deepEqual(response.body.preferences?.[name], value);
    }
    // Each committed response contains the preceding committed patches.
    assert.deepEqual(responses.map(response => Object.keys(response.body.preferences ?? {}).length).sort(), [2, 3, 4]);
  } finally {
    db.removeListener('query', onQuery);
  }

  // This asserts the transaction boundary deterministically even if a given
  // scheduler happened to serialize the HTTP handler calls. The actual core
  // database installs the production SQLite BEGIN IMMEDIATE retry wrapper.
  assert.equal(queries.length, 6);
  const reads = queries.filter(query => /^select/i.test(query.sql));
  const writes = queries.filter(query => /^insert/i.test(query.sql));
  assert.equal(reads.length, 3);
  assert.equal(writes.length, 3);
  assert.equal(new Set(reads.map(query => query.__knexTxId)).size, 3);
  for (const query of reads) {
    assert.ok(query.__knexTxId);
    assert.equal(writes.filter(write => write.__knexTxId === query.__knexTxId).length, 1);
  }
  assert.deepEqual((await read(userId)).body.preferences, {
    'fixture/baseline': { starred: true },
    'fixture/first': { starred: true },
    'fixture/second': { hidden: true },
    'fixture/third': { starred: true },
  });
  assert.equal((await row(userId)).created_at, createdBefore);
  assert.deepEqual(await row(otherId), otherBefore);
  assert.deepEqual((await read(otherId)).body.preferences, { 'fixture/other': { hidden: true } });
});

test('same-repository independent flags merge, and ordered removal semantics stay unchanged', async () => {
  const id = 'same-repo-fixture';
  const repo = 'fixture/shared';
  const responses = await Promise.all([
    save(id, { [repo]: { starred: true } }),
    save(id, { [repo]: { hidden: true } }),
  ]);
  assert.ok(responses.every(response => response.status === 200));
  assert.deepEqual((await read(id)).body.preferences, { [repo]: { starred: true, hidden: true } });

  assert.deepEqual((await save(id, { [repo]: { starred: false } })).body,
    { success: true, preferences: { [repo]: { hidden: true } } });
  assert.deepEqual((await save(id, { [repo]: { hidden: false } })).body,
    { success: true, preferences: {} });
  await save(id, { [repo]: { starred: true }, 'fixture/retained': { hidden: true } });
  assert.deepEqual((await save(id, { [repo]: null })).body,
    { success: true, preferences: { 'fixture/retained': { hidden: true } } });
  assert.deepEqual((await read(id)).body.preferences, { 'fixture/retained': { hidden: true } });
});

test('failed update read cannot overwrite stored preferences while GET retains its fallback', async () => {
  const id = 'invalid-stored-fixture';
  await db('system_configs').insert({ key: `user_repo_prefs_${id}`, value: 'ordinary non-JSON fixture' });
  const before = await row(id);
  assert.deepEqual(await read(id), { status: 200, body: { preferences: {} } });
  assert.equal((await save(id, { 'fixture/new': { starred: true } })).status, 500);
  assert.deepEqual(await row(id), before);
  assert.equal((await call(routes.updateRepoPreferences, null, { preferences: { 'fixture/new': { starred: true } } })).status, 401);
  assert.deepEqual(await row(id), before);
});
