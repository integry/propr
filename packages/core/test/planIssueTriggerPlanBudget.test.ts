import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

/**
 * The epic queue's start (`labelPlanIssueForProcessing`) stores the plan budget the spend
 * ceiling guard passes it before labelling the issue, and clears a stale one when the guard
 * passes null (the ceiling was cleared), so a restarted issue is not capped by an old budget.
 */
const calls: string[] = [];
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/utils/logger.js', { defaultExport: log });
// These suites cover legacy finalization and labeling, not durable intake.
await mock.module('../src/services/taskPlanning/durableEpicIssueStart.js', {
  namedExports: { tryReserveDurableEpicIssue: async () => false },
});
await mock.module('../src/db/connection.js', { namedExports: { db: () => { throw new Error('Unexpected database call'); } } });
await mock.module('../src/config/planIssueManager.js', { namedExports: {
  PlanIssueStatus: { PENDING: 'pending', PROCESSING: 'processing', UNDER_REVIEW: 'under_review',
    IN_REFINEMENT: 'in_refinement', REFINEMENT_PROCESSING: 'refinement_processing', MERGED: 'merged', CLOSED: 'closed' },
  getPlanIssuesByDraft: async () => [], updatePlanIssueStatus: async () => {},
} });
await mock.module('../src/daemon/configLoader.js', { namedExports: { getPrimaryProcessingLabels: () => ['AI'] } });
await mock.module('../src/auth/githubAuth.js', { namedExports: {
  getAuthenticatedOctokit: async () => ({ request: async (route: string, input: { issue_number: number }) => {
    calls.push(`${route.split(' ')[0]} #${input.issue_number}`);
    return { data: {} };
  } }),
} });
await mock.module('../src/budget/runCostCapStore.js', { namedExports: {
  storeIssuePlanBudget: async (repository: string, issueNumber: number, remainingUsd: number | null) => {
    calls.push(`budget ${repository}#${issueNumber}=${remainingUsd}`);
  },
} });

const { labelPlanIssueForProcessing } = await import('../src/webhook/planIssueTrigger.js');

beforeEach(() => { calls.length = 0; });

test('a dispatch under a ceiling stores the remaining plan budget before the label triggers the run', async () => {
  await labelPlanIssueForProcessing({ repository: 'acme/repo', issueNumber: 10, planBudgetUsd: 3 });
  assert.deepEqual(calls, ['budget acme/repo#10=3', 'POST #10']);
});

test('a dispatch without a ceiling clears a budget an earlier dispatch of the issue stored', async () => {
  await labelPlanIssueForProcessing({ repository: 'acme/repo', issueNumber: 10, planBudgetUsd: 3 });
  await labelPlanIssueForProcessing({ repository: 'acme/repo', issueNumber: 10, planBudgetUsd: null });
  assert.deepEqual(calls, ['budget acme/repo#10=3', 'POST #10', 'budget acme/repo#10=null', 'POST #10']);
});

test('a start the ceiling guard did not pass leaves the stored budget alone', async () => {
  await labelPlanIssueForProcessing({ repository: 'acme/repo', issueNumber: 10 });
  assert.deepEqual(calls, ['POST #10']);
});
