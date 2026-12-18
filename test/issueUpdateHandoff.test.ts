import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import RedisMock from 'ioredis-mock';

process.env.PROPR_DEMO_MODE = 'true';
const dir = await mkdtemp(join(tmpdir(), 'propr-issue-handoff-'));
process.env.DB_FILENAME = join(dir, 'propr.test.sqlite');
const redis = new RedisMock();
const core = await import('@propr/core');
const journal = await import('../packages/core/src/webhook/issueUpdates.js');
const { up } = await import('../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js');
await up(core.db);
after(async () => { await redis.quit(); await core.closeConnection(); await rm(dir, { recursive: true, force: true }); });

const issueRef = { repoOwner: 'example', repoName: 'widgets', number: 42, issueUpdatesSince: Date.parse('2026-01-02T10:00:00Z'), triggeringLabel: 'AI' };
const actor = { login: 'maintainer', type: 'User' };
const context = {
    issueRef, taskId: 'fixture', correlatedLogger: core.logger, stateManager: { getTaskState: async () => ({ state: core.TaskStates.PROCESSING }) },
    AI_DONE_TAG: 'AI-done', AI_PROCESSING_TAG: 'AI-processing',
};
const currentIssueData = { data: { title: 'Documentation', body: 'Update docs.', labels: [{ name: 'AI' }] } };
const octokit = { request: async () => ({ data: [], headers: {} }) };
const noOp = async () => undefined;
let labels: string[];
let outcome: 'normal' | 'found' | 'recreated' | 'uncertain';
const arrivals: Array<string | undefined> = [];
const notices: Array<[number, number | undefined]> = [];
const route = async (_target: unknown, pr: number, update: { commentId?: number }) => {
    notices.push([pr, update.commentId]);
    return true;
};
async function arrive(id: number) {
    const payload = {
        action: 'created', repository: { owner: { login: 'example' }, name: 'widgets' },
        issue: { id: 345, number: 42, state: 'open', labels: labels.map(name => ({ name })) }, sender: actor,
        comment: { user: actor, body: 'Please include example ' + id, created_at: '2026-01-02T10:02:00Z', id },
    };
    const disposition = await journal.processIssueUpdate(payload as never, 'fixture', {
        redis, triggers: async () => ['AI'], ignored: async () => [], mayWrite: async () => true,
        authorAllowed: () => true, routeToPullRequest: route,
    });
    arrivals.push(disposition?.status);
}

// Use the real worker, publication, label choreography, update journal and final validation.
// Only the transport and external effects are replaced.
await mock.module('@propr/core', { namedExports: {
    ...core, materializeSubmissionAttachments: noOp, updateFileChangesFromWorktree: noOp,
    createWorktreeForIssue: async () => ({ worktreePath: '/fixture/fix', branchName: 'fix' }),
    loadRepositoryVisualPreviewSettings: async () => ({ enabled: false, types: [] }),
    prepareVisualPreviewEvidence: async () => ({}), cleanupPreparedVisualPreviewEvidence: noOp,
    commitChanges: async () => ({ commitHash: 'abc', filesChanged: ['README.md'] }),
    safeUpdateLabels: async (_: unknown, removed: string[], added: string[]) => {
        labels = labels.filter(l => !removed.includes(l)).concat(added);
        if (added.includes('AI-done')) await arrive(78);
        return { success: true, errors: [] };
    },
    generateCompletionComment: async () => '', cleanupWorktree: noOp, linkPRToPlanIssue: noOp,
    validatePRCreation: async () => outcome === 'found' ? { isValid: true, pr: { number: 89 } } : { isValid: outcome === 'normal' },
    readAgentIntakeSkipBlocker: async () => null,
    directIssueUpdateToPullRequest: (...[store, target, notice]: Parameters<typeof journal.directIssueUpdateToPullRequest>) =>
        journal.directIssueUpdateToPullRequest(store, target, { ...notice, route }),
} });
await mock.module('timers/promises', { namedExports: { setTimeout: noOp } });
await mock.module('simple-git', { namedExports: { simpleGit: () => ({ revparse: async () => 'abc' }) } });
await mock.module('../src/taskReplacement/store.js', { namedExports: { recordPushedBranch: noOp } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: redis } });
await mock.module('../src/jobs/repeatedNoticeComment.js', { namedExports: { publishRepeatedNotice: noOp } });
await mock.module('../src/jobs/issueJob/agent.js', { namedExports: { executeAgentAndRecordMetrics: async () => ({ success: true }) } });
await mock.module('../src/jobs/agentCommitMessage.js', { namedExports: { buildAgentCommitMessage: () => '', pendingChangePaths: async () => [] } });
await mock.module('../src/jobs/issueJobHelpers.js', { namedExports: {
    ensureEpicBaseBranchExists: noOp,
    createPullRequest: async () => {
        await arrive(77);
        if (outcome !== 'normal') throw new Error('simulated publish error');
        return { success: true, pr: { number: 88 } };
    },
} });
await mock.module('../src/jobs/issueJobPostProcessingHelpers.js', { namedExports: { handleCreatedPlanIssuePR: noOp, handleNoCodeChanges: noOp } });
await mock.module('../src/jobs/issueJobPush.js', { namedExports: {
    pushImplementationBranch: noOp, describePushFailure: () => ({}), formatIssuePushFailure: () => '',
} });
await mock.module('../src/jobs/providerReplacement.js', { namedExports: { prepareProviderReplacement: noOp } });
await mock.module('../src/jobs/issueJobAutoAssignment.js', { namedExports: {
    autoAssignCompletedPullRequest: async () => { if (outcome === 'normal') await arrive(79); },
} });
await mock.module('../src/jobs/issueJobPRRetry.js', { namedExports: { retryPRCreationViaAPI: async () => outcome === 'uncertain' ? null : { number: 89 } } });
await mock.module('../src/jobs/pullRequestProcessingLabels.js', { namedExports: { issuePullRequestLabels: async () => [], addPullRequestProcessingLabels: noOp } });
const { executeWorktreeOperations } = await import('../src/jobs/issueJob/worktree.js');
const { performFinalValidation } = await import('../src/jobs/issueJobPostProcessing.js');

for (const scenario of ['normal', 'found', 'recreated', 'uncertain'] as const) {
    for (const fault of ['none', 'pointer', 'retention'] as const) {
        if (scenario === 'uncertain' && fault !== 'none') continue;
        test(`late updates reach the published pull request exactly once: ${scenario}, fault=${fault}`, async t => {
            let interrupted = false;
            const evalRedis = redis.eval.bind(redis);
            const hset = redis.hset.bind(redis);
            // Keep the write unavailable until after AI-done and assignment, not just for one retry.
            if (fault === 'pointer') t.mock.method(redis, 'eval', async (...args: Parameters<typeof redis.eval>) => {
                if (args[2] === 'issue-updates:v1:example/widgets#42:pr') {
                    interrupted = true;
                    throw new Error('simulated pointer interruption');
                }
                return evalRedis(...args);
            });
            if (fault === 'retention') t.mock.method(redis, 'hset', async (...args: Parameters<typeof redis.hset>) => {
                if (args[0] === journal.ISSUE_UPDATE_DRAINS_KEY && String(args[1]).includes('|pr:')) {
                    interrupted = true;
                    throw new Error('simulated PR drain interruption');
                }
                return hset(...args);
            });
            outcome = scenario;
            await redis.flushall();
            labels = ['AI', 'AI-processing'];
            arrivals.length = notices.length = 0;
            const result = await executeWorktreeOperations({
                job: { updateProgress: noOp, timestamp: issueRef.issueUpdatesSince }, context, octokit, currentIssueData,
                repoValidation: { isValid: true }, githubToken: { token: 'fixture' },
            } as never);
            if (scenario !== 'normal') assert.equal(await redis.hlen(journal.ISSUE_UPDATE_DRAINS_KEY), 1, 'validation still owns the branch drain');
            const final = await performFinalValidation({ ...context, ...result, octokit, repoValidation: { isValid: true }, currentIssueData } as never);
            const pr = scenario === 'normal' ? 88 : 89;
            const ids = scenario === 'normal' ? [77, 78, 79] : scenario === 'uncertain' ? [77] : [77, 78];
            assert.deepEqual(arrivals, ids.map(() => 'accepted'));
            if (scenario !== 'uncertain') {
                assert.equal(final?.pr?.number, pr);
                assert.deepEqual(labels, ['AI-done']);
                if (fault === 'none') assert.equal(await redis.hlen(journal.ISSUE_UPDATE_DRAINS_KEY), 0);
                else {
                    assert.ok(interrupted);
                    assert.equal(await redis.get('issue-updates:v1:example/widgets#42:pr'), null);
                    assert.ok(await redis.hlen(journal.ISSUE_UPDATE_DRAINS_KEY));
                }
            }
            t.mock.restoreAll();
            if (scenario === 'uncertain') {
                await journal.settleIssueUpdateRedirects(redis, { findPullRequest: async () => assert.fail('an exact publication drain cannot route to a same-branch guess'), route });
                assert.equal(await redis.get('issue-updates:v1:example/widgets#42:pr'), null);
                assert.deepEqual(notices, []);
                await journal.promoteIssueUpdatePublication(redis, issueRef, 'fix', { taskId: 'fixture', pr });
            }
            // Once the worker verifies the exact PR, the sweep can safely finish the handoff.
            for (let run = 0; run < 2; run++) {
                await journal.settleIssueUpdateRedirects(redis, { findPullRequest: async () => pr, route });
            }
            assert.equal(await redis.get('issue-updates:v1:example/widgets#42:pr'), String(pr));
            assert.deepEqual(notices, ids.map(id => [pr, id]));
            assert.equal(await redis.hlen(journal.ISSUE_UPDATE_DRAINS_KEY), 0);
            assert.equal(await redis.hlen(journal.ISSUE_UPDATE_REDIRECTS_KEY), 0);
        });
    }
}


test('a replaced same-branch task cannot promote or release the newer task’s issue-update drain', async () => {
    await redis.flushall();
    const drain = { branch: 'reused', since: issueRef.issueUpdatesSince, applied: [] };
    await journal.retainIssueUpdateDrain(redis, issueRef, { ...drain, publicationTaskId: 'original' });
    await journal.retainIssueUpdateDrain(redis, issueRef, { ...drain, publicationTaskId: 'replacement' });
    await journal.promoteIssueUpdatePublication(redis, issueRef, drain.branch, { taskId: 'original', pr: 88 });
    await journal.releaseIssueUpdateDrain(redis, issueRef, drain.branch, { taskId: 'original', pr: 88 });
    await journal.settleIssueUpdateRedirects(redis, { findPullRequest: async () => assert.fail('same-branch guess forbidden'), route });
    assert.equal(await redis.get('issue-updates:v1:example/widgets#42:pr'), null);
    await journal.promoteIssueUpdatePublication(redis, issueRef, drain.branch, { taskId: 'replacement', pr: 89 });
    await journal.settleIssueUpdateRedirects(redis, { findPullRequest: async () => assert.fail('receipt already verified'), route });
    assert.equal(await redis.get('issue-updates:v1:example/widgets#42:pr'), '89');
});
