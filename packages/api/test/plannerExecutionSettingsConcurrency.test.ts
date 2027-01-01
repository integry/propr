import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex, { type Knex } from 'knex';
import { closeConnection, installSqliteRetry } from '@propr/core';
import { CLAIM_KEY, CREATION_PENDING_KEY, storeTrackingIssue } from '../../core/src/services/taskPlanning/epicTrackingIssueStore.js';
import { createPlannerRoutes } from '../routes/plannerRoutes.js';
import { persistDraftExecutionSettings } from '../routes/plannerExecutionSettings.js';

const draftId = '30000000-0000-4000-8000-000000000003';
const ownerId = 'fixture-owner';
const original = { mode: 'import', baseBranch: 'main' };

after(closeConnection);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'propr-execution-setting-race-'));
  const filename = join(dir, 'fixture.db');
  const connection = () => installSqliteRetry(knex({
    client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true,
  }));
  const db = connection(), peer = connection();
  t.after(async () => { await Promise.all([db.destroy(), peer.destroy()]); await rm(dir, { recursive: true, force: true }); });
  await db.raw('pragma journal_mode=WAL');
  await db.raw('pragma busy_timeout=10');
  await peer.raw('pragma busy_timeout=10');
  await db.schema.createTable('task_drafts', table => {
    table.text('draft_id').primary();
    table.text('user_id').notNullable();
    table.text('context_config');
    table.timestamp('updated_at');
  });
  await db('task_drafts').insert({ draft_id: draftId, user_id: ownerId, context_config: JSON.stringify(original) });
  const routes = createPlannerRoutes({ db });
  async function patch(body: Record<string, unknown>, userId = ownerId) {
    const result = { status: 200, body: undefined as unknown };
    const res = {
      status(code: number) { result.status = code; return res; },
      json(value: unknown) { result.body = value; return res; },
    };
    await routes.updateExecutionSettings({ params: { id: draftId }, user: { id: userId }, body } as never, res as never);
    return result;
  }
  async function context() {
    return JSON.parse((await db('task_drafts').where({ draft_id: draftId }).first('context_config')).context_config);
  }
  return { db, peer, patch, context };
}

/**
 * Hold a committed-in-the-making change on a second SQLite connection. Release it only
 * when the settings operation attempts BEGIN (fixed) or its unguarded UPDATE (old).
 * The latter necessarily already read the old committed value under WAL.
 */
async function overlap<T>(
  db: Knex,
  peer: Knex,
  write: (trx: Knex.Transaction) => Promise<unknown>,
  operation: () => Promise<T>,
): Promise<T> {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const attempted = Promise.withResolvers<void>();
  const writer = peer.transaction(async trx => {
    await write(trx);
    ready.resolve();
    await release.promise;
  });
  const observe = ({ sql }: { sql: string }) => {
    if (/^begin\b/i.test(sql) || /^update `task_drafts`/i.test(sql)) attempted.resolve();
  };
  try {
    await Promise.race([ready.promise, writer.then(() => { throw new Error('Writer finished before holding the transaction'); })]);
    db.on('query', observe);
    const request = operation();
    // Reject promptly if setup or the route unexpectedly completes without an admitted write.
    await Promise.race([attempted.promise, request.then(() => { throw new Error('Settings operation finished before attempting a write'); })]);
    release.resolve();
    await writer;
    return await request;
  } finally {
    db.off('query', observe);
    release.resolve();
    await writer;
  }
}

test('settings PATCH merges fresh context after concurrent execution settings commit', async t => {
  const { db, peer, patch, context } = await fixture(t);
  const result = await overlap(db, peer,
    trx => persistDraftExecutionSettings(trx, draftId, { useEpic: true }),
    () => patch({ autoMerge: true }));
  assert.equal(result.status, 200);
  assert.equal((result.body as { useEpic: boolean }).useEpic, true);
  assert.deepEqual(await context(), { ...original, useEpic: true, autoMerge: true });
});

test('settings PATCH preserves newly stored epic tracking, context fields, and spend ceiling', async t => {
  const { db, peer, patch, context } = await fixture(t);
  const result = await overlap(db, peer, async trx => {
    await trx('task_drafts').where({ draft_id: draftId }).update({
      context_config: JSON.stringify({ ...original, baseBranch: 'release', maxPlanCostUsd: 25, [CLAIM_KEY]: { token: 'fixture-17', at: 1 }, [CREATION_PENDING_KEY]: { since: 1 } }),
    });
    assert.equal(await storeTrackingIssue(trx, draftId, 17, { token: 'fixture-17' }), true);
  }, () => patch({ useEpic: true, epicOnComplete: 'review' }));
  assert.equal(result.status, 200);
  assert.deepEqual(await context(), { ...original, baseBranch: 'release', maxPlanCostUsd: 25,
    epicTrackingIssue: 17, useEpic: true, epicOnComplete: 'review' });
});

test('standalone start-setting persistence merges fresh state from the other connection', async t => {
  const { db, peer, context } = await fixture(t);
  await overlap(db, peer, async trx => {
    await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify({ ...original, [CLAIM_KEY]: { token: 'fixture-23', at: 1 }, [CREATION_PENDING_KEY]: { since: 1 } }) });
    assert.equal(await storeTrackingIssue(trx, draftId, 23, { token: 'fixture-23' }), true);
  }, () => persistDraftExecutionSettings(db, draftId, { autoMerge: true }));
  assert.deepEqual(await context(), { ...original, epicTrackingIssue: 23, autoMerge: true });
});

test('start-setting persistence joins the existing transaction and rolls back with its caller', async t => {
  const { db, context } = await fixture(t);
  await assert.rejects(db.transaction(async trx => {
    await persistDraftExecutionSettings(trx, draftId, { useEpic: true });
    assert.equal(JSON.parse((await trx('task_drafts').where({ draft_id: draftId }).first()).context_config).useEpic, true);
    throw new Error('start refused');
  }), /start refused/);
  assert.deepEqual(await context(), original);
});

test('settings validation and ownership use current stored values', async t => {
  const { db, peer, patch, context } = await fixture(t);
  const valid = await overlap(db, peer,
    trx => persistDraftExecutionSettings(trx, draftId, { useEpic: true }),
    () => patch({ epicOnComplete: 'review' }));
  assert.equal(valid.status, 200);
  const refused = await patch({ maxPlanCostUsd: -1 });
  assert.equal(refused.status, 400);
  assert.deepEqual(await context(), { ...original, useEpic: true, epicOnComplete: 'review' });
  assert.equal((await patch({ autoMerge: true }, 'not-owner')).status, 403);
  assert.equal((await context()).autoMerge, undefined);
});

test('settings PATCH rechecks the owner after a concurrent ownership change', async t => {
  const { db, peer, patch, context } = await fixture(t);
  const result = await overlap(db, peer,
    trx => trx('task_drafts').where({ draft_id: draftId }).update({ user_id: 'other-owner' }),
    () => patch({ autoMerge: true }));
  assert.equal(result.status, 403);
  assert.deepEqual(await context(), original);
});

test('settings PATCH does not replace an unreadable stored context', async t => {
  const { db, patch } = await fixture(t);
  await db('task_drafts').where({ draft_id: draftId }).update({ context_config: '{' });
  assert.equal((await patch({ autoMerge: true })).status, 409);
  assert.equal((await db('task_drafts').where({ draft_id: draftId }).first('context_config')).context_config, '{');
});
