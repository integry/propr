import { strict as assert } from 'node:assert';
import { beforeEach, mock, test } from 'node:test';

// Exercise the real monitoring cycle, not a hand-built list of candidates.
let comments = true, cooling = false, blocked = false, monitored = true;
let label = 'auto-merge';
const repo = { id: 12, html_url: 'https://github.com/acme/app' };
const origin = () => 'unknown';
const logger = { info() {}, debug() {}, error() {}, warn() {}, withCorrelation: () => logger };
const pr = (number: number, labels = [label]) => ({ number, labels: labels.map(name => ({ name })), title: 'work', head: { ref: 'branch', sha: 'listed' }, base: { repo } });
const paginate = mock.fn(async (route: string, opts: Record<string, unknown>) => {
    assert.equal(opts.owner, 'acme'); assert.equal(opts.repo, 'app');
    if (route.endsWith('/pulls')) return [pr(3), pr(3), pr(4, []), { ...pr(5), draft: true }, { ...pr(6), auto_merge: {} }, pr(7, ['auto-merge', 'ultrafix']), pr(8)];
    if (route.endsWith('/issues')) {
        assert.equal(opts.labels, 'auto-merge'); assert.equal(opts.state, 'open');
        return [{ number: 2 }, { number: 3, pull_request: {} }, { number: 3, pull_request: {} }, { number: 8, pull_request: {} }];
    }
    return [];
});
const evaluate = mock.fn(async (_owner: string, _repo: string, _id: number, _opts: unknown) => 'inconclusive');
const origins = mock.fn(async () => origin);
await mock.module('@propr/core', { namedExports: {
    logger, handleError: (e: unknown) => { throw e; }, generateCorrelationId: () => 'poll', getAuthenticatedOctokit: async () => ({ paginate }),
    getRepos: () => ['acme/app'], isMonitoredRepository: () => monitored, getGitHubPollingRetryAt: () => cooling ? Infinity : 0, readAgentIntakeBlocker: async () => blocked ? 'paused' : null,
    agentIntakeSkipBlocker: (b: unknown) => b, withRetry: (fn: () => unknown) => fn(), retryConfigs: { githubApi: {} },
    readPrOriginRegistry: origins, reevaluatePRAutoMerge: evaluate, detectVerifiedBotUsername: async () => 'bot',
    getFollowupKeywords: () => [], getBotUsername: () => 'bot', getPrimaryProcessingLabels: () => [], getUserWhitelist: () => [],
    COMMENT_BATCH_DELAY_MS: 0, extractLlmFromLabels: () => null, getCheckRunsStatusForRepo: () => null, getCurrentPRHead: () => null,
    getIssueQueue: () => null, hasValidTriggerLabel: () => false, loadFollowupIgnoreKeywords: () => [], parentScopeFromCommentJob: () => null,
    parentScopeFromIssueBody: () => null, resolveModelAlias: () => null, pollPublishedIssueUpdates: () => null, triggerUltrafixCheckRunHook: () => null, wasRefused: () => false,
} });
await mock.module('../src/daemon/skippedIssueRecovery.js', { namedExports: { readSkippedIssuesByRepository: async () => undefined, scanIssueRepository: async () => [] } });
await mock.module('../src/daemon/taskIntentReconciliation.js', { namedExports: { reconcileTaskIntentsSafely: async () => {} } });
await mock.module('../src/jobs/ultrafixResumeClaim.js', { namedExports: { hasUltrafixResumeCandidate: async () => false } });
await mock.module('../src/polling/prCommandPolling.js', { namedExports: { pollingCommandsSince: async () => 0, hasReceipt: () => false, interceptPolledCommand: () => false } });
await mock.module('../src/polling/prCommentGate.js', { namedExports: { createPollingGate() {}, createPollingCiFilter() {}, polledProseIsTriggered() {}, createProsePauseCheck() {}, recordPausedIntake() {} } });
const { runGitHubPollingCycle } = await import('../src/daemon/githubPollingCycle.js');
const poll = () => runGitHubPollingCycle({ redisClient: {} as never, enablePullRequestComments: comments, modelLabelPattern: '' });
const candidates = () => evaluate.mock.calls.map(c => c.arguments[2]);
beforeEach(() => { comments = monitored = true; cooling = blocked = false; label = 'auto-merge'; for (const fn of [evaluate, paginate, origins]) fn.mock.resetCalls(); });

test('every poll reconsiders ordinary labelled PRs even without any comment changes, using the existing open PR list once', async () => {
    await poll(); await poll();
    assert.deepEqual(candidates(), [3, 8, 3, 8]);
    assert.equal(paginate.mock.calls.filter(c => c.arguments[0].endsWith('/pulls')).length, 2);
    assert.equal(origins.mock.callCount(), 2);
    const [owner, repoName, number, options] = evaluate.mock.calls[0].arguments;
    assert.deepEqual([owner, repoName, number], ['acme', 'app', 3]);
    const pollOptions = options as { correlationId: string; polledLabel: { origin: typeof origin; mayProceed: () => boolean } };
    assert.equal(pollOptions.correlationId, 'poll'); assert.equal(pollOptions.polledLabel.origin, origin);
    assert.equal(pollOptions.polledLabel.mayProceed(), true);
});
test('with comments disabled, requests only open labelled issues, excludes ordinary issues and deduplicates PRs', async () => {
    comments = false; await poll();
    assert.deepEqual(candidates(), [3, 8]);
    assert.deepEqual(paginate.mock.calls.map(c => c.arguments[0]), ['GET /repos/{owner}/{repo}/issues']);
});
test('one temporary failure does not consume subsequent candidates; cooldown stops further reads', async () => {
    evaluate.mock.mockImplementationOnce(async () => { throw Error('temporary'); });
    await poll(); assert.deepEqual(candidates(), [3, 8]);
    evaluate.mock.mockImplementationOnce(async () => { cooling = true; return 'inconclusive'; });
    await poll(); assert.deepEqual(candidates(), [3, 8, 3]);
});
test('paused or cooling polling never evaluates, and no label needs no registry read', async () => {
    comments = false; blocked = true; await poll(); assert.equal(paginate.mock.callCount(), 0);
    blocked = false; cooling = true; await poll(); assert.equal(paginate.mock.callCount(), 0);
    cooling = false; comments = true; label = 'documentation'; await poll();
    assert.equal(evaluate.mock.callCount(), 0); assert.equal(origins.mock.callCount(), 0);
});

test('removing a monitored repository during polling stops later evaluations', async () => {
    evaluate.mock.mockImplementationOnce(async () => { monitored = false; return 'inconclusive'; });
    await poll(); assert.deepEqual(candidates(), [3]);
    comments = false; await poll(); assert.deepEqual(candidates(), [3]);
});
