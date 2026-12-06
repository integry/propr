import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { fileURLToPath } from 'node:url';
import { ULTRAFIX_OUTCOMES } from '@propr/shared';

/**
 * The end of an epic's finalization: once the Ultrafix loop on the epic PR ends, the plan's
 * `epicOnComplete` policy decides the result (`merged`, `ready_to_merge`, `needs_attention`),
 * one `epic_queue` / `finalized` event is journaled per loop end, and a person is notified
 * unless the PR was handed to auto-merge.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
const publisher = await import('../src/utils/eventPublisher.js');
await mock.module('../src/utils/eventPublisher.js', { namedExports: { ...publisher, getEventPublisher: () => ({
  publishActivity: async () => true,
  publishNotificationUpdate: async () => true,
}) } });
let repositories: Array<{ name: string; notificationsEnabled?: boolean }> = [];
const config = await import('../src/config/configManager.js');
await mock.module('../src/config/configManager.js', { namedExports: { ...config, loadMonitoredReposRaw: async () => repositories } });
const unexpectedGitHubCall = async () => {
  throw new Error('Unexpected GitHub call');
};
await mock.module('../src/auth/githubAuth.js', { namedExports: {
  getAuthenticatedOctokit: unexpectedGitHubCall, getGitHubInstallationToken: unexpectedGitHubCall,
} });
const { epicFinalizationResult, epicPlanOnComplete, recordEpicPRFinalization, epicFinalizationNotification } =
  await import('../src/services/taskPlanning/epicPRFinalization.js');
const { resolveEpicPullRequestPlan } = await import('../src/services/epicReviewContext.js');
const { recordPendingEpicMergeHandoff, settleEpicMergeHandoff, epicMergeHandoffKey } = await import('../src/services/taskPlanning/epicMergeHandoff.js');
const { NotificationService } = await import('../src/services/notificationService.js');

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const EPIC = '100-epic-finalize-plan-abc';
let draftCounter = 0;
let draftId = 'draft-0';

async function seedPlan(epicOnComplete: string | undefined, { queue = true }: { queue?: boolean } = {}): Promise<void> {
  draftId = `draft-${++draftCounter}`;
  for (const table of ['epic_execution_queue_issues', 'epic_execution_queues', 'plan_issues', 'task_drafts']) await database(table).delete();
  await database('task_drafts').insert({
    draft_id: draftId, user_id: 'owner', repository: 'acme/repo', name: 'Checkout epic',
    context_config: JSON.stringify({ epicLabel: `base-${EPIC}`, ...(epicOnComplete ? { epicOnComplete } : {}) }),
    plan_json: JSON.stringify([{ id: 'a', title: 'First', issue_number: 100 }]),
  });
  await database('plan_issues').insert({ draft_id: draftId, repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged',
    created_at: '2026-12-01T00:00:00Z' });
  if (queue) {
    await database('epic_execution_queues').insert({ draft_id: draftId, execution_id: `exec-${draftId}`, repository: 'acme/repo',
      issues: '[100]', status: 'completed', mode: 'sequential', created_at: 1, updated_at: 1 });
    await database('epic_execution_queue_issues').insert({ draft_id: draftId, execution_id: `exec-${draftId}`, position: 0,
      created_at: 1, updated_at: 1, issue_number: 100, state: 'done' });
  }
}

beforeEach(async () => {
  repositories = [];
  await database('instance_members').delete();
});

const plan = async () => {
  const resolved = await resolveEpicPullRequestPlan('acme/repo', { number: 900, headBranch: EPIC });
  assert.ok(resolved);
  return resolved;
};
const finalizedEvents = () => database('repository_events').where({ domain: 'epic_queue', type: 'finalized', plan_id: draftId }).select();
const inbox = async () => (await new NotificationService({ database }).listNotifications('owner')).notifications
  .filter(card => card.target.type === 'plan' && card.target.draftId === draftId);

test('the result follows the policy and the Ultrafix outcome', () => {
  assert.equal(epicFinalizationResult('merge', 'goal_reached'), 'merged');
  assert.equal(epicFinalizationResult('review', 'goal_reached'), 'ready_to_merge');
  for (const outcome of ULTRAFIX_OUTCOMES.filter(outcome => outcome !== 'goal_reached')) {
    assert.equal(epicFinalizationResult('merge', outcome), 'needs_attention', outcome);
    assert.equal(epicFinalizationResult('review', outcome), 'needs_attention', outcome);
  }
  for (const outcome of ULTRAFIX_OUTCOMES) assert.equal(epicFinalizationResult('none', outcome), null, 'policy none leaves the PR alone');
});

test('the epic PR plan resolves from its branch with its policy, owner and execution', async () => {
  await seedPlan('merge');
  const resolved = await plan();
  assert.equal(resolved.draftId, draftId);
  assert.equal(resolved.userId, 'owner');
  assert.equal(resolved.executionId, `exec-${draftId}`);
  assert.equal(epicPlanOnComplete(resolved), 'merge');
  assert.equal(await resolveEpicPullRequestPlan('acme/repo', { number: 900, headBranch: '100-feature' }), null, 'not an epic branch');
  await seedPlan(undefined);
  assert.equal(epicPlanOnComplete(await plan()), 'none');
});

test('policy review, goal reached: one ready-to-merge notification and one finalized event per loop end', async () => {
  await seedPlan('review');
  const input = { repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'ready_to_merge' as const,
    outcome: 'goal_reached' as const, score: 9, goal: 8, workEpoch: 3 };
  await recordEpicPRFinalization(input, { database });
  await recordEpicPRFinalization(input, { database });

  const events = await finalizedEvents();
  assert.equal(events.length, 1, 'a repeated finish of the same loop records nothing');
  assert.equal(events[0].entity_id, `exec-${draftId}`);
  assert.deepEqual(JSON.parse(events[0].payload), { prNumber: 900, result: 'ready_to_merge', outcome: 'goal_reached', score: 9 });

  const cards = await inbox();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].kind, 'plan');
  assert.equal(cards[0].severity, 'success');
  assert.equal(cards[0].title, 'Epic PR #900 is ready to merge');
  assert.match(cards[0].body, /did not merge it/);
  assert.deepEqual(cards[0].action, { type: 'external_link', label: 'Open pull request', href: 'https://github.com/acme/repo/pull/900' });

  // A loop a person restarts later is its own finalization.
  await recordEpicPRFinalization({ ...input, workEpoch: 4 }, { database });
  assert.equal((await finalizedEvents()).length, 2);
});

test('any other loop end: a needs-attention notification names the outcome and the last score', async () => {
  await seedPlan('merge');
  await recordEpicPRFinalization({ repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'needs_attention',
    outcome: 'cycles_exhausted', score: 6, goal: 8, workEpoch: 1 }, { database });

  const [event] = await finalizedEvents();
  assert.deepEqual(JSON.parse(event.payload), { prNumber: 900, result: 'needs_attention', outcome: 'cycles_exhausted', score: 6 });
  const [card] = await inbox();
  assert.equal(card.severity, 'warning');
  assert.equal(card.title, 'Epic PR #900 needs attention');
  assert.match(card.body, /cycles_exhausted/);
  assert.match(card.body, /last score 6\/10 \(goal 8\)/);
  assert.match(card.body, /Nothing was merged/);
});

test('a merge handed to auto-merge is journaled without a notification', async () => {
  await seedPlan('merge');
  await recordEpicPRFinalization({ repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'merged',
    outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 1 }, { database });
  const [event] = await finalizedEvents();
  assert.equal(JSON.parse(event.payload).result, 'merged');
  assert.deepEqual(await inbox(), []);
});

test('a repository that opted out of notifications still gets the event; every outcome has words', async () => {
  await seedPlan('review');
  repositories = [{ name: 'acme/repo', notificationsEnabled: false }];
  await recordEpicPRFinalization({ repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'needs_attention',
    outcome: 'failed', score: null, goal: 8, workEpoch: 1 }, { database });
  assert.equal((await finalizedEvents()).length, 1);
  assert.deepEqual(await inbox(), []);

  const resolved = await plan();
  for (const outcome of ULTRAFIX_OUTCOMES.filter(outcome => outcome !== 'goal_reached')) {
    const content = epicFinalizationNotification({ repository: 'acme/repo', prNumber: 900, plan: resolved, result: 'needs_attention',
      outcome, score: null, goal: null, workEpoch: 1 });
    assert.ok(content?.body.includes(outcome), outcome);
    assert.match(content.body, /no score was recorded/);
  }
});

/** An in-memory stand-in for the pending store; `eval` runs its delete-if-unchanged script. */
function fakeRedis() {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => { values.set(key, value); return 'OK'; },
    eval: async (_script: string, _keys: number, key: string, expected: string) => {
      if (values.get(key) !== expected) return 0;
      values.delete(key);
      return 1;
    },
  };
}

test('a merge handed to auto-merge records merged only once GitHub reports the merge', async () => {
  await seedPlan('merge');
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 5 }, { redis });
  assert.deepEqual(await finalizedEvents(), [], 'nothing is recorded while the merge is pending');

  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: true }, { redis, database }), { result: 'merged', recorded: true });
  const [event] = await finalizedEvents();
  assert.deepEqual(JSON.parse(event.payload), { prNumber: 900, result: 'merged', outcome: 'goal_reached', score: 9 });
  assert.deepEqual(await inbox(), []);
  assert.equal(redis.values.has(epicMergeHandoffKey('acme/repo', 900)), false, 'the hold is released');
  assert.equal(await settleEpicMergeHandoff(target, { merged: true }, { redis, database }), null, 'a redelivered merge settles nothing');
  assert.equal((await finalizedEvents()).length, 1);
});

test('a pending handoff closed without merging, or refused, records needs attention', async () => {
  await seedPlan('merge');
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 6 }, { redis });
  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'The epic pull request was closed without merging.' },
    { redis, database }), { result: 'needs_attention', recorded: true });
  const [event] = await finalizedEvents();
  assert.equal(JSON.parse(event.payload).result, 'needs_attention');
  const [card] = await inbox();
  assert.equal(card.title, 'Epic PR #900 needs attention');
  assert.match(card.body, /closed without merging/);
  assert.equal(await settleEpicMergeHandoff(target, { merged: false, detail: 'x' }, { redis, database }), null, 'no handoff, nothing settled');
});

/** Makes every insert into `table` fail, as a transient storage failure would, until the returned undo runs. */
async function failInserts(table: string): Promise<() => Promise<void>> {
  const trigger = `fail_${table}_insert`;
  await database.raw(`CREATE TRIGGER ${trigger} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`);
  return async () => { await database.raw(`DROP TRIGGER ${trigger}`); };
}

test('the recorder reports a journal failure the journal returns instead of throwing', async () => {
  await seedPlan('review');
  const input = { repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'ready_to_merge' as const,
    outcome: 'goal_reached' as const, score: 9, goal: 8, workEpoch: 11 };
  const restore = await failInserts('repository_events');
  try {
    assert.deepEqual(await recordEpicPRFinalization(input, { database }), { journal: 'failed', notification: 'recorded', complete: false });
  } finally { await restore(); }
  assert.deepEqual(await recordEpicPRFinalization(input, { database }), { journal: 'recorded', notification: 'recorded', complete: true },
    'a retry records the missing event; the existing notification counts as recorded');
  assert.equal((await finalizedEvents()).length, 1);
  assert.equal((await inbox()).length, 1);

  await seedPlan('review', { queue: false });
  repositories = [{ name: 'acme/repo', notificationsEnabled: false }];
  assert.deepEqual(await recordEpicPRFinalization({ ...input, plan: await plan() }, { database }),
    { journal: 'skipped', notification: 'skipped', complete: true }, 'intentionally skipped writes settle');
});

test('a pending handoff whose journal event could not be stored is kept and settled by the redelivery', async () => {
  await seedPlan('merge');
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  const key = epicMergeHandoffKey('acme/repo', 900);
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 12 }, { redis });
  const restore = await failInserts('repository_events');
  try {
    assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'The epic pull request was closed without merging.' },
      { redis, database }), { result: 'needs_attention', recorded: false });
  } finally { await restore(); }
  assert.equal(redis.values.has(key), true, 'the handoff is kept');
  assert.deepEqual(await finalizedEvents(), []);

  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'The epic pull request was closed without merging.' },
    { redis, database }), { result: 'needs_attention', recorded: true });
  assert.equal(redis.values.has(key), false, 'released once recorded');
  assert.equal((await finalizedEvents()).length, 1);
  assert.equal((await inbox()).length, 1, 'the notification is not duplicated by the retry');
});

test('a pending handoff whose needs-attention notification could not be stored is kept and retried', async () => {
  await seedPlan('merge');
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  const key = epicMergeHandoffKey('acme/repo', 900);
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 13 }, { redis });
  const restore = await failInserts('notification_events');
  try {
    assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'refused' }, { redis, database }),
      { result: 'needs_attention', recorded: false });
  } finally { await restore(); }
  assert.equal(redis.values.has(key), true, 'the handoff is kept');
  assert.deepEqual(await inbox(), []);

  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'refused' }, { redis, database }),
    { result: 'needs_attention', recorded: true });
  assert.equal(redis.values.has(key), false);
  assert.equal((await finalizedEvents()).length, 1, 'the event is not duplicated by the retry');
  assert.equal((await inbox()).length, 1);
});

test('a pending handoff settles when its notification is intentionally disabled', async () => {
  await seedPlan('merge');
  repositories = [{ name: 'acme/repo', notificationsEnabled: false }];
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 14 }, { redis });
  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'refused' }, { redis, database }),
    { result: 'needs_attention', recorded: true });
  assert.equal(redis.values.has(epicMergeHandoffKey('acme/repo', 900)), false);
});
