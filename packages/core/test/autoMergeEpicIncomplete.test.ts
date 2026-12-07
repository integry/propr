import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

/**
 * Auto-merge eligibility of epic pull requests (issue #4003): an epic PR whose
 * plan still has issues neither merged nor skipped is ineligible with
 * `epic_incomplete`, even with the auto-merge label; an epic whose plan progress
 * cannot be read is transient (`epic_progress_unavailable`), never eligible; a
 * complete epic, an epic with no plan and non-epic pull requests are unchanged.
 * An epic PR without the label never reads its plan.
 */
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/db/connection.js', { namedExports: { db: {}, closeConnection: async () => {} } });
const { evaluateAutoMergeEligibilityWithReason } = await import('../src/webhook/autoMergeEvaluation.js');

const EPIC = '100-epic-review-plan-abc';
const prInfo = (overrides: Record<string, unknown> = {}) => ({
  hasLabel: true, isDraft: false, baseBranch: 'main', headBranch: EPIC, headSha: 'head900', mergeable: true, mergeableState: 'clean', ...overrides,
});
const evaluate = (info: ReturnType<typeof prInfo>, completion: 'complete' | 'incomplete' | 'no_plan' | 'unavailable') => {
  const calls: unknown[][] = [];
  return {
    calls,
    result: evaluateAutoMergeEligibilityWithReason({
      owner: 'acme', repoName: 'repo', prNumber: 900, prInfo: info as never, log: log as never,
      readLinkedIssueLabel: async () => false,
      readEpicCompletion: async (...args) => { calls.push(args); return completion; },
      // No ProPR review of the head: the review rule (issue #4105) leaves the label rule alone.
      readHeadReview: async () => null,
    }),
  };
};

test('an incomplete epic PR is ineligible with epic_incomplete even with the auto-merge label', async () => {
  const { result, calls } = evaluate(prInfo(), 'incomplete');
  assert.deepEqual(await result, { eligibility: 'ineligible', reason: 'epic_incomplete' });
  assert.deepEqual(calls, [['acme/repo', 900, EPIC]]);
});

test('an unlabelled epic PR is ineligible without reading its plan, whatever the plan state', async () => {
  for (const completion of ['incomplete', 'unavailable', 'complete', 'no_plan'] as const) {
    const { result, calls } = evaluate(prInfo({ hasLabel: false }), completion);
    assert.deepEqual(await result, { eligibility: 'ineligible', reason: 'epic_without_label' });
    assert.equal(calls.length, 0, `no plan read for a ${completion} plan`);
  }
});

test('a complete epic PR, or one with no plan, keeps the label rule', async () => {
  assert.deepEqual(await evaluate(prInfo(), 'complete').result, { eligibility: 'eligible', reason: 'pr_label' });
  assert.deepEqual(await evaluate(prInfo({ hasLabel: false }), 'complete').result, { eligibility: 'ineligible', reason: 'epic_without_label' });
  assert.deepEqual(await evaluate(prInfo(), 'no_plan').result, { eligibility: 'eligible', reason: 'pr_label' });
});

test('an epic PR whose plan progress cannot be read is transient, never eligible through its label', async () => {
  assert.deepEqual(await evaluate(prInfo(), 'unavailable').result, { eligibility: 'transient', reason: 'epic_progress_unavailable' });
});

test('a non-epic pull request never reads an epic plan', async () => {
  const labelled = evaluate(prInfo({ headBranch: '101-feature' }), 'incomplete');
  assert.deepEqual(await labelled.result, { eligibility: 'eligible', reason: 'pr_label' });
  const unlabelled = evaluate(prInfo({ headBranch: '101-feature', hasLabel: false }), 'incomplete');
  assert.deepEqual(await unlabelled.result, { eligibility: 'ineligible', reason: 'no_auto_merge_label' });
  assert.equal(labelled.calls.length + unlabelled.calls.length, 0);
});

test('the default plan reader reports a failed read as transient rather than falling back to the label rule', async () => {
  // The mocked database cannot be queried, so the plan read fails.
  const result = await evaluateAutoMergeEligibilityWithReason({
    owner: 'acme', repoName: 'repo', prNumber: 900, prInfo: prInfo() as never, log: log as never,
  });
  assert.deepEqual(result, { eligibility: 'transient', reason: 'epic_progress_unavailable' });
});
