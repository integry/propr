import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex from 'knex';

/**
 * The plan spend ceiling: the pure decision, the guard on every epic dispatch path
 * (sequential, auto-merge chain, graph, parallel retry), the idempotent pause with one
 * notification and one journal event, resume refusal, a manual pause, and the remaining
 * plan budget that lowers (never raises) an issue's run cap.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const starts: number[] = [];
const notifications: Array<{ draftId: string; spentUsd: number; ceilingUsd: number }> = [];
const budgets: Array<{ repository: string; issueNumber: number; remainingUsd: number | null }> = [];
let spentUsd = 0;
let spendReads = 0;
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };

/**
 * The database the services use. `interleaveAfterNextRead` runs another writer right after the
 * next `.first()` read through it resolves, so a test can commit a concurrent change between a
 * service's read and its write.
 */
let afterNextRead: (() => Promise<void>) | null = null;
const interleaveAfterNextRead = (run: () => Promise<void>) => { afterNextRead = run; };
const serviceDb = new Proxy(database, {
  apply(target, _thisArg, args: Parameters<typeof database>) {
    const query = target(...args);
    if (afterNextRead) {
      const run = afterNextRead;
      afterNextRead = null;
      const first = query.first.bind(query);
      (query as unknown as { first: (...a: unknown[]) => Promise<unknown> }).first = (...a: unknown[]) =>
        (first as (...b: unknown[]) => Promise<unknown>)(...a).then(async row => { await run(); return row; });
    }
    return query;
  },
});
await mock.module('../src/db/connection.js', { namedExports: { db: serviceDb } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => true }) } });
await mock.module('../src/services/taskPlanning/epicIssueLabelHandoff.js', { namedExports: { releaseEpicIssueLabels: async () => {} } });
await mock.module('../src/config/planIssueManager.js', { namedExports: {
  PlanIssueStatus: { PENDING: 'pending', PROCESSING: 'processing', UNDER_REVIEW: 'under_review',
    IN_REFINEMENT: 'in_refinement', REFINEMENT_PROCESSING: 'refinement_processing', MERGED: 'merged', CLOSED: 'closed' },
  updatePlanIssue: async () => {},
} });
await mock.module('../src/webhook/planIssueTrigger.js', { namedExports: {
  // The real start stores `planBudgetUsd` for the run (null clears it); planIssueTriggerPlanBudget.test.ts covers that.
  labelPlanIssueForProcessing: async ({ repository, issueNumber, planBudgetUsd }: { repository: string; issueNumber: number; planBudgetUsd?: number | null }) => {
    if (planBudgetUsd !== undefined) budgets.push({ repository, issueNumber, remainingUsd: planBudgetUsd });
    starts.push(issueNumber);
  },
  reconcileTerminalInProgressIssues: async (_repository: string, issues: unknown[]) => issues,
  finalizeEpicPlanIfComplete: async () => true,
} });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => { throw new Error('Unexpected GitHub call'); } } });
await mock.module('../src/services/taskPlanning/planSpend.js', { namedExports: {
  readPlanSpend: async (draftId: string) => { spendReads++; return { draftId, totalUsd: spentUsd }; },
} });
let notifyFailure: Error | null = null;
await mock.module('../src/services/taskPlanning/planSpendCeilingNotify.js', { namedExports: {
  notifyPlanSpendCeilingPause: async (pause: { draftId: string; spentUsd: number; ceilingUsd: number }) => {
    if (notifyFailure) throw notifyFailure;
    notifications.push(pause);
  },
} });

const { resolveRunCostCap } = await import('../src/budget/runCostCap.js');
const { decidePlanSpendDispatch, resolvePlanSpendCeiling, planSpendCeilingMessage, gatePlanDispatch, deliverPendingPlanSpendCeilingNotifications,
  pausePlanForSpendCeiling } =
  await import('../src/services/taskPlanning/planSpendCeiling.js');
const { createEpicExecutionQueue, getEpicExecutionQueue, startEpicQueueHead, onPlanIssueStatusChanged, reconcileEpicExecutionQueues } =
  await import('../src/services/taskPlanning/epicExecutionQueue.js');
const { pauseDraft, resumeDraft, getDraftPauseState } = await import('../src/services/taskPlanning/draftPauseResume.js');
const { PlanIssueStatus: S } = await import('../src/config/planIssueManager.js');

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const DRAFT = 'draft-ceiling';
beforeEach(async () => {
  await database('epic_execution_queue_issues').delete();
  await database('epic_execution_queues').delete();
  await database('plan_issues').delete();
  await database('task_drafts').delete();
  await database('repository_events').delete();
  afterNextRead = null; starts.length = 0; notifications.length = 0; budgets.length = 0; spentUsd = 0; spendReads = 0; notifyFailure = null;
});

async function seed(contextConfig: Record<string, unknown> = { maxPlanCostUsd: 10 }, issues = [10, 30, 40]) {
  await database('task_drafts').insert({ draft_id: DRAFT, user_id: '123', repository: 'acme/repo', status: 'executed', name: 'Ceiling',
    context_config: JSON.stringify({ epicLabel: 'base-epic', ...contextConfig }) });
  await database('plan_issues').insert(issues.map(issue_number => ({ draft_id: DRAFT, repository: 'acme/repo', issue_number, status: 'pending' })));
}
const setStatus = (issueNumber: number, status: string) =>
  database('plan_issues').where({ draft_id: DRAFT, issue_number: issueNumber }).update({ status });
const draftRow = () => database('task_drafts').where({ draft_id: DRAFT }).first();
const pauseEvents = () => database('repository_events').where({ domain: 'plan', type: 'paused', plan_id: DRAFT });

/** Settles the head as merged and lets every driver (webhook, status hook, sweep, resume check) observe it. */
async function mergeAndObserveRepeatedly(issueNumber: number) {
  await setStatus(issueNumber, 'merged');
  await Promise.all([onPlanIssueStatusChanged(DRAFT, issueNumber, S.MERGED), startEpicQueueHead(DRAFT)]);
  await onPlanIssueStatusChanged(DRAFT, issueNumber, S.MERGED);
  await reconcileEpicExecutionQueues();
  await startEpicQueueHead(DRAFT);
}

async function assertPausedOnce(ceilingUsd: number) {
  const draft = await draftRow();
  assert.equal(Boolean(draft.paused), true);
  assert.equal(draft.pause_reason, 'spend_ceiling');
  assert.deepEqual(JSON.parse(draft.pause_details), { spentUsd, ceilingUsd, source: 'plan' });
  assert.equal(notifications.length, 1, 'exactly one notification');
  assert.deepEqual({ ...notifications[0], pausedAt: undefined, draft: undefined },
    { draftId: DRAFT, spentUsd, ceilingUsd, source: 'plan', pausedAt: undefined, draft: undefined });
  const events = await pauseEvents();
  assert.equal(events.length, 1, 'exactly one journal event');
  assert.deepEqual(JSON.parse(events[0].payload), { reason: 'spend_ceiling', spentUsd, ceilingUsd, source: 'plan' });
}

test('the guard decision is pure: no ceiling allows, spend at or above the ceiling refuses', () => {
  assert.deepEqual(decidePlanSpendDispatch(50, null), { allowed: true, remainingUsd: null });
  assert.deepEqual(decidePlanSpendDispatch(7, { ceilingUsd: 10, source: 'plan' }), { allowed: true, remainingUsd: 3 });
  assert.deepEqual(decidePlanSpendDispatch(10, { ceilingUsd: 10, source: 'plan' }), { allowed: false, remainingUsd: 0 });
  assert.deepEqual(decidePlanSpendDispatch(12.5, { ceilingUsd: 10, source: 'plan' }), { allowed: false, remainingUsd: 0 });
  assert.deepEqual(resolvePlanSpendCeiling({ maxPlanCostUsd: 20 }, 50), { ceilingUsd: 20, source: 'plan' });
  assert.deepEqual(resolvePlanSpendCeiling('{"maxPlanCostUsd":0}', 50), { ceilingUsd: 50, source: 'instance_default' });
  assert.equal(resolvePlanSpendCeiling({}, 0), null);
  assert.equal(resolvePlanSpendCeiling(null, undefined), null);
  assert.match(planSpendCeilingMessage(12.5, 10), /\$12\.50.*\$10\.00/);
});

test('the remaining plan budget lowers a run cap and never raises it', () => {
  assert.deepEqual(resolveRunCostCap({ instanceDefault: 10, planBudget: 3 }), { capUsd: 3, source: 'override' });
  assert.deepEqual(resolveRunCostCap({ instanceDefault: 10, planBudget: 30 }), { capUsd: 10, source: 'instance_default' });
  assert.deepEqual(resolveRunCostCap({ override: 2, planBudget: 3 }), { capUsd: 2, source: 'override' });
  assert.deepEqual(resolveRunCostCap({ workflow: 5, instanceDefault: 10, planBudget: 4 }), { capUsd: 4, source: 'override' });
  assert.deepEqual(resolveRunCostCap({ planBudget: 3 }), { capUsd: 3, source: 'override' });
  assert.equal(resolveRunCostCap({ instanceDefault: 10 })?.capUsd, 10);
});

test('a dispatched issue gets the remaining plan budget for its run (3 USD left with a 10 USD instance cap runs at 3)', async () => {
  await seed({ maxPlanCostUsd: 20 });
  spentUsd = 17;
  const started: Array<{ issueNumber: number; planBudgetUsd?: number | null }> = [];
  const start = await gatePlanDispatch(DRAFT, async (input: { repository: string; issueNumber: number; planBudgetUsd?: number | null }) => {
    started.push({ issueNumber: input.issueNumber, planBudgetUsd: input.planBudgetUsd });
  });
  assert.ok(start);
  await start!({ repository: 'acme/repo', issueNumber: 10 });
  assert.deepEqual(started, [{ issueNumber: 10, planBudgetUsd: 3 }]);
  assert.deepEqual(resolveRunCostCap({ instanceDefault: 10, planBudget: started[0].planBudgetUsd! }), { capUsd: 3, source: 'override' });
});

test('an issue restarted after its ceiling is cleared dispatches without a plan budget, clearing the stored one', async () => {
  await seed({ maxPlanCostUsd: 20 });
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30] });
  spentUsd = 17;
  await startEpicQueueHead(DRAFT);
  assert.deepEqual(budgets, [{ repository: 'acme/repo', issueNumber: 10, remainingUsd: 3 }]);
  // The owner clears the ceiling (the instance default is off) and issue #10 is started again.
  await database('task_drafts').where({ draft_id: DRAFT }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic' }) });
  await database('epic_execution_queue_issues').where({ draft_id: DRAFT, issue_number: 10 }).update({ state: 'pending', dispatched_at: null });
  await startEpicQueueHead(DRAFT);
  assert.deepEqual(starts, [10, 10]);
  assert.deepEqual(budgets.at(-1), { repository: 'acme/repo', issueNumber: 10, remainingUsd: null }, 'the stale 3 USD budget is cleared');
  assert.equal(spendReads, 1, 'only the dispatch under the ceiling read the spend');
});

test('sequential: the next issue is not dispatched once spend reaches the ceiling; the plan pauses once', async () => {
  await seed();
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30, 40] });
  spentUsd = 4;
  await startEpicQueueHead(DRAFT);
  assert.deepEqual(starts, [10]);
  assert.deepEqual(budgets, [{ repository: 'acme/repo', issueNumber: 10, remainingUsd: 6 }]);
  spentUsd = 10.25;
  await mergeAndObserveRepeatedly(10);
  assert.deepEqual(starts, [10], 'issue #30 is not dispatched');
  await assertPausedOnce(10);
  assert.equal((await getEpicExecutionQueue(DRAFT))!.items.find(item => item.issueNumber === 30)!.state, 'pending');
});

test('auto-merge chain: the ceiling holds the next issue of the chain', async () => {
  await seed();
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30], autoMerge: true, useEpic: false });
  await startEpicQueueHead(DRAFT);
  assert.deepEqual(starts, [10]);
  spentUsd = 11;
  await mergeAndObserveRepeatedly(10);
  assert.deepEqual(starts, [10]);
  await assertPausedOnce(10);
});

test('graph: a ready issue is not claimed once spend reaches the ceiling; the running one is left alone', async () => {
  await seed();
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30, 40], mode: 'graph', maxParallel: 2,
    dependsOn: new Map([[40, [10]]]) });
  spentUsd = 2;
  await startEpicQueueHead(DRAFT);
  assert.deepEqual(starts.sort((a, b) => a - b), [10, 30]);
  await setStatus(30, 'processing');
  spentUsd = 10;
  await mergeAndObserveRepeatedly(10);
  assert.deepEqual(starts.sort((a, b) => a - b), [10, 30], 'issue #40 is not dispatched');
  await assertPausedOnce(10);
  const queue = (await getEpicExecutionQueue(DRAFT))!;
  // The running issue is not cancelled: it keeps its claim and its plan status.
  assert.equal(queue.items.find(item => item.issueNumber === 30)!.state, 'dispatched');
  assert.equal((await database('plan_issues').where({ draft_id: DRAFT, issue_number: 30 }).first()).status, 'processing');
});

test('parallel retry: a retried child is not dispatched once spend reaches the ceiling', async () => {
  await seed();
  const queue = await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30], parallel: true });
  await setStatus(10, 'processing');
  // A retry put child #30 back to pending without a claim.
  await database('epic_execution_queue_issues').where({ draft_id: DRAFT, execution_id: queue.executionId, issue_number: 30 })
    .update({ state: 'pending', dispatched_at: null });
  spentUsd = 15;
  await startEpicQueueHead(DRAFT);
  await reconcileEpicExecutionQueues();
  await startEpicQueueHead(DRAFT);
  assert.deepEqual(starts, []);
  await assertPausedOnce(10);
  assert.equal((await database('plan_issues').where({ draft_id: DRAFT, issue_number: 10 }).first()).status, 'processing', 'the running child continues');
});

test('resume is refused while spend is at or above the ceiling and continues the plan once it is raised', async () => {
  await seed();
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30] });
  await startEpicQueueHead(DRAFT);
  spentUsd = 12;
  await mergeAndObserveRepeatedly(10);
  assert.equal((await getDraftPauseState(DRAFT)).pauseReason, 'spend_ceiling');

  const refused = await resumeDraft(DRAFT);
  assert.equal(refused.success, false);
  assert.equal(refused.code, 'PLAN_SPEND_CEILING_REACHED');
  assert.match(refused.error!, /\$12\.00.*\$10\.00/);
  assert.equal(Boolean((await draftRow()).paused), true);
  assert.deepEqual(starts, [10]);

  await database('task_drafts').where({ draft_id: DRAFT }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic', maxPlanCostUsd: 25 }) });
  const resumed = await resumeDraft(DRAFT);
  assert.equal(resumed.success, true);
  const draft = await draftRow();
  assert.equal(Boolean(draft.paused), false);
  assert.equal(draft.pause_reason, null);
  assert.equal(draft.pause_details, null);
  assert.deepEqual(starts, [10, 30]);
  assert.deepEqual(budgets.at(-1), { repository: 'acme/repo', issueNumber: 30, remainingUsd: 13 });
  assert.equal(notifications.length, 1);
});

test('clearing the ceiling also lets a spend-ceiling pause resume', async () => {
  await seed();
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30] });
  await startEpicQueueHead(DRAFT);
  spentUsd = 10;
  await mergeAndObserveRepeatedly(10);
  await database('task_drafts').where({ draft_id: DRAFT }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic' }) });
  assert.equal((await resumeDraft(DRAFT, { loadInstanceCeiling: async () => 0 })).success, true);
  assert.deepEqual(starts, [10, 30]);
});

test('a manual pause records no reason and is distinguishable from a spend pause', async () => {
  await seed();
  const paused = await pauseDraft(DRAFT);
  assert.equal(paused.success, true);
  assert.equal(paused.pauseReason, null);
  const state = await getDraftPauseState(DRAFT);
  assert.deepEqual({ paused: state.paused, pauseReason: state.pauseReason, pauseDetails: state.pauseDetails }, { paused: true, pauseReason: null, pauseDetails: null });
  // Spend over the ceiling does not keep a manual pause from resuming; the next dispatch checks it.
  spentUsd = 50;
  assert.equal((await resumeDraft(DRAFT)).success, true);
  assert.equal(notifications.length, 0);
});

test('a manual pause racing a spend-ceiling pause keeps the spend pause, its amounts and its owed notification', async () => {
  await seed();
  const details = { spentUsd: 12, ceilingUsd: 10, source: 'plan' as const };
  notifyFailure = new Error('notification store unavailable');
  // The owner's pause reads the plan unpaused; the queue's ceiling pause commits (its delivery fails) before the manual write.
  interleaveAfterNextRead(async () => { assert.equal(await pausePlanForSpendCeiling(DRAFT, details, { database }), true); });
  const paused = await pauseDraft(DRAFT);
  const draft = await draftRow();
  assert.equal(paused.success, true);
  assert.equal(paused.paused, true);
  assert.equal(paused.pauseReason, 'spend_ceiling');
  assert.deepEqual(paused.pauseDetails, details);
  assert.equal(paused.pausedAt, draft.paused_at);
  assert.equal(draft.pause_reason, 'spend_ceiling');
  assert.deepEqual(JSON.parse(draft.pause_details), details);
  assert.equal(Boolean(draft.pause_notification_pending), true, 'the failed delivery stays owed');
  assert.equal((await getDraftPauseState(DRAFT)).pauseReason, 'spend_ceiling');

  notifyFailure = null;
  assert.equal(await deliverPendingPlanSpendCeilingNotifications({ database, now: () => Date.now() + 120_000 }), 1);
  assert.equal(notifications.length, 1);
});

test('a stale resume does not clear a spend-ceiling pause committed after its read', async () => {
  await seed();
  spentUsd = 12;
  await pauseDraft(DRAFT);
  notifyFailure = new Error('notification store unavailable');
  // This resume reads the manual pause; meanwhile another resume clears it and the ceiling pauses the plan.
  interleaveAfterNextRead(async () => {
    await database('task_drafts').where({ draft_id: DRAFT }).update({ paused: false, paused_at: null });
    assert.equal(await pausePlanForSpendCeiling(DRAFT, { spentUsd: 12, ceilingUsd: 10, source: 'plan' }, { database }), true);
  });
  const resumed = await resumeDraft(DRAFT);
  assert.equal(resumed.success, false);
  assert.equal(resumed.code, 'PLAN_SPEND_CEILING_REACHED');
  const draft = await draftRow();
  assert.equal(Boolean(draft.paused), true);
  assert.equal(draft.pause_reason, 'spend_ceiling');
  assert.equal(Boolean(draft.pause_notification_pending), true);
});

test('a plan without a ceiling, with the instance default off, never reads its spend and dispatches as before', async () => {
  await seed({});
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30] });
  spentUsd = 1_000;
  await startEpicQueueHead(DRAFT);
  await mergeAndObserveRepeatedly(10);
  assert.deepEqual(starts, [10, 30]);
  assert.equal(spendReads, 0);
  // No budget is stored; any an earlier dispatch under a ceiling stored is cleared.
  assert.deepEqual(budgets, [{ repository: 'acme/repo', issueNumber: 10, remainingUsd: null }, { repository: 'acme/repo', issueNumber: 30, remainingUsd: null }]);
  assert.equal(Boolean((await draftRow()).paused), false);
  assert.equal(notifications.length, 0);
});

test('the instance default applies to a plan without its own ceiling', async () => {
  await seed({});
  spentUsd = 50;
  const start = await gatePlanDispatch(DRAFT, async () => {}, { loadInstanceCeiling: async () => 40 });
  assert.equal(start, null);
  const draft = await draftRow();
  assert.equal(draft.pause_reason, 'spend_ceiling');
  assert.deepEqual(JSON.parse(draft.pause_details), { spentUsd: 50, ceilingUsd: 40, source: 'instance_default' });
});

test('a failed pause notification stays owed and the recovery sweep delivers it once', async () => {
  await seed();
  await createEpicExecutionQueue({ draftId: DRAFT, repository: 'acme/repo', issues: [10, 30] });
  await startEpicQueueHead(DRAFT);
  spentUsd = 11;
  notifyFailure = new Error('notification store unavailable');
  await setStatus(10, 'merged');
  await onPlanIssueStatusChanged(DRAFT, 10, S.MERGED);
  assert.equal(Boolean((await draftRow()).paused), true);
  assert.equal(notifications.length, 0);
  assert.equal(Boolean((await draftRow()).pause_notification_pending), true, 'the failed delivery stays owed');

  // Later observers see a paused plan; the sweep retries the owed delivery once its grace has passed.
  notifyFailure = null;
  await onPlanIssueStatusChanged(DRAFT, 10, S.MERGED);
  await startEpicQueueHead(DRAFT);
  assert.equal(notifications.length, 0);
  assert.equal(await deliverPendingPlanSpendCeilingNotifications({ database, now: () => Date.now() + 120_000 }), 1);
  await reconcileEpicExecutionQueues({ now: () => Date.now() + 120_000 });
  assert.equal(await deliverPendingPlanSpendCeilingNotifications({ database, now: () => Date.now() + 120_000 }), 0);
  assert.equal(Boolean((await draftRow()).pause_notification_pending), false);
  await assertPausedOnce(10);
  assert.equal((notifications[0] as { pausedAt?: string }).pausedAt, new Date(Date.parse((await draftRow()).paused_at)).toISOString(), 'the original pause is notified');
});

test('a pause interrupted before its notification is delivered by the recovery sweep, not for a resumed plan', async () => {
  await seed();
  // The pause committed with its notification owed; the process stopped before delivering it.
  const pausedAt = new Date(Date.now() - 300_000).toISOString();
  await database('task_drafts').where({ draft_id: DRAFT }).update({ paused: true, paused_at: pausedAt, pause_reason: 'spend_ceiling',
    pause_details: JSON.stringify({ spentUsd: 12, ceilingUsd: 10, source: 'plan' }), pause_notification_pending: true });
  await reconcileEpicExecutionQueues();
  assert.equal(notifications.length, 1);
  assert.deepEqual({ ...notifications[0], draft: undefined },
    { draftId: DRAFT, pausedAt, spentUsd: 12, ceilingUsd: 10, source: 'plan', draft: undefined });
  await reconcileEpicExecutionQueues();
  assert.equal(notifications.length, 1, 'delivered once');

  // A plan resumed before the sweep no longer owes the card.
  await database('task_drafts').where({ draft_id: DRAFT }).update({ pause_notification_pending: true });
  assert.equal((await resumeDraft(DRAFT)).success, true);
  await reconcileEpicExecutionQueues();
  assert.equal(notifications.length, 1);
});
