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
      mutations.push(variables);
      if (epicPR) epicPR.draft = false;
      return {};
    },
  }),
} });

const { finalizeEpicPlanIfComplete } = await import('../src/webhook/planIssueTrigger.js');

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
  requests.length = 0; mutations.length = 0; graphqlError = null; onLabelRequest = null;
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
