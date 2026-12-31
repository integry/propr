import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

/**
 * Issue #4105 (AC8): every refusal of ProPR's direct merge of a PR that requests
 * auto-merge writes an `auto_merge_decision` event with its reason, transient
 * refusals included: an active Ultrafix loop, a review of the head that cannot
 * be read, a linked issue whose labels cannot be read, a draft PR and active
 * or queued ProPR work. A refusal whose request status is unknown (an unreadable
 * linked issue) is journaled too. A PR that never requested auto-merge records nothing.
 * Runs the real handler and eligibility evaluation with the PR, CI and queue
 * facts stubbed.
 */
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../packages/core/src/utils/logger.js', { defaultExport: log });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: {}, closeConnection: async () => {} } });

const HEAD = 'head-sha';
type PRInfo = Record<string, unknown>;
const pr = {
    info: {} as PRInfo,
    issueLabel: true as boolean | null,
    activeWork: false,
    scores: (async () => []) as () => Promise<unknown[]>,
};
const mergePR = mock.fn(async () => ({ success: true, merged: true, sha: 'merge-sha' }));

const realHelpers = await import('../packages/core/src/webhook/checkRunHelpers.js');
await mock.module('../packages/core/src/webhook/checkRunHelpers.js', {
    namedExports: {
        ...realHelpers,
        mergePR,
        deleteBranch: async () => {},
        getPRAutoMergeInfo: async () => pr.info,
        getCurrentPRHead: async () => HEAD,
        getCiMergeReadiness: async () => ({ ready: true, reason: 'passing' }),
        readLinkedIssueAutoMergeLabel: async () => pr.issueLabel,
        hasActiveTasksForPR: async () => pr.activeWork
            ? { hasActive: true, activeTasks: [{ taskId: 'followup-1', state: 'processing' }], queuedJobs: [] }
            : { hasActive: false, activeTasks: [], queuedJobs: [] },
    },
});
const realPlanIssues = await import('../packages/core/src/config/planIssueManager.js');
await mock.module('../packages/core/src/config/planIssueManager.js', {
    namedExports: { ...realPlanIssues, findPlanIssueByRepoAndPR: async () => null },
});
const realScoreStore = await import('../packages/core/src/services/reviewScoreStore.js');
await mock.module('../packages/core/src/services/reviewScoreStore.js', {
    namedExports: { ...realScoreStore, loadPullRequestScoreHistory: async () => pr.scores() },
});
const recordAutoMergeDecisionEvent = mock.fn(async (_input: { action?: string; decision: { reason: string; arm: boolean }; headSha?: string }) => true);
await mock.module('../packages/core/src/services/autoMergeGate.js', {
    namedExports: {
        recordAutoMergeDecisionEvent,
        evaluatePullRequestAutoMerge: async () => ({ decision: { arm: true, reason: 'armed' }, pullRequest: { headSha: HEAD, baseRef: 'main' } }),
        evaluatePullRequestEarlyBranchUpdate: async () => null,
        resolveDirectMergeMethod: async () => 'squash',
        withdrawNativeAutoMergeForUpToDate: async () => false,
        withdrawNativeAutoMergeIfUpToDateRequired: async () => false,
    },
});

const { reevaluatePRAutoMerge } = await import('../packages/core/src/webhook/checkRunHandler.js');

beforeEach(() => {
    pr.info = {
        state: 'open', hasLabel: false, isDraft: false, baseBranch: 'main', headBranch: '4071-feature', headSha: HEAD,
        mergeable: true, mergeableState: 'clean', hasUltrafixLabel: false, hasActiveUltrafixLoop: false, ultrafixCompletionStatus: null,
    };
    pr.issueLabel = true;
    pr.activeWork = false;
    pr.scores = async () => [];
    mergePR.mock.resetCalls();
    recordAutoMergeDecisionEvent.mock.resetCalls();
});

const evaluate = () => reevaluatePRAutoMerge('integry', 'propr', 4103, { correlationId: 'test' });
const recorded = () => recordAutoMergeDecisionEvent.mock.calls.map(({ arguments: [input] }) => ({
    action: input.action, reason: input.decision.reason, arm: input.decision.arm, headSha: input.headSha,
}));
const refused = (reason: string) => [{ action: 'refused', reason, arm: false, headSha: HEAD }];

test('a review of the head that cannot be read never reaches the merge, and the refusal is journaled', async () => {
    pr.scores = async () => { throw new Error('SQLITE_BUSY: database is locked'); };
    assert.equal(await evaluate(), 'inconclusive');
    assert.equal(mergePR.mock.callCount(), 0);
    assert.deepEqual(recorded(), refused('review_unavailable'));
});

test('an active Ultrafix loop on a PR that requests auto-merge is a journaled transient refusal', async () => {
    pr.info.hasActiveUltrafixLoop = true;
    assert.equal(await evaluate(), 'inconclusive');
    assert.equal(mergePR.mock.callCount(), 0);
    assert.deepEqual(recorded(), refused('ultrafix_active'));

    // The PR's own label requests it just as well.
    recordAutoMergeDecisionEvent.mock.resetCalls();
    pr.issueLabel = false;
    pr.info.hasLabel = true;
    await evaluate();
    assert.deepEqual(recorded(), refused('ultrafix_active'));
});

test('a draft PR that requests auto-merge is a journaled refusal', async () => {
    pr.info.isDraft = true;
    assert.equal(await evaluate(), 'resolved');
    assert.equal(mergePR.mock.callCount(), 0);
    assert.deepEqual(recorded(), refused('draft'));
});

test('active or queued ProPR work on an eligible PR is a journaled refusal', async () => {
    pr.activeWork = true;
    assert.equal(await evaluate(), 'inconclusive');
    assert.equal(mergePR.mock.callCount(), 0);
    assert.deepEqual(recorded(), refused('propr_work_active'));
});

test('a PR that never requested auto-merge records no decision on these paths', async () => {
    const open = { ...pr.info };
    for (const refusal of [
        { hasActiveUltrafixLoop: true },
        { isDraft: true },
        { ultrafixCompletionStatus: 'failed', ultrafixCompletedAt: '2026-12-07T06:46:59.000Z' },
        {},
    ]) {
        pr.info = { ...open, ...refusal };
        pr.issueLabel = false;
        await evaluate();
        assert.equal(mergePR.mock.callCount(), 0);
    }
    assert.equal(recordAutoMergeDecisionEvent.mock.callCount(), 0);
});

test('a linked issue whose labels cannot be read is a journaled refusal with linked_issue_unavailable', async () => {
    pr.issueLabel = null;
    assert.equal(await evaluate(), 'inconclusive');
    assert.equal(mergePR.mock.callCount(), 0);
    assert.deepEqual(recorded(), refused('linked_issue_unavailable'));
});

test('a refusal decided before the labels, whose linked issue cannot be read, is journaled with its reason', async () => {
    // Whether the PR requests auto-merge is unknown, not absent: the refusal (an Ultrafix
    // loop or a draft) is journaled with its own reason and a detail naming the unreadable lookup.
    const open = { ...pr.info };
    for (const [refusal, reason] of [
        [{ hasActiveUltrafixLoop: true }, 'ultrafix_active'],
        [{ isDraft: true }, 'draft'],
        [{ ultrafixCompletionStatus: 'failed', ultrafixCompletedAt: '2026-12-07T06:46:59.000Z' }, 'ultrafix_failed'],
    ] as const) {
        pr.info = { ...open, ...refusal };
        pr.issueLabel = null;
        recordAutoMergeDecisionEvent.mock.resetCalls();
        await evaluate();
        assert.equal(mergePR.mock.callCount(), 0);
        assert.deepEqual(recorded(), refused(reason), reason);
        const [{ arguments: [input] }] = recordAutoMergeDecisionEvent.mock.calls;
        assert.match((input.decision as { detail?: string }).detail ?? '', /linked issue labels could not be read/);
    }
});

test('a refusal decided before the labels on a PR that requests auto-merge carries no unknown-request detail', async () => {
    pr.info.ultrafixCompletionStatus = 'failed';
    pr.info.ultrafixCompletedAt = '2026-12-07T06:46:59.000Z';
    await evaluate();
    assert.deepEqual(recorded(), refused('ultrafix_failed'));
    const [{ arguments: [input] }] = recordAutoMergeDecisionEvent.mock.calls;
    assert.equal((input.decision as { detail?: string }).detail, undefined);
});

test('a merge still records one merged decision', async () => {
    assert.equal(await evaluate(), 'resolved');
    assert.equal(mergePR.mock.callCount(), 1);
    assert.deepEqual(recorded(), [{ action: 'merged', reason: 'armed', arm: true, headSha: HEAD }]);
});
