import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import knex from 'knex';
import { closeConnection, hasOutstandingPlannerOperation, recordPlannerStop } from '@propr/core';
import {
  claimDraftPreparation,
  claimDraftOperation,
  hasRunningPlannerContainer,
  isDraftOperationActive,
  releaseDraftPreparation,
  recoverStaleRefinement
} from '../packages/api/routes/plannerHelpers/operationGuard.js';

const database = knex({
  client: 'better-sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true
});

after(async () => {
  await database.destroy();
  await closeConnection();
});

before(async () => {
  await database.schema.createTable('mcp_records', table => {
    table.text('kind').notNullable(); table.text('id').notNullable(); table.text('value').notNullable();
    table.primary(['kind', 'id']);
  });
  await database.schema.createTable('task_drafts', (table) => {
    table.string('draft_id').primary();
    table.string('user_id').notNullable();
    table.string('status');
    table.timestamp('updated_at');
    table.text('generation_trace');
    table.text('refinement_result');
    table.integer('mcp_revision').defaultTo(0);
  });
});

describe('planner operation guard', () => {
  test('a revision precondition is checked atomically with the refinement claim', async () => {
    await database('task_drafts').insert({ draft_id: 'revision-draft', user_id: 'user-1', status: 'review', mcp_revision: 2 });
    assert.equal(await claimDraftOperation(database, 'revision-draft', 'refining', { runId: 'stale-revision', expectedRevision: 1 }), false);
    assert.equal((await database('task_drafts').where({ draft_id: 'revision-draft' }).first()).status, 'review');
    assert.equal(await claimDraftOperation(database, 'revision-draft', 'refining', { runId: 'current-revision', expectedRevision: 2 }), true);
  });
  test('refuses a claim without an exact run identity instead of creating an orphan operation marker', async () => {
    await database('task_drafts').insert({ draft_id: 'missing-run', user_id: 'user-1', status: 'review' });
    await assert.rejects(() => claimDraftOperation(database, 'missing-run', 'generating', { runId: '' }), /run identity/);
    assert.equal((await database('task_drafts').where({ draft_id: 'missing-run' }).first()).status, 'review');
    assert.equal(await database('mcp_records').where({ kind: 'planner_operation', id: 'missing-run' }).first(), undefined);
  });
  test('recognizes statuses that represent active draft work', () => {
    assert.equal(isDraftOperationActive('generating'), true);
    assert.equal(isDraftOperationActive('refining'), true);
    assert.equal(isDraftOperationActive('executing'), true);
    assert.equal(isDraftOperationActive('review'), false);
  });

  test('atomically allows only one operation to claim a draft', async () => {
    await database('task_drafts').insert({ draft_id: 'draft-12345678', user_id: 'user-1', status: 'review' });

    const claims = await Promise.all([
      claimDraftOperation(database, 'draft-12345678', 'generating', { runId: 'generation-one' }),
      claimDraftOperation(database, 'draft-12345678', 'generating', { runId: 'generation-two' })
    ]);

    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await claimDraftOperation(database, 'draft-12345678', 'refining', { runId: 'refinement' }), false);
    assert.equal((await database('task_drafts').where({ draft_id: 'draft-12345678' }).first()).status, 'generating');
  });

  test('prevents preview and generation setup from overlapping', () => {
    assert.equal(claimDraftPreparation('preparing-draft', 'context-preview'), true);
    assert.equal(claimDraftPreparation('preparing-draft', 'plan-generation'), false);

    // A stale cleanup from another operation must not release the active owner.
    releaseDraftPreparation('preparing-draft', 'plan-generation');
    assert.equal(claimDraftPreparation('preparing-draft', 'plan-refinement'), false);

    releaseDraftPreparation('preparing-draft', 'context-preview');
    assert.equal(claimDraftPreparation('preparing-draft', 'plan-generation'), true);
    releaseDraftPreparation('preparing-draft', 'plan-generation');
  });

  test('recovers a stale refinement as a visible failure', async () => {
    const now = new Date('2026-08-01T12:00:00.000Z');
    await database('task_drafts').insert({
      draft_id: 'stale-refinement',
      user_id: 'user-1',
      status: 'refining',
      updated_at: '2026-08-01 11:20:00',
      refinement_result: JSON.stringify({ status: 'in_progress' })
    });

    const draft = await database('task_drafts').where({ draft_id: 'stale-refinement' }).first();
    const recovered = await recoverStaleRefinement(database, draft, { now });
    const result = JSON.parse(recovered.refinement_result as string);

    assert.equal(recovered.status, 'review');
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'Refinement stopped before completion. Please try again.');
    assert.equal(result.timestamp, now.toISOString());
  });

  test('stale recovery and a draft reset cannot release an unconfirmed planner run', async () => {
    const draftId = 'held-peer';
    await database('task_drafts').insert({ draft_id: draftId, user_id: 'user-1', status: 'review' });
    assert.equal(await claimDraftOperation(database, draftId, 'refining', {
      operation: 'peer_review', runId: 'peer-run', updates: { refinement_result: JSON.stringify({ runId: 'peer-run' }) },
    }), true);
    await database('task_drafts').where({ draft_id: draftId }).update({ updated_at: '2026-08-01 11:00:00' });
    const row = await database('task_drafts').where({ draft_id: draftId }).first();
    assert.equal((await recoverStaleRefinement(database, row, { now: new Date('2026-08-01T12:00:00Z') })).status, 'refining');
    // Simulate an explicit reset after cancellation. The marker is not a
    // mutable draft property and cannot be erased by the reset.
    await database('task_drafts').where({ draft_id: draftId }).update({ status: 'draft', refinement_result: null });
    assert.equal(await claimDraftOperation(database, draftId, 'generating', { runId: 'fresh-generation' }), false);
    await recordPlannerStop(database, draftId, 'peer-run');
    assert.equal(await claimDraftOperation(database, draftId, 'generating', { runId: 'fresh-generation' }), true);
  });

  test('legacy cancellation history allows retry but active legacy runs still need stop evidence', async () => {
    for (const status of ['generating', 'refining']) {
      const draftId = 'legacy-' + status;
      await database('task_drafts').insert({ draft_id: draftId, user_id: 'user-1', status,
        generation_trace: JSON.stringify({ runId: 'old-generation', abortedAt: '2026-01-01' }),
        refinement_result: JSON.stringify({ runId: 'old-refinement', action: 'cancelled' }) });
      const claim = () => claimDraftOperation(database, draftId, 'refining', { runId: 'retry-' + status });
      assert.equal(await hasOutstandingPlannerOperation(database, draftId), true);
      assert.equal(await claim(), false);
      await database('task_drafts').where({ draft_id: draftId }).update({ status: 'review' });
      assert.equal(await claim(), true);
    }
  });

  test('verified stop recovers only the exact stale refinement even with equal timestamps', async () => {
    const draftId = 'stale-verified';
    const row = database('task_drafts').where({ draft_id: draftId });
    await database('task_drafts').insert({ draft_id: draftId, user_id: 'user-1', status: 'review' });
    assert.equal(await claimDraftOperation(database, draftId, 'refining', {
      runId: 'lost', updates: { refinement_result: JSON.stringify({ runId: 'lost' }) },
    }), true);
    await row.clone().update({ updated_at: '2026-01-01 11:00:00' });
    const stale = await row.clone().first();
    await recordPlannerStop(database, draftId, 'lost');
    const options = { now: new Date('2026-01-01T12:00:00Z') };
    assert.equal((await recoverStaleRefinement(database, { ...stale, refinement_result: null }, options)).status, 'refining');
    assert.equal((await recoverStaleRefinement(database, stale, options)).status, 'review');
    assert.equal(await claimDraftOperation(database, draftId, 'refining', { runId: 'retry-lost' }), true);
  });

  test('does not release a fresh refinement', async () => {
    const now = new Date('2026-08-01T12:00:00.000Z');
    const refinementResult = JSON.stringify({ status: 'in_progress' });
    await database('task_drafts').insert({
      draft_id: 'fresh-refinement',
      user_id: 'user-1',
      status: 'refining',
      updated_at: '2026-08-01 11:30:00.001',
      refinement_result: refinementResult
    });

    const draft = await database('task_drafts').where({ draft_id: 'fresh-refinement' }).first();
    const unchanged = await recoverStaleRefinement(database, draft, { now });

    assert.equal(unchanged.status, 'refining');
    assert.equal(unchanged.refinement_result, refinementResult);
  });

  test('detects a legacy running container by operation and draft suffix', async () => {
    let observedArgs: string[] = [];
    const running = await hasRunningPlannerContainer(
      'draft-12345678',
      'plan-generation',
      async (_command, args) => {
        observedArgs = args;
        return {
          exitCode: 0,
          stdout: 'ffeeceebf178\n',
          stderr: '',
          messageTimestamps: new Map<string, string>()
        };
      }
    );

    assert.equal(running, true);
    assert.deepEqual(observedArgs, [
      'ps',
      '--filter', 'name=plan-generation-12345678',
      '--format', '{{.ID}}'
    ]);
  });
});
