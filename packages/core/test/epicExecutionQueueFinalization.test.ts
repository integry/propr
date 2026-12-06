import { up as blockedEvents } from '../src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';
import { up as epicQueueIssueStates } from '../src/db/migrations/20261112130000_add_epic_queue_issue_states.js';
import { up as epicQueueRecovery, down as removeEpicQueueRecovery } from '../src/db/migrations/20261003040000_add_epic_queue_recovery_intent.js';
import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { up } from '../src/db/migrations/20261003000000_add_epic_execution_queues.js';
import { up as epicQueueFinalization } from '../src/db/migrations/20261003010000_add_epic_queue_finalization.js';
import { up as epicQueueUseEpic } from '../src/db/migrations/20261003020000_add_epic_queue_use_epic.js';
import { up as epicQueueParallel, down as removeEpicQueueParallel } from '../src/db/migrations/20261003030000_add_epic_queue_parallel.js';
import { up as createJournal } from '../src/db/migrations/20261112160000_create_repository_events.js';

/** Which executions owe epic PR finalization, and how parallel epics resolve it. */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const starts: number[] = [];
const finalizations: string[] = [];
const reconciled: number[][] = [];
let markReadyFails = false;
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/services/taskPlanning/epicIssueLabelHandoff.js', { namedExports: {
  releaseEpicIssueLabels: async () => {},
} });
await mock.module('../src/config/planIssueManager.js', { namedExports: {
  PlanIssueStatus: { PENDING: 'pending', PROCESSING: 'processing', UNDER_REVIEW: 'under_review',
    IN_REFINEMENT: 'in_refinement', REFINEMENT_PROCESSING: 'refinement_processing', MERGED: 'merged', CLOSED: 'closed' },
} });
await mock.module('../src/webhook/planIssueTrigger.js', { namedExports: {
  labelPlanIssueForProcessing: async ({ issueNumber }: { issueNumber: number }) => { starts.push(issueNumber); },
  reconcileTerminalInProgressIssues: async (_repository: string, issues: Array<{ issue_number: number }>) => {
    reconciled.push(issues.map(issue => issue.issue_number).sort());
    return issues;
  },
  finalizeEpicPlanIfComplete: async (draftId: string, canFinalize: () => Promise<boolean>, _recover: unknown,
    onFailure?: (failure: { step: string; prNumber: number; error: string }) => Promise<void>) => {
    if (!await canFinalize()) return false;
    finalizations.push(draftId);
    // The epic PR policy step failed: it is reported, and finalization still completes.
    if (markReadyFails) await onFailure?.({ step: 'mark_ready', prNumber: 77, error: 'GraphQL refused' });
    // As the real finalizer does for `review` and `merge`: start Ultrafix on the epic PR, reporting a failure.
    const trigger = (await import('../src/services/epicPRUltrafix.js')).getEpicPRUltrafixTrigger();
    if (trigger) {
      try {
        const outcome = await trigger({ owner: 'acme', repo: 'repo', prNumber: 77, draftId, goal: null, maxCycles: null, canStart: canFinalize });
        if (outcome === 'pending' || outcome === 'deferred') return false;
      } catch (error) {
        await onFailure?.({ step: 'start_ultrafix', prNumber: 77, error: (error as Error).message });
      }
    }
    return true;
  },
} });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => {
  throw new Error('Unexpected GitHub call');
} } });
const { PlanIssueStatus: S } = await import('../src/config/planIssueManager.js');
const { setEpicPRUltrafixTrigger } = await import('../src/services/epicPRUltrafix.js');
const { createEpicExecutionQueue, getEpicExecutionQueue, summarizeEpicQueue, startEpicQueueHead,
  reconcileEpicExecutionQueues, onPlanIssueStatusChanged, finalizeCompletedEpicQueue } = await import('../src/services/taskPlanning/epicExecutionQueue.js');

await database.schema.createTable('task_drafts', table => {
  table.string('draft_id').primary(); table.boolean('paused').defaultTo(false); table.text('context_config');
});
await database.schema.createTable('plan_issues', table => {
  table.increments('id'); table.string('draft_id'); table.integer('issue_number'); table.integer('pr_number'); table.string('status');
});
await up(database);
await epicQueueFinalization(database);
await epicQueueUseEpic(database);
await epicQueueParallel(database);
await epicQueueRecovery(database);
await epicQueueIssueStates(database);
await blockedEvents(database);
await createJournal(database);
after(async () => database.destroy());
beforeEach(async () => {
  await database('epic_execution_queues').delete();
  await database('task_drafts').delete();
  await database('plan_issues').delete();
  await database('task_drafts').insert({ draft_id: 'draft', context_config: JSON.stringify({ epicLabel: 'base-old-epic' }) });
  await database('plan_issues').insert([10, 20, 30].map(issue_number => ({ draft_id: 'draft', issue_number, status: 'processing' })));
  await database('repository_events').delete();
  starts.length = 0; finalizations.length = 0; reconciled.length = 0; markReadyFails = false;
});
const parallel = { draftId: 'draft', repository: 'acme/repo', issues: [10, 20, 30], parallel: true };

test('running finalization again for a finalized epic does not start Ultrafix on the epic PR again', async () => {
  const ultrafixStarts: Array<{ draftId: string; prNumber: number }> = [];
  setEpicPRUltrafixTrigger(async ({ draftId, prNumber }) => { ultrafixStarts.push({ draftId, prNumber }); return 'started'; });
  try {
    await createEpicExecutionQueue(parallel);
    await database('plan_issues').where({ draft_id: 'draft' }).update({ status: 'merged' });
    await Promise.all([reconcileEpicExecutionQueues(), startEpicQueueHead('draft'), finalizeCompletedEpicQueue('draft')]);
    await reconcileEpicExecutionQueues();
    await finalizeCompletedEpicQueue('draft');
    assert.ok((await getEpicExecutionQueue('draft'))?.finalizedAt);
    assert.deepEqual(ultrafixStarts, [{ draftId: 'draft', prNumber: 77 }]);
  } finally {
    setEpicPRUltrafixTrigger(null);
  }
});

test('an Ultrafix start claimed by another attempt keeps finalization owed until a later run starts it', async () => {
  const outcomes = ['pending', 'started'] as const;
  let calls = 0;
  setEpicPRUltrafixTrigger(async () => outcomes[Math.min(calls++, 1)]);
  try {
    await createEpicExecutionQueue(parallel);
    await database('plan_issues').where({ draft_id: 'draft' }).update({ status: 'merged' });
    await reconcileEpicExecutionQueues();
    // The claim holder had not dispatched: finalization is not recorded, so reconciliation retries it.
    assert.equal((await getEpicExecutionQueue('draft'))?.finalizedAt, null);
    await reconcileEpicExecutionQueues();
    assert.ok((await getEpicExecutionQueue('draft'))?.finalizedAt);
    assert.equal(calls, 2);
  } finally {
    setEpicPRUltrafixTrigger(null);
  }
});

test('a failed Ultrafix start on the epic PR is journaled and finalization still completes', async () => {
  setEpicPRUltrafixTrigger(async () => { throw new Error('GitHub unavailable'); });
  try {
    await createEpicExecutionQueue(parallel);
    await database('plan_issues').where({ draft_id: 'draft' }).update({ status: 'merged' });
    await reconcileEpicExecutionQueues();
    assert.ok((await getEpicExecutionQueue('draft'))?.finalizedAt);
    const events = await database('repository_events').where({ domain: 'epic_queue', type: 'finalization_failed' });
    assert.deepEqual(events.map(event => JSON.parse(event.payload)), [{ step: 'start_ultrafix', prNumber: 77, error: 'GitHub unavailable' }]);
  } finally {
    setEpicPRUltrafixTrigger(null);
  }
});
async function finish(issueNumber: number, status: 'merged' | 'closed') {
  await database('plan_issues').where({ draft_id: 'draft', issue_number: issueNumber }).update({ status });
  await onPlanIssueStatusChanged('draft', issueNumber, status === 'merged' ? S.MERGED : S.CLOSED);
}

test('parallel epics finalize once after their last child finishes in any order, without dispatching', async () => {
  const created = await createEpicExecutionQueue(parallel);
  assert.deepEqual(summarizeEpicQueue(await getEpicExecutionQueue('draft')), { executionId: created.executionId, issues: [10, 20, 30], cursor: 0, head: null,
    status: 'active', advanceOn: 'merged', blockedReason: null, useEpic: true, autoMerge: false, executionMode: 'parallel', maxParallel: null,
    issueStates: [10, 20, 30].map(issue => ({ issue, state: 'dispatched', blockedKind: null, blockedReason: null,
      schedule: 'in_flight', dependsOn: [], waitingOn: [] })) });
  await startEpicQueueHead('draft');
  await finish(30, 'merged');
  await finish(10, 'closed');
  assert.equal((await getEpicExecutionQueue('draft'))?.status, 'active');
  assert.deepEqual(finalizations, []);
  await Promise.all([finish(20, 'merged'), startEpicQueueHead('draft'), reconcileEpicExecutionQueues()]);
  const queue = await getEpicExecutionQueue('draft');
  assert.equal(queue?.status, 'completed');
  assert.ok(queue?.finalizedAt);
  assert.deepEqual(finalizations, ['draft']);
  assert.deepEqual(starts, []);
});

test('a failed mark-ready step is journaled once and finalization still completes', async () => {
  markReadyFails = true;
  const created = await createEpicExecutionQueue(parallel);
  await finish(10, 'merged');
  await finish(20, 'merged');
  await finish(30, 'merged');
  await reconcileEpicExecutionQueues();
  const queue = await getEpicExecutionQueue('draft');
  assert.equal(queue?.status, 'completed');
  assert.ok(queue?.finalizedAt);
  assert.deepEqual(finalizations, ['draft']);
  const events = await database('repository_events').where({ domain: 'epic_queue', type: 'finalization_failed' });
  assert.equal(events.length, 1);
  assert.equal(events[0].entity_id, created.executionId);
  assert.equal(events[0].plan_id, 'draft');
  assert.deepEqual(JSON.parse(events[0].payload), { step: 'mark_ready', prNumber: 77, error: 'GraphQL refused' });
});

test('a paused parallel epic keeps its finalization owed until resumed', async () => {
  await createEpicExecutionQueue(parallel);
  await database('task_drafts').where({ draft_id: 'draft' }).update({ paused: true });
  await database('plan_issues').where({ draft_id: 'draft' }).update({ status: 'merged' });
  await reconcileEpicExecutionQueues();
  assert.equal((await getEpicExecutionQueue('draft'))?.status, 'completed');
  assert.equal((await getEpicExecutionQueue('draft'))?.finalizedAt, null);
  assert.deepEqual(finalizations, []);
  await database('task_drafts').where({ draft_id: 'draft' }).update({ paused: false });
  await reconcileEpicExecutionQueues();
  assert.deepEqual(finalizations, ['draft']);
});

test('reconciliation checks every running parallel child, not only the first', async () => {
  await createEpicExecutionQueue(parallel);
  await reconcileEpicExecutionQueues();
  assert.deepEqual(reconciled, [[10, 20, 30]]);
});

test('a completed non-epic queue resolves finalization without labeling a historical epic', async () => {
  await createEpicExecutionQueue({ draftId: 'draft', repository: 'acme/repo', issues: [10, 30],
    advanceOn: 'terminal', autoMerge: true, useEpic: false });
  await finish(10, 'merged');
  await finish(30, 'closed');
  const queue = await getEpicExecutionQueue('draft');
  assert.equal(queue?.status, 'completed');
  assert.ok(queue?.finalizedAt);
  assert.deepEqual(finalizations, []);
  assert.deepEqual(await reconcileEpicExecutionQueues(), { reconciled: 0 });
  assert.deepEqual(finalizations, []);
});

test('parallel migration keeps existing queues sequential and rolls back', async () => {
  const oldDatabase = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await oldDatabase.schema.createTable('task_drafts', table => { table.string('draft_id').primary(); });
    await up(oldDatabase);
    await epicQueueFinalization(oldDatabase);
    await epicQueueUseEpic(oldDatabase);
    await oldDatabase('task_drafts').insert({ draft_id: 'old' });
    await oldDatabase('epic_execution_queues').insert({ draft_id: 'old', execution_id: 'execution',
      repository: 'acme/repo', issues: '[10]', cursor: 0, status: 'active', created_at: 100, updated_at: 100 });
    await epicQueueParallel(oldDatabase);
    await epicQueueIssueStates(oldDatabase);
    await blockedEvents(oldDatabase);
    assert.equal((await getEpicExecutionQueue('old', { database: oldDatabase }))?.parallel, false);
    await removeEpicQueueParallel(oldDatabase);
    assert.equal(Object.hasOwn(await oldDatabase('epic_execution_queues').where({ draft_id: 'old' }).first(), 'parallel'), false);
  } finally {
    await oldDatabase.destroy();
  }
});

test('replacement transfers only unresolved epic finalization, independent of child branch selectors', async () => {
  await createEpicExecutionQueue({ ...parallel, issues: [10] });
  await finish(10, 'merged');
  assert.equal((await getEpicExecutionQueue('draft'))?.finalizedAt, null);
  await createEpicExecutionQueue({ ...parallel, issues: [20, 30], useEpic: false });
  assert.equal((await getEpicExecutionQueue('draft'))?.owesEpicFinalization, true);
  await finish(20, 'merged');
  await finish(30, 'merged');
  assert.deepEqual(finalizations, ['draft']);
  await createEpicExecutionQueue({ ...parallel, useEpic: false });
  await startEpicQueueHead('draft');
  assert.equal((await getEpicExecutionQueue('draft'))?.owesEpicFinalization, false);
  assert.deepEqual(finalizations, ['draft']);
});

test('recovery migration backfills unresolved epic obligations and rolls back', async () => {
  const oldDatabase = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await oldDatabase.schema.createTable('task_drafts', table => { table.string('draft_id').primary(); });
    await up(oldDatabase);
    await epicQueueFinalization(oldDatabase);
    await epicQueueUseEpic(oldDatabase);
    await epicQueueParallel(oldDatabase);
    for (const [id, useEpic, finalizedAt] of [['owed', true, null], ['historical', true, 100], ['non-epic', false, null]] as const) {
      await oldDatabase('task_drafts').insert({ draft_id: id });
      await oldDatabase('epic_execution_queues').insert({ draft_id: id, execution_id: id,
        repository: 'acme/repo', issues: '[10]', cursor: 1, status: 'completed', use_epic: useEpic,
        finalized_at: finalizedAt, created_at: 100, updated_at: 100 });
    }
    await epicQueueRecovery(oldDatabase);
    await epicQueueIssueStates(oldDatabase);
    await blockedEvents(oldDatabase);
    assert.equal((await getEpicExecutionQueue('owed', { database: oldDatabase }))?.owesEpicFinalization, true);
    assert.equal((await getEpicExecutionQueue('historical', { database: oldDatabase }))?.owesEpicFinalization, false);
    assert.equal((await getEpicExecutionQueue('non-epic', { database: oldDatabase }))?.owesEpicFinalization, false);
    await removeEpicQueueRecovery(oldDatabase);
    const row = await oldDatabase('epic_execution_queues').first();
    assert.equal(Object.hasOwn(row, 'head_selection'), false);
    assert.equal(Object.hasOwn(row, 'owes_epic_finalization'), false);
  } finally { await oldDatabase.destroy(); }
});
