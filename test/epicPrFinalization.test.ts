import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

/**
 * Finalizing a completed epic when the Ultrafix loop on its epic PR ends. Policy `merge` with the
 * goal reached adds the `auto-merge` label to the epic PR and runs the usual auto-merge path (the
 * gate, GitHub's auto-merge where available, otherwise ProPR's direct merge); policy `review` and
 * every other loop end merge nothing and leave a notification. Each records one finalization.
 */
const requests: Array<{ route: string; params: Record<string, unknown> }> = [];
let headRef = '100-epic-checkout-abc';
let labelFails = false;
const octokit = {
    request: async (route: string, params: Record<string, unknown>) => {
        requests.push({ route, params });
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: { head: { ref: headRef } } };
        return { data: {} };
    },
};
let policy: string | undefined = 'merge';
const plan = () => ({ draftId: 'draft-1', name: 'Checkout epic', userId: 'owner', executionId: 'exec-1',
    contextConfig: policy ? { epicOnComplete: policy } : {} });
const recordEpicPRFinalization = mock.fn(async (..._args: unknown[]) => undefined);
const reevaluatePRAutoMerge = mock.fn(async (..._args: unknown[]) => 'resolved');
const gateAutoMergeArming = mock.fn(async (..._args: unknown[]) => ({ arm: true, mergeMethod: 'SQUASH', pullRequest: { headSha: 'head', baseRef: 'main' } }));
let armResult: Record<string, unknown> = { success: true, autoMergeEnabled: true };
const enableAutoMerge = mock.fn(async (..._args: unknown[]) => armResult);
const safeAddLabel = mock.fn(async (..._args: unknown[]) => !labelFails);

await mock.module('@propr/core', {
    namedExports: {
        epicFinalizationResult: (value: string, outcome: string) => value === 'none' ? null
            : outcome !== 'goal_reached' ? 'needs_attention' : value === 'merge' ? 'merged' : 'ready_to_merge',
        epicPlanOnComplete: (resolved: { contextConfig: { epicOnComplete?: string } }) => resolved.contextConfig.epicOnComplete ?? 'none',
        findPlanIssueByRepoAndPR: async () => null,
        gateAutoMergeArming,
        getAuthenticatedOctokit: async () => octokit,
        isEpicBranch: (branch: string) => /^\d+-epic-/.test(branch),
        recordEpicPRFinalization,
        reevaluatePRAutoMerge,
        resolveEpicPullRequestPlan: async () => plan(),
        retryConfigs: { githubApi: {} },
        safeAddLabel,
        safeRemoveLabel: async () => true,
        withRetry: async (fn: () => unknown) => fn(),
    },
});
await mock.module('../src/github/autoMergeOperations.js', { namedExports: { enableAutoMerge } });

const { finalizeEpicPullRequest } = await import('../src/jobs/epicPrFinalization.js');
const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
const loopEnd = (outcome: string, score: number | null = 9) => ({
    owner: 'acme', repo: 'shop', pullRequestNumber: 900, correlationId: 'corr', currentJobId: 'job-1',
    outcome: outcome as never, score, goal: 8, workEpoch: 2,
});
const recorded = () => recordEpicPRFinalization.mock.calls.map(call => call.arguments[0] as Record<string, unknown>);

beforeEach(() => {
    requests.length = 0;
    headRef = '100-epic-checkout-abc';
    labelFails = false;
    policy = 'merge';
    armResult = { success: true, autoMergeEnabled: true };
    for (const fn of [recordEpicPRFinalization, reevaluatePRAutoMerge, gateAutoMergeArming, enableAutoMerge, safeAddLabel]) fn.mock.resetCalls();
});

test('policy merge, goal reached: the epic PR gets the auto-merge label and goes through the auto-merge gate', async () => {
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), 'merged');

    assert.equal(safeAddLabel.mock.callCount(), 1);
    const [context, label] = safeAddLabel.mock.calls[0].arguments as [Record<string, unknown>, string];
    assert.equal(label, 'auto-merge');
    assert.equal(context.issueNumber, 900, 'the label goes on the epic PR itself');
    const gate = gateAutoMergeArming.mock.calls[0].arguments[0] as Record<string, unknown>;
    assert.equal(gate.prNumber, 900);
    assert.equal(gate.opportunity, 'ultrafix_goal');
    assert.equal(enableAutoMerge.mock.callCount(), 1, 'GitHub\'s auto-merge is used where the repository supports it');
    assert.equal(reevaluatePRAutoMerge.mock.callCount(), 0);
    assert.equal(recorded().length, 1);
    assert.deepEqual({ ...recorded()[0], plan: undefined }, {
        repository: 'acme/shop', prNumber: 900, plan: undefined, result: 'merged', outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 2,
    });
});

test('policy merge without native auto-merge or branch protection: ProPR merges directly through the same gates', async () => {
    armResult = { success: false, unavailable: true, error: 'Pull request is in clean status' };
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), 'merged');
    assert.deepEqual(reevaluatePRAutoMerge.mock.calls[0].arguments, ['acme', 'shop', 900, { correlationId: 'corr', ignoreWorkIds: ['job-1'] }]);

    reevaluatePRAutoMerge.mock.resetCalls();
    enableAutoMerge.mock.resetCalls();
    armResult = { success: false, unavailable: true, error: 'Auto merge is not allowed for this repository' };
    await finalizeEpicPullRequest(loopEnd('goal_reached'), log);
    assert.equal(reevaluatePRAutoMerge.mock.callCount(), 1, 'a repository with auto-merge disabled is still merged by ProPR');
});

test('a gate refusal (for example a repository policy) leaves the merge to the gate', async () => {
    gateAutoMergeArming.mock.mockImplementationOnce(async () => ({ arm: false }) as never);
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), 'merged');
    assert.equal(enableAutoMerge.mock.callCount(), 0);
    assert.equal(reevaluatePRAutoMerge.mock.callCount(), 0);
});

test('policy review, goal reached: nothing is merged and a ready-to-merge finalization is recorded', async () => {
    policy = 'review';
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), 'ready_to_merge');
    assert.equal(safeAddLabel.mock.callCount(), 0);
    assert.equal(gateAutoMergeArming.mock.callCount(), 0);
    assert.equal(reevaluatePRAutoMerge.mock.callCount(), 0);
    assert.equal(recorded()[0].result, 'ready_to_merge');
});

test('any other loop end: nothing is merged under either policy and the outcome and score are recorded', async () => {
    for (const value of ['merge', 'review']) {
        for (const outcome of ['cycles_exhausted', 'findings_disputed', 'style_findings_only', 'stopped', 'failed', 'epic_incomplete']) {
            policy = value;
            recordEpicPRFinalization.mock.resetCalls();
            assert.equal(await finalizeEpicPullRequest(loopEnd(outcome, 6), log), 'needs_attention', `${value}/${outcome}`);
            assert.equal(recorded()[0].outcome, outcome);
            assert.equal(recorded()[0].score, 6);
        }
    }
    assert.equal(safeAddLabel.mock.callCount(), 0);
    assert.equal(gateAutoMergeArming.mock.callCount(), 0);
    assert.equal(reevaluatePRAutoMerge.mock.callCount(), 0);
});

test('a label that cannot be added hands over with a needs-attention finalization', async () => {
    labelFails = true;
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), 'needs_attention');
    assert.equal(gateAutoMergeArming.mock.callCount(), 0);
    assert.match(String(recorded()[0].detail), /auto-merge/);
});

test('a PR that is not an epic PR, or a plan with policy none, is left alone', async () => {
    headRef = '101-feature-branch';
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), null);
    headRef = '100-epic-checkout-abc';
    policy = 'none';
    assert.equal(await finalizeEpicPullRequest(loopEnd('goal_reached'), log), null);
    policy = undefined;
    assert.equal(await finalizeEpicPullRequest(loopEnd('cycles_exhausted'), log), null);
    assert.equal(safeAddLabel.mock.callCount(), 0);
    assert.equal(recordEpicPRFinalization.mock.callCount(), 0);
});
