import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import type { IssueJobData } from '@propr/core';
import type { ExecutionParams } from '../src/jobs/issueJob/types.js';
import { up as createIssueDispatchLedger } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

process.env.PROPR_DEMO_MODE = 'true';
const testDir = await mkdtemp(join(tmpdir(), 'propr-poll-prompt-'));
process.env.DB_FILENAME = join(testDir, 'propr.test.sqlite');

const redis = new RedisMock();
const noOp = async () => undefined;
const queued: IssueJobData[] = [];
const queue = {
    getActive: async () => [], getWaiting: async () => [], getJobs: async () => [],
    add: async (_name: string, data: IssueJobData) => { queued.push(JSON.parse(JSON.stringify(data))); },
};
const queues = await import('../packages/core/src/queue/taskQueue.js');
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: { ...queues, getIssueQueue: async () => queue } });
await mock.module('../packages/core/src/services/taskIntent.js', { namedExports: {
    restoreIssueTrigger: noOp, settleWithdrawalCleanups: async () => ({ idle: false }), cancelWithdrawnIntent: noOp,
} });
const core = await import('@propr/core');
const { enqueueIssueImplementationJob } = await import('../packages/api/routes/planIssueHelpers.js');
const { handleDispatchWithDeps } = await import('../src/jobs/issueJobDispatcher.js');
const { scanIssueRepository } = await import('../src/daemon/skippedIssueRecovery.js');
await createIssueDispatchLedger(core.db);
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
const direct = mock.fn(noOp);
const postProcess = mock.fn(async (_options: { finishIssueUpdates?: (pr: number) => Promise<void> }) => ({}));
await mock.module('@propr/core', { namedExports: {
    ...core, readIssueUpdates: read, retainIssueUpdateDrain: retain, releaseIssueUpdateDrain: noOp, directIssueUpdateToPullRequest: direct,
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
await mock.module('../src/jobs/issueJobPostProcessing.js', { namedExports: { performPostProcessing: postProcess } });
const { executeWorktreeOperations } = await import('../src/jobs/issueJob/worktree.js');

const user = { id: 11, login: 'maintainer', type: 'User' };
const label = { name: 'AI' };
const issue = {
    id: 33, number: 42, title: 'Docs', body: 'Initial scope', labels: [label], user,
    html_url: 'https://github.com/example/widgets/issues/42',
    created_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T10:10:00Z',
};
const trigger = Date.parse(issue.updated_at);

// A known trigger keeps its intake policy even on a worker with different settings.
// The API bypasses detection, so only then must dispatch use the configured mode.
for (const [intake, mode, events] of [
    ['polling', 'direct_webhook', false],
    ['polling with skips', 'routing_websocket', false],
    ['webhook recovery', 'polling', true],
    ['webhook', 'polling', true],
    ['webhook command', 'polling', true],
    ['API', ' PoLLiNg ', false],
    ['API', 'direct_webhook', true],
    ['API', 'routing_websocket', true],
    ['API', undefined, true],
] as const) {
    const behavior = events ? 'freezes the boundary body and gates new comments on authorized intake'
        : 'reads the edited body and allowed comments at execution, not at discovery or dispatch';
    test(`${intake} on ${mode ?? 'default'}: ${behavior}`, async t => {
        const originalMode = process.env.GITHUB_EVENT_INTAKE_MODE;
        t.after(() => {
            if (originalMode === undefined) delete process.env.GITHUB_EVENT_INTAKE_MODE;
            else process.env.GITHUB_EVENT_INTAKE_MODE = originalMode;
        });
        if (mode === undefined) delete process.env.GITHUB_EVENT_INTAKE_MODE;
        else process.env.GITHUB_EVENT_INTAKE_MODE = mode;
        await redis.flushall();
        read.mock.resetCalls();
        retain.mock.resetCalls();
        const github = {
            paginate: async () => [issue],
            request: async () => ({ data: [{ id: 501, event: 'labeled', label, actor: user, created_at: issue.updated_at }], headers: {} }),
        };
        if (intake === 'API') {
            await enqueueIssueImplementationJob({ owner: 'example', repo: 'widgets', issueNumber: issue.number,
                userId: String(user.id), triggeringLabel: label.name });
        } else if (intake === 'webhook command') {
            // Commands are event-bound and carry the body and time of their issue_comment delivery.
            await queue.add('processGitHubIssue', { repoOwner: 'example', repoName: 'widgets', number: issue.number,
                userId: String(user.id), triggeringLabel: label.name, pollingOnly: false, correlationId: 'command',
                issueBodySnapshot: { body: issue.body }, issueUpdatesSince: trigger });
        } else if (intake === 'webhook') {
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
        let saved: IssueJobData | undefined;
        let dispatchBody = 'Dispatch scope';
        const deps = {
            saveDispatchData: async (_job: unknown, data: IssueJobData) => { saved = structuredClone(data); },
            findSubmission: noOp, getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { ...issue, body: dispatchBody } }) }),
            withRetry: (fn: () => unknown) => fn(), retryConfigs: { githubApi: {} },
            validateRepositoryInfo: async () => ({ isValid: true }), getAllCustomLabels: async () => [],
            resolveDefaultAgentForDispatcher: async () => ({ agentAlias: 'agent', modelToUse: 'model' }), issueQueue: queue,
        };
        await handleDispatchWithDeps(dispatch as never, deps as never);
        const child = queued.shift();
        assert.ok(child);
        assert.ok(saved);
        // Retry the same dispatch on a worker configured for the other mode.
        // Neither the updated body nor the new mode may change its boundary.
        process.env.GITHUB_EVENT_INTAKE_MODE = events ? 'polling' : 'direct_webhook';
        dispatchBody = 'Changed between attempts';
        await handleDispatchWithDeps({ ...dispatch, data: saved } as never, deps as never);
        const retried = queued.shift();
        assert.ok(retried);
        assert.equal(retried.pollingOnly, !events);
        assert.deepEqual(retried.issueBodySnapshot, child.issueBodySnapshot);
        assert.equal(retried.issueUpdatesSince, child.issueUpdatesSince);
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
        const boundAtDispatch = intake === 'API';
        const boundaryBody = boundAtDispatch ? 'Dispatch scope' : issue.body;
        assert.deepEqual({ body: currentIssueData.data.body, html: currentIssueData.data.body_html, comments: issueComments.map(c => c.body) },
            events ? { body: boundaryBody, html: undefined, comments: ['Before'] }
                : { body: 'Live scope', html: '<p>Live scope</p>', comments: ['Before', 'While queued'] });
        assert.equal(child.issueUpdatesSince, events ? (boundAtDispatch ? dispatch.timestamp : trigger) : undefined);
        assert.deepEqual(child.issueBodySnapshot, events ? { body: boundaryBody } : undefined);
        assert.equal(read.mock.callCount(), events ? 2 : 0);
        assert.equal(retain.mock.callCount(), events ? 1 : 0);
    });
}

for (const state of ['runtime_unavailable', 'ready'] as const) {
    test(`a worker opening a PR during ${state} retains late updates and only routes them when ready`, async () => {
        await redis.flushall();
        direct.mock.resetCalls();
        const { processIssueUpdate, ISSUE_UPDATE_REDIRECTS_KEY } = await import('../packages/core/src/webhook/issueUpdates.js');
        const issueRef = { repoOwner: 'example', repoName: 'widgets', number: issue.number, issueUpdatesSince: trigger };
        await core.publishAgentIntakeReadiness(redis, 'test', 'ready');
        postProcess.mock.mockImplementationOnce(async ({ finishIssueUpdates }) => {
            // Intake changes after the last agent checkpoint but before the worker publishes the PR pointer.
            await core.publishAgentIntakeReadiness(redis, 'test', state);
            const payload = {
                repository: { owner: { login: issueRef.repoOwner }, name: issueRef.repoName },
                issue: { ...issue, state: 'open' }, sender: user, action: 'created',
                comment: { id: 45, user, body: 'After the checkpoint', created_at: '2026-01-01T10:11:00Z' },
            };
            await processIssueUpdate(payload as never, 'after-checkpoint', {
                redis, triggers: async () => ['AI'], ignored: async () => [], authorAllowed: () => true, mayWrite: async () => true,
            });
            await finishIssueUpdates?.(65);
            return { postProcessingResult: { pr: { number: 65 } } };
        });
        await executeWorktreeOperations({
            job: { updateProgress: noOp, timestamp: trigger },
            context: { issueRef, taskId: 'task-42', correlatedLogger: core.logger, stateManager: { getTaskState: noOp } },
            octokit: { request: async () => ({ data: [], headers: {} }) },
            currentIssueData: { data: issue }, repoValidation: { isValid: true }, githubToken: { token: 'test' },
        } as never);
        assert.equal(await redis.hlen(ISSUE_UPDATE_REDIRECTS_KEY), 1);
        assert.equal(direct.mock.callCount(), state === 'ready' ? 1 : 0);
    });
}
