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
const { recordEpicPRFinalizationWithRecovery, sweepEpicFinalizationRetries, EPIC_FINALIZATION_RETRY_KEY, EPIC_FINALIZATION_RETRY_SCRIPTS } =
  await import('../src/services/taskPlanning/epicFinalizationRetry.js');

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

/**
 * An in-memory stand-in for the pending store and the retry obligations; `eval` runs the
 * delete-if-unchanged script of the pending store and the compare scripts of the obligations.
 */
function fakeRedis({ hashFails = false }: { hashFails?: boolean } = {}) {
  const values = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
  return {
    values,
    hashes,
    obligations: () => [...hash(EPIC_FINALIZATION_RETRY_KEY).values()].map(value => JSON.parse(value)),
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => { values.set(key, value); return 'OK'; },
    hget: async (key: string, field: string) => hash(key).get(field) ?? null,
    hset: async (key: string, field: string, value: string) => {
      if (hashFails) throw new Error('redis unavailable');
      hash(key).set(field, value);
      return 1;
    },
    hgetall: async (key: string) => Object.fromEntries(hash(key)),
    eval: async (script: string, _keys: number, key: string, ...args: string[]) => {
      if (script === EPIC_FINALIZATION_RETRY_SCRIPTS.compareAndDeleteField) {
        const [field, expected] = args;
        if (hash(key).get(field) !== expected) return 0;
        hash(key).delete(field);
        return 1;
      }
      if (script === EPIC_FINALIZATION_RETRY_SCRIPTS.compareAndSetField) {
        const [field, expected, next] = args;
        if (hash(key).get(field) !== expected) return 0;
        hash(key).set(field, next);
        return 1;
      }
      const [expected] = args;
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

  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: true }, { redis, database }), { result: 'merged', recorded: true, retryScheduled: false });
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
    { redis, database }), { result: 'needs_attention', recorded: true, retryScheduled: false });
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

test('a settlement whose journal event could not be stored is recorded by the retry sweep, not by a redelivery', async () => {
  await seedPlan('merge');
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  const key = epicMergeHandoffKey('acme/repo', 900);
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 12 }, { redis });
  const restore = await failInserts('repository_events');
  try {
    assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'The epic pull request was closed without merging.' },
      { redis, database }), { result: 'needs_attention', recorded: false, retryScheduled: true });
    assert.equal(redis.values.has(key), false, 'the handoff is released once its obligation is stored');
    const [obligation] = redis.obligations();
    assert.equal(obligation.input.result, 'needs_attention', 'the resolved settlement is persisted');
    assert.equal(obligation.input.detail, 'The epic pull request was closed without merging.');
    assert.deepEqual(await finalizedEvents(), []);

    // A sweep while storage is still failing keeps the obligation and backs off.
    assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => Number.MAX_SAFE_INTEGER / 2 }), 0);
    assert.equal(redis.obligations().length, 1);
    assert.equal(redis.obligations()[0].attempts, 2);
  } finally { await restore(); }

  // No webhook is redelivered: the sweep alone completes the finalization once storage recovers.
  assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => Number.MAX_SAFE_INTEGER / 2 }), 0, 'not due yet');
  assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => Number.MAX_SAFE_INTEGER }), 1);
  assert.deepEqual(redis.obligations(), [], 'released once every write is recorded');
  const events = await finalizedEvents();
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0].payload).result, 'needs_attention');
  assert.equal((await inbox()).length, 1, 'the notification recorded on the first attempt is not duplicated');
  assert.equal(await settleEpicMergeHandoff(target, { merged: false, detail: 'x' }, { redis, database }), null,
    'a later redelivery finds nothing left to settle');
});

test('a settlement whose needs-attention notification could not be stored is delivered by the retry sweep', async () => {
  await seedPlan('merge');
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 13 }, { redis });
  const restore = await failInserts('notification_events');
  try {
    assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'refused' }, { redis, database }),
      { result: 'needs_attention', recorded: false, retryScheduled: true });
  } finally { await restore(); }
  assert.deepEqual(await inbox(), []);

  assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => Number.MAX_SAFE_INTEGER }), 1);
  assert.deepEqual(redis.obligations(), []);
  assert.equal((await finalizedEvents()).length, 1, 'the event is not duplicated by the retry');
  const [card] = await inbox();
  assert.match(card.body, /refused/);
});

test('a settlement whose obligation cannot be stored either keeps the handoff for a later settlement', async () => {
  await seedPlan('merge');
  const redis = fakeRedis({ hashFails: true });
  const target = { repository: 'acme/repo', prNumber: 900 };
  const key = epicMergeHandoffKey('acme/repo', 900);
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 15 }, { redis });
  const restore = await failInserts('repository_events');
  try {
    assert.deepEqual(await settleEpicMergeHandoff(target, { merged: true }, { redis, database }),
      { result: 'merged', recorded: false, retryScheduled: false });
  } finally { await restore(); }
  assert.equal(redis.values.has(key), true, 'the handoff is kept');
  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: true }, { redis, database }),
    { result: 'merged', recorded: true, retryScheduled: false });
  assert.equal(redis.values.has(key), false);
  assert.equal((await finalizedEvents()).length, 1);
});

test('a direct review or needs-attention finalization whose writes failed is kept and recorded by the sweep', async () => {
  await seedPlan('review');
  const redis = fakeRedis();
  const ready = { repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'ready_to_merge' as const,
    outcome: 'goal_reached' as const, score: 9, goal: 8, workEpoch: 16 };
  const attention = { ...ready, result: 'needs_attention' as const, outcome: 'cycles_exhausted' as const, score: 6, workEpoch: 17 };
  const restoreEvents = await failInserts('repository_events');
  const restoreCards = await failInserts('notification_events');
  try {
    assert.deepEqual(await recordEpicPRFinalizationWithRecovery(ready, { redis, database, now: () => 1_000 }),
      { journal: 'failed', notification: 'failed', complete: false, retryScheduled: true });
    assert.deepEqual(await recordEpicPRFinalizationWithRecovery(attention, { redis, database, now: () => 1_000 }),
      { journal: 'failed', notification: 'failed', complete: false, retryScheduled: true });
  } finally {
    await restoreEvents();
    await restoreCards();
  }
  assert.equal(redis.obligations().length, 2);

  assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => 1_000 + 61_000 }), 2);
  assert.deepEqual(redis.obligations(), []);
  const events = await finalizedEvents();
  assert.deepEqual(events.map(event => JSON.parse(event.payload).result).sort(), ['needs_attention', 'ready_to_merge']);
  for (const event of events) {
    assert.equal(new Date(event.occurred_at).getTime(), 1_000, 'the journal keeps the time the finalization happened');
  }
  assert.deepEqual((await inbox()).map(card => card.title).sort(), ['Epic PR #900 is ready to merge', 'Epic PR #900 needs attention']);

  assert.deepEqual(await recordEpicPRFinalizationWithRecovery({ ...ready, workEpoch: 18 }, { redis, database }),
    { journal: 'recorded', notification: 'recorded', complete: true, retryScheduled: false }, 'a complete finalization keeps no obligation');
  assert.deepEqual(redis.obligations(), []);
});

test('the sweep keeps an obligation rewritten while it ran and drops one it cannot read', async () => {
  await seedPlan('review');
  const redis = fakeRedis();
  const input = { repository: 'acme/repo', prNumber: 900, plan: await plan(), result: 'ready_to_merge' as const,
    outcome: 'goal_reached' as const, score: 9, goal: 8, workEpoch: 19 };
  const restore = await failInserts('repository_events');
  try {
    await recordEpicPRFinalizationWithRecovery(input, { redis, database, now: () => 0 });
  } finally { await restore(); }
  const [field] = Object.keys(await redis.hgetall(EPIC_FINALIZATION_RETRY_KEY));
  redis.hgetall = (async (key: string) => {
    const snapshot = Object.fromEntries(redis.hashes.get(key)!);
    // A later failure of the same finalization rewrites the obligation after the sweep read it.
    redis.hashes.get(key)!.set(field, JSON.stringify({ ...JSON.parse(snapshot[field]), attempts: 5 }));
    return snapshot;
  }) as typeof redis.hgetall;
  assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => Number.MAX_SAFE_INTEGER }), 1);
  assert.equal(redis.obligations().length, 1, 'the rewritten obligation is kept for the next sweep');

  redis.hashes.get(EPIC_FINALIZATION_RETRY_KEY)!.set('garbage', 'not json');
  redis.hgetall = (async (key: string) => Object.fromEntries(redis.hashes.get(key)!)) as typeof redis.hgetall;
  assert.equal(await sweepEpicFinalizationRetries({ redis, database, now: () => Number.MAX_SAFE_INTEGER }), 1,
    'the kept obligation completes: its writes are already recorded and deduplicated');
  assert.deepEqual(redis.obligations(), []);
});

test('a pending handoff settles when its notification is intentionally disabled', async () => {
  await seedPlan('merge');
  repositories = [{ name: 'acme/repo', notificationsEnabled: false }];
  const redis = fakeRedis();
  const target = { repository: 'acme/repo', prNumber: 900 };
  await recordPendingEpicMergeHandoff({ ...target, plan: await plan(), outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 14 }, { redis });
  assert.deepEqual(await settleEpicMergeHandoff(target, { merged: false, detail: 'refused' }, { redis, database }),
    { result: 'needs_attention', recorded: true, retryScheduled: false });
  assert.equal(redis.values.has(epicMergeHandoffKey('acme/repo', 900)), false);
});
