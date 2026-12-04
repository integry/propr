import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

/**
 * Auto-merge eligibility of epic pull requests (issue #4003): an epic PR whose
 * plan still has issues neither merged nor skipped is ineligible with
 * `epic_incomplete`, even with the auto-merge label; a complete epic, an epic
 * whose plan cannot be resolved and non-epic pull requests are unchanged.
 */
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/db/connection.js', { namedExports: { db: {}, closeConnection: async () => {} } });
const { evaluateAutoMergeEligibilityWithReason } = await import('../src/webhook/autoMergeEvaluation.js');

const EPIC = '100-epic-review-plan-abc';
const prInfo = (overrides: Record<string, unknown> = {}) => ({
  hasLabel: true, isDraft: false, baseBranch: 'main', headBranch: EPIC, mergeable: true, mergeableState: 'clean', ...overrides,
});
const evaluate = (info: ReturnType<typeof prInfo>, complete: boolean | null) => {
  const calls: unknown[][] = [];
  return {
    calls,
    result: evaluateAutoMergeEligibilityWithReason({
      owner: 'acme', repoName: 'repo', prNumber: 900, prInfo: info as never, log: log as never,
      readLinkedIssueLabel: async () => false,
      readEpicComplete: async (...args) => { calls.push(args); return complete; },
    }),
  };
};

test('an incomplete epic PR is ineligible with epic_incomplete even with the auto-merge label', async () => {
  const { result, calls } = evaluate(prInfo(), false);
  assert.deepEqual(await result, { eligibility: 'ineligible', reason: 'epic_incomplete' });
  assert.deepEqual(calls, [['acme/repo', 900, EPIC]]);
  assert.deepEqual(await evaluate(prInfo({ hasLabel: false }), false).result, { eligibility: 'ineligible', reason: 'epic_incomplete' });
});

test('a complete epic PR, or one whose plan cannot be resolved, keeps the label rule', async () => {
  assert.deepEqual(await evaluate(prInfo(), true).result, { eligibility: 'eligible', reason: 'pr_label' });
  assert.deepEqual(await evaluate(prInfo({ hasLabel: false }), true).result, { eligibility: 'ineligible', reason: 'epic_without_label' });
  assert.deepEqual(await evaluate(prInfo(), null).result, { eligibility: 'eligible', reason: 'pr_label' });
});

test('a non-epic pull request never reads an epic plan', async () => {
  const labelled = evaluate(prInfo({ headBranch: '101-feature' }), false);
  assert.deepEqual(await labelled.result, { eligibility: 'eligible', reason: 'pr_label' });
  const unlabelled = evaluate(prInfo({ headBranch: '101-feature', hasLabel: false }), false);
  assert.deepEqual(await unlabelled.result, { eligibility: 'ineligible', reason: 'no_auto_merge_label' });
  assert.equal(labelled.calls.length + unlabelled.calls.length, 0);
});
