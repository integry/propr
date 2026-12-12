import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';

/**
 * A plan's `epicOnComplete` policy: with `none` (or unset) finalization only labels the epic PR,
 * as before; with `review` or `merge` it also marks the draft epic PR ready for review, which is
 * safe to repeat. A failure to mark it ready is reported and never stops finalization.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
const requests: string[] = [];
const mutations: Array<Record<string, unknown> | undefined> = [];
let epicPR: { number: number; node_id: string; draft: boolean; labels: Array<{ name: string }> } | null;
let graphqlError: Error | null = null;
let onLabelRequest: (() => void) | null = null;
let onMarkReady: (() => Promise<void>) | null = null;

// These suites cover legacy finalization and labeling, not durable intake.
await mock.module('../src/services/taskPlanning/durableEpicIssueStart.js', {
  namedExports: { tryReserveDurableEpicIssue: async () => false },
});
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/config/planIssueManager.js', { namedExports: {
  PlanIssueStatus: { PENDING: 'pending', PROCESSING: 'processing', UNDER_REVIEW: 'under_review',
    IN_REFINEMENT: 'in_refinement', REFINEMENT_PROCESSING: 'refinement_processing', MERGED: 'merged', CLOSED: 'closed' },
  getPlanIssuesByDraft: async () => [{ issue_number: 10, status: 'merged' }],
  updatePlanIssueStatus: async () => {},
} });
await mock.module('../src/daemon/configLoader.js', { namedExports: { getPrimaryProcessingLabels: () => ['AI'] } });
await mock.module('../src/auth/githubAuth.js', { namedExports: {
  getAuthenticatedOctokit: async () => ({
    request: async (route: string) => {
      requests.push(route.split(' ')[0]);
      if (route.startsWith('GET')) return { data: epicPR ? [epicPR] : [] };
      onLabelRequest?.();
      if (epicPR) epicPR.labels.push({ name: 'AI' });
      return { data: {} };
    },
    graphql: async (_query: string, variables?: Record<string, unknown>) => {
      if (graphqlError) throw graphqlError;
      await onMarkReady?.();
      mutations.push(variables);
      if (epicPR) epicPR.draft = false;
      return {};
    },
  }),
} });

const { finalizeEpicPlanIfComplete } = await import('../src/webhook/planIssueTrigger.js');
const { setEpicPRUltrafixTrigger } = await import('../src/services/epicPRUltrafix.js');
type EpicPRUltrafixOutcome = import('../src/services/epicPRUltrafix.js').EpicPRUltrafixOutcome;

await database.schema.createTable('task_drafts', table => {
  table.string('draft_id').primary(); table.string('repository'); table.boolean('paused').defaultTo(false); table.text('context_config');
});
after(async () => database.destroy());

async function planWith(epicOnComplete?: string) {
  await database('task_drafts').delete();
  await database('task_drafts').insert({ draft_id: 'draft', repository: 'acme/repo',
    context_config: JSON.stringify({ useEpic: true, epicLabel: 'base-epic-branch', ...(epicOnComplete ? { epicOnComplete } : {}) }) });
}

beforeEach(() => {
  requests.length = 0; mutations.length = 0; graphqlError = null; onLabelRequest = null; onMarkReady = null;
  epicPR = { number: 7, node_id: 'PR_node7', draft: true, labels: [] };
});

for (const policy of [undefined, 'none']) {
  test(`epicOnComplete ${policy ?? 'unset'} labels the epic PR and leaves it a draft`, async () => {
    await planWith(policy);
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
    assert.deepEqual(requests, ['GET', 'POST']);
    assert.deepEqual(mutations, []);
    assert.equal(epicPR?.draft, true);
  });
}

for (const policy of ['review', 'merge']) {
  test(`epicOnComplete ${policy} marks the draft epic PR ready for review once`, async () => {
    await planWith(policy);
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
    assert.deepEqual(mutations, [{ pullRequestId: 'PR_node7' }]);
    assert.equal(epicPR?.draft, false);
    // A repeated finalization finds the PR labeled and no longer a draft: nothing more happens.
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
    assert.deepEqual(mutations, [{ pullRequestId: 'PR_node7' }]);
  });
}

test('an epic PR that is already not a draft is left alone', async () => {
  await planWith('review');
  epicPR = { number: 7, node_id: 'PR_node7', draft: false, labels: [] };
  assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
  assert.deepEqual(mutations, []);
});

test('a failure to mark the epic PR ready is reported and finalization still completes', async () => {
  await planWith('review');
  graphqlError = new Error('Resource not accessible by integration');
  const failures: unknown[] = [];
  assert.equal(await finalizeEpicPlanIfComplete('draft', async () => true, undefined,
    async failure => { failures.push(failure); }), true);
  assert.deepEqual(requests, ['GET', 'POST']);
  assert.deepEqual(failures, [{ step: 'mark_ready', prNumber: 7, error: 'Resource not accessible by integration' }]);
});

test('a failing failure recorder does not fail finalization', async () => {
  await planWith('merge');
  graphqlError = new Error('boom');
  assert.equal(await finalizeEpicPlanIfComplete('draft', async () => true, undefined,
    async () => { throw new Error('journal down'); }), true);
});

test('no open epic PR leaves nothing to mark ready', async () => {
  await planWith('review');
  epicPR = null;
  assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
  assert.deepEqual(mutations, []);
});

test('a finalizer that loses authority while labeling does not mark the epic PR ready', async () => {
  await planWith('review');
  let owner = true;
  // A replacement execution takes over while the label request is pending.
  onLabelRequest = () => { owner = false; };
  assert.equal(await finalizeEpicPlanIfComplete('draft', async () => owner), false);
  assert.deepEqual(requests, ['GET', 'POST']);
  assert.deepEqual(mutations, []);
  assert.equal(epicPR?.draft, true);
});

// --- Ultrafix on the epic PR (issue #4045) ---

type UltrafixRequest = Parameters<Parameters<typeof setEpicPRUltrafixTrigger>[0] & object>[0];

async function withUltrafixTrigger(run: (calls: UltrafixRequest[]) => Promise<void>,
  trigger?: (request: UltrafixRequest) => Promise<EpicPRUltrafixOutcome>) {
  const calls: UltrafixRequest[] = [];
  // Mirrors the application trigger: one start per plan and epic PR.
  const started = new Set<string>();
  setEpicPRUltrafixTrigger(trigger ?? (async ({ canStart, ...request }) => {
    assert.equal(typeof canStart, 'function');
    calls.push(request);
    const key = `${request.draftId}:${request.prNumber}`;
    if (started.has(key)) return 'already_requested';
    started.add(key);
    return 'started';
  }));
  try { await run(calls); } finally { setEpicPRUltrafixTrigger(null); }
}

for (const policy of ['review', 'merge']) {
  test(`epicOnComplete ${policy} starts Ultrafix on the epic PR with the instance defaults`, async () => {
    await planWith(policy);
    await withUltrafixTrigger(async calls => {
      assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
      assert.deepEqual(calls, [{ owner: 'acme', repo: 'repo', prNumber: 7, draftId: 'draft', goal: null, maxCycles: null }]);
    });
  });
}

for (const policy of [undefined, 'none']) {
  test(`epicOnComplete ${policy ?? 'unset'} does not start Ultrafix`, async () => {
    await planWith(policy);
    await withUltrafixTrigger(async calls => {
      assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
      assert.deepEqual(calls, []);
    });
  });
}

test('the epic PR Ultrafix carries the plan goal and cycle limit, even without Ultrafix on its issue PRs', async () => {
  await database('task_drafts').delete();
  await database('task_drafts').insert({ draft_id: 'draft', repository: 'acme/repo', context_config: JSON.stringify({
    useEpic: true, epicLabel: 'base-epic-branch', epicOnComplete: 'review', runUltrafix: false, ultrafixGoal: 9, ultrafixMaxCycles: 4 }) });
  await withUltrafixTrigger(async calls => {
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
    assert.deepEqual(calls.map(({ goal, maxCycles }) => ({ goal, maxCycles })), [{ goal: 9, maxCycles: 4 }]);
  });
});

test('a paused plan does not start Ultrafix on the epic PR', async () => {
  await planWith('review');
  await database('task_drafts').update({ paused: true });
  await withUltrafixTrigger(async calls => {
    assert.equal(await finalizeEpicPlanIfComplete('draft'), false);
    assert.deepEqual(calls, []);
  });
});

test('a finalizer that loses authority after marking the epic PR ready does not start Ultrafix', async () => {
  await planWith('review');
  let checks = 0;
  await withUltrafixTrigger(async calls => {
    // Authority holds through labeling and mark-ready, and is gone at the Ultrafix recheck.
    // The skipped start keeps finalization owed.
    assert.equal(await finalizeEpicPlanIfComplete('draft', async () => ++checks <= 3), false);
    assert.deepEqual(calls, []);
    assert.deepEqual(mutations, [{ pullRequestId: 'PR_node7' }]);
  });
});

test('a failure to mark the epic PR ready does not start Ultrafix', async () => {
  await planWith('review');
  graphqlError = new Error('boom');
  await withUltrafixTrigger(async calls => {
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
    assert.deepEqual(calls, []);
  });
});

test('a failure to start Ultrafix is reported and finalization still completes', async () => {
  await planWith('merge');
  const failures: unknown[] = [];
  await withUltrafixTrigger(async () => {
    assert.equal(await finalizeEpicPlanIfComplete('draft', async () => true, undefined,
      async failure => { failures.push(failure); }), true);
  }, async () => { throw new Error('comments unavailable'); });
  assert.deepEqual(failures, [{ step: 'start_ultrafix', prNumber: 7, error: 'comments unavailable' }]);
});

test('a plan paused while the epic PR is marked ready keeps the Ultrafix start owed until resumed', async () => {
  await planWith('review');
  // The user pauses the plan while the mark-ready request is pending.
  onMarkReady = async () => { await database('task_drafts').update({ paused: true }); };
  await withUltrafixTrigger(async calls => {
    assert.equal(await finalizeEpicPlanIfComplete('draft'), false);
    assert.deepEqual(mutations, [{ pullRequestId: 'PR_node7' }]);
    assert.deepEqual(calls, []);
    // Paused: finalization stays owed and starts nothing.
    onMarkReady = null;
    assert.equal(await finalizeEpicPlanIfComplete('draft'), false);
    assert.deepEqual(calls, []);
    // Resumed: the owed finalization finds the PR labeled and ready, and starts Ultrafix.
    await database('task_drafts').update({ paused: false });
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
    assert.deepEqual(mutations, [{ pullRequestId: 'PR_node7' }]);
    assert.deepEqual(calls, [{ owner: 'acme', repo: 'repo', prNumber: 7, draftId: 'draft', goal: null, maxCycles: null }]);
  });
});

test('a start claimed by another attempt keeps finalization owed until a start is confirmed', async () => {
  await planWith('review');
  const outcomes: EpicPRUltrafixOutcome[] = ['pending', 'started'];
  const seen: EpicPRUltrafixOutcome[] = [];
  await withUltrafixTrigger(async () => {
    // Another attempt holds the claim without having dispatched: nothing is started yet.
    assert.equal(await finalizeEpicPlanIfComplete('draft'), false);
    // A later finalization (the claim was released or expired) starts it.
    assert.equal(await finalizeEpicPlanIfComplete('draft'), true);
  }, async () => { const outcome = outcomes.shift()!; seen.push(outcome); return outcome; });
  assert.deepEqual(seen, ['pending', 'started']);
});

test('a plan paused during the trigger comment lookup keeps the Ultrafix start owed', async () => {
  await planWith('review');
  await withUltrafixTrigger(async () => {
    assert.equal(await finalizeEpicPlanIfComplete('draft'), false);
  }, async ({ canStart }) => {
    // The trigger holds its claim and awaits the comment lookup; the user pauses the plan meanwhile.
    await database('task_drafts').update({ paused: true });
    assert.equal(await canStart?.(), false);
    return 'deferred';
  });
});
