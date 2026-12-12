import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import type { IssueJobData } from '@propr/core';
import type { ExecutionParams } from '../src/jobs/issueJob/types.js';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

process.env.PROPR_DEMO_MODE = 'true';
const testDir = await mkdtemp(join(tmpdir(), 'propr-poll-prompt-'));
process.env.DB_FILENAME = join(testDir, 'propr.test.sqlite');

const redis = new RedisMock();
const noOp = async () => undefined;
const queued: IssueJobData[] = [];
const queue = {
    getActive: async () => [], getWaiting: async () => [],
    add: async (_name: string, data: IssueJobData) => { queued.push(JSON.parse(JSON.stringify(data))); },
};
const queues = await import('../packages/core/src/queue/taskQueue.js');
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: { ...queues, getIssueQueue: async () => queue } });
await mock.module('../packages/core/src/services/taskIntent.js', { namedExports: {
    restoreIssueTrigger: noOp, settleWithdrawalCleanups: async () => ({ idle: false }), cancelWithdrawnIntent: noOp,
} });
const core = await import('@propr/core');
const { handleDispatchWithDeps } = await import('../src/jobs/issueJobDispatcher.js');
const { scanIssueRepository } = await import('../src/daemon/skippedIssueRecovery.js');
await setPersistedConfig(core.db, 'primary_processing_labels', ['AI']);
await core.loadPrimaryProcessingLabelsFromConfig();
after(async () => {
    await redis.quit();
    await core.closeConnection();
    await rm(testDir, { recursive: true, force: true });
});

const calls: ExecutionParams[] = [];
const read = mock.fn(async () => []);
const retain = mock.fn(noOp);
await mock.module('@propr/core', { namedExports: {
    ...core, readIssueUpdates: read, retainIssueUpdateDrain: retain, releaseIssueUpdateDrain: noOp,
    materializeSubmissionAttachments: noOp, pushBranch: noOp, updateFileChangesFromWorktree: noOp,
    createWorktreeForIssue: async () => ({ worktreePath: '/worktrees/fix', branchName: 'fix' }),
    loadRepositoryVisualPreviewSettings: async () => ({ enabled: false, types: [] }),
} });
await mock.module('simple-git', { namedExports: { simpleGit: () => ({ revparse: async () => 'base-sha' }) } });
await mock.module('../src/taskReplacement/store.js', { namedExports: { recordPushedBranch: noOp } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: redis } });
await mock.module('../src/jobs/repeatedNoticeComment.js', { namedExports: { publishRepeatedNotice: noOp } });
await mock.module('../src/jobs/issueJob/agent.js', { namedExports: {
    executeAgentAndRecordMetrics: async (params: ExecutionParams) => { calls.push(params); return { success: true }; },
} });
await mock.module('../src/jobs/issueJobPostProcessing.js', { namedExports: { performPostProcessing: async () => ({}) } });
const { executeWorktreeOperations } = await import('../src/jobs/issueJob/worktree.js');

const user = { id: 11, login: 'maintainer', type: 'User' };
const label = { name: 'AI' };
const issue = {
    id: 33, number: 42, title: 'Docs', body: 'Initial scope', labels: [label], user,
    html_url: 'https://github.com/example/widgets/issues/42',
    created_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T10:10:00Z',
};
const trigger = Date.parse(issue.updated_at);

// The normal polling loop can also carry a list of issues skipped while
// intake was paused. Only the dedicated recovery scan has an event stream.
for (const intake of ['polling', 'polling with skips', 'webhook recovery', 'webhook'] as const) {
    const events = intake.startsWith('webhook');
    const behavior = events ? 'freezes the triggering body and gates new comments on authorized intake'
        : 'reads the edited body and allowed comments at execution, not at discovery or dispatch';
    test(`${intake}: ${behavior}`, async () => {
        await redis.flushall();
        read.mock.resetCalls();
        retain.mock.resetCalls();
        const github = {
            paginate: async () => [issue],
            request: async () => ({ data: [{ event: 'labeled', label, actor: user, created_at: issue.updated_at }], headers: {} }),
        };
        if (intake === 'webhook') {
            await core.processDetectedIssue({
                id: issue.id, number: issue.number, title: issue.title, url: issue.html_url, labels: [label.name],
                repoOwner: 'example', repoName: 'widgets', triggeredBy: user.login, source: 'webhook',
                createdAt: issue.created_at, updatedAt: issue.updated_at, issueBodySnapshot: { body: issue.body },
            }, 'trigger', redis);
        } else {
            await scanIssueRepository(github as never, 'example/widgets', 'scan', {
                redis, readBlocker: async () => null, onlySkipped: intake === 'webhook recovery',
                skipped: intake === 'polling' ? undefined : new Map([[42, ['skip']]]),
            });
        }
        const parent = queued.shift();
        assert.ok(parent);
        const dispatch = { id: 'dispatch', name: 'processGitHubIssue', data: parent, timestamp: trigger + 5000, updateData: noOp };
        await handleDispatchWithDeps(dispatch as never, {
            findSubmission: noOp, getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { ...issue, body: 'Dispatch scope' } }) }),
            withRetry: (fn: () => unknown) => fn(), retryConfigs: { githubApi: {} },
            validateRepositoryInfo: async () => ({ isValid: true }), getAllCustomLabels: async () => [],
            resolveDefaultAgentForDispatcher: async () => ({ agentAlias: 'agent', modelToUse: 'model' }), issueQueue: queue,
        } as never);
        const child = queued.shift();
        assert.ok(child);
        const comments = [
            { id: 1, user, body: 'Before', created_at: issue.created_at },
            { id: 2, user, body: 'While queued', created_at: '2026-01-01T10:11:00Z' },
            { id: 3, user: { login: 'build[bot]', type: 'Bot' }, body: 'Build', created_at: '2026-01-01T10:12:00Z' },
        ];
        await executeWorktreeOperations({
            job: { updateProgress: noOp, timestamp: trigger + 10_000 },
            context: { issueRef: child, taskId: 'task-42', correlatedLogger: core.logger, stateManager: { getTaskState: noOp } },
            octokit: { request: async () => ({ data: comments, headers: {} }) },
            currentIssueData: { data: { ...issue, body: 'Live scope', body_html: '<p>Live scope</p>' } },
            repoValidation: { isValid: true }, githubToken: { token: 'test' },
        } as never);
        assert.equal(calls.length, 1);
        const { currentIssueData, issueComments } = calls.shift()!;
        assert.deepEqual({ body: currentIssueData.data.body, html: currentIssueData.data.body_html, comments: issueComments.map(c => c.body) },
            events ? { body: 'Initial scope', html: undefined, comments: ['Before'] }
                : { body: 'Live scope', html: '<p>Live scope</p>', comments: ['Before', 'While queued'] });
        assert.equal(child.issueUpdatesSince, events ? trigger : undefined);
        assert.deepEqual(child.issueBodySnapshot, events ? { body: 'Initial scope' } : undefined);
        assert.equal(read.mock.callCount(), events ? 2 : 0);
        assert.equal(retain.mock.callCount(), events ? 1 : 0);
    });
}
