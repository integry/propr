import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import type { AgentConfig } from '@propr/core';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';
const testDir = await mkdtemp(join(tmpdir(), 'propr-intake-readiness-'));
process.env.DB_FILENAME = join(testDir, 'propr.test.sqlite');

const repository = { full_name: 'example/widgets', name: 'widgets', owner: { login: 'example' } };
const label = { name: 'AI' };
const issue = {
    id: 64, number: 12, state: 'open', title: 'Update the documentation',
    html_url: 'https://github.com/example/widgets/issues/12', labels: [label],
    created_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T10:10:00Z',
    user: { id: 756, login: 'example-user' },
};
const github = {
    request: mock.fn(async (route: string) => {
        if (route.endsWith('/timeline')) {
            return { headers: {}, data: [{ event: 'labeled', label, actor: issue.user, created_at: issue.updated_at }] };
        }
        if (route.startsWith('GET ')) return { data: issue };
        throw new Error(`Unexpected GitHub write ${route}`);
    }),
    paginate: mock.fn(async () => [issue]),
};
const enqueue = mock.fn(async () => {});
const queue = { add: enqueue, getActive: async () => [], getWaiting: async () => [] };
const restore = mock.fn(async () => [label.name]);
await mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    getAuthenticatedOctokit: async () => github,
    getGitHubInstallationToken: async () => 'fake-token',
    validateGithubIntakePrerequisites: () => undefined,
} });
const queueModule = await import('../packages/core/src/queue/taskQueue.js');
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: {
    ...queueModule,
    getIssueQueue: async () => queue,
    shutdownQueue: async () => undefined,
} });
await mock.module('../packages/core/src/services/taskIntent.js', { namedExports: {
    restoreIssueTrigger: restore,
    settleWithdrawalCleanups: async () => ({ idle: false }),
    cancelWithdrawnIntent: async () => undefined,
} });

const { evaluateWorkerIntakeReadiness } = await import('../src/workerIntakeReadiness.js');
const { closeConnection, db, loadAllConfigs, initializeWebhookHandler, processWebhookEvent, processDetectedIssue,
    publishAgentIntakeReadiness, readAgentIntakeBlocker, readAgentIntakeSkips, processCommentEvent } = await import('@propr/core');
const { readSkippedIssuesByRepository, recoverSkippedIssues, scanIssueRepository } = await import('../src/daemon/skippedIssueRecovery.js');
const { pollForPullRequestComments } = await import('../src/polling/prCommentPolling.js');
const { readDashboardAgentIntake } = await import('../packages/api/services/dashboardAgentIntake.js');
const redis = new RedisMock();
after(async () => {
    await redis.quit();
    await closeConnection();
    await rm(testDir, { recursive: true, force: true });
});
await setPersistedConfig(db, 'repos_to_monitor', [{ name: repository.full_name, enabled: true }]);
await setPersistedConfig(db, 'primary_processing_labels', [label.name]);
await setPersistedConfig(db, 'settings', { github_user_whitelist: [issue.user.login] });
await loadAllConfigs();

const agent: AgentConfig = {
    id: 'claude', alias: 'claude', type: 'claude', configPath: '/credentials/claude',
    dockerImage: 'propr/agent', enabled: true, supportedModels: ['claude-opus-5-5'], defaultModel: 'claude-opus-5-5',
};
const readyRuntime = async () => true;
const readyCredentials = async () => true;
const cases = {
    runtime_unavailable: { runtimeReady: async () => false },
    agent_credentials_missing: { credentialsReady: async () => false },
    default_model_missing: { defaultAgent: { ...agent, defaultModel: undefined } },
} as const;

for (const [reason, override] of Object.entries(cases)) {
    test(`polling and webhook intake leave the issue untouched during ${reason}, then recheck it at readiness`, async () => {
        await redis.flushall();
        github.request.mock.resetCalls();
        enqueue.mock.resetCalls();
        restore.mock.resetCalls();
        const config = { agents: [agent], defaultAgent: agent, runtimeReady: readyRuntime, credentialsReady: readyCredentials };
        const readBlocker = () => readAgentIntakeBlocker(redis);
        const readiness = await evaluateWorkerIntakeReadiness({ ...config, ...override });
        assert.equal(readiness, reason);
        await publishAgentIntakeReadiness(redis, 'worker:test', readiness);

        const processIssue = (detected: Parameters<typeof processDetectedIssue>[0], correlationId: string) =>
            processDetectedIssue(detected, correlationId, redis, readBlocker);
        await initializeWebhookHandler({
            redisClient: redis, readIntakeBlocker: readBlocker, issueProcessor: processIssue,
            commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
        });
        // This webhook can normally write through the stale-label restoration path.
        const delivery = { repository, action: 'labeled', label, sender: issue.user,
            issue: { ...issue, labels: [label, { name: 'AI-cancelled' }] } };
        assert.deepEqual(await processWebhookEvent(delivery, 'issues', 'webhook'), { status: 'ignored', reason });
        await scanIssueRepository(github as never, repository.full_name, 'poll', { redis, readBlocker });
        assert.equal(enqueue.mock.callCount(), 0);
        assert.equal(restore.mock.callCount(), 0);
        assert.ok(github.request.mock.calls.every(({ arguments: [route] }) => route.startsWith('GET ')));
        assert.equal(await redis.get('issue:dedup:example:widgets:12'), null);
        assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);
        assert.equal((await readDashboardAgentIntake(redis, repository.full_name))?.skipped.length, 1);

        await publishAgentIntakeReadiness(redis, 'worker:test', await evaluateWorkerIntakeReadiness(config));
        // Alternate the normal poll and the webhook-mode recovery scan.
        if (reason === 'runtime_unavailable') {
            await recoverSkippedIssues(redis);
        } else {
            const skipped = await readSkippedIssuesByRepository(redis);
            await scanIssueRepository(github as never, repository.full_name, 'poll-ready', {
                redis, readBlocker, skipped: skipped.get(repository.full_name),
            });
        }
        assert.equal(enqueue.mock.callCount(), 1);
        assert.deepEqual(issue.labels, [label]);
        assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 0);
        assert.equal(await readDashboardAgentIntake(redis, 'all'), undefined);
    });
}

test('an unavailable worker does not overwrite a separate ready worker', async () => {
    await redis.flushall();
    await publishAgentIntakeReadiness(redis, 'worker:ready', 'ready');
    await publishAgentIntakeReadiness(redis, 'worker:blocked', 'runtime_unavailable');
    assert.equal(await readAgentIntakeBlocker(redis), null);
    await publishAgentIntakeReadiness(redis, 'worker:ready', null);
    assert.equal(await readAgentIntakeBlocker(redis), 'runtime_unavailable');
});

test('PR webhooks and polling skip follow-ups before claiming comments or writing to GitHub', async () => {
    await redis.flushall();
    enqueue.mock.resetCalls();
    github.request.mock.resetCalls();
    await publishAgentIntakeReadiness(redis, 'worker:test', 'runtime_unavailable');
    const config = {
        redisClient: redis, readIntakeBlocker: () => readAgentIntakeBlocker(redis),
        PR_FOLLOWUP_TRIGGER_KEYWORDS: ['!propr'], MODEL_LABEL_PATTERN: '^llm-(.+)$',
    };
    await initializeWebhookHandler({
        redisClient: redis, readIntakeBlocker: config.readIntakeBlocker,
        issueProcessor: async () => {},
        commentProcessor: (payload, event, correlationId) => processCommentEvent(payload, event, correlationId, config),
        commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
    });
    const comment = { id: 501, body: '/review', user: issue.user, created_at: issue.updated_at };
    assert.deepEqual(await processWebhookEvent({
        action: 'created', repository, sender: issue.user, issue: { ...issue, pull_request: {} }, comment,
    }, 'issue_comment', 'webhook'), { status: 'ignored', reason: 'runtime_unavailable' });
    const pr = { number: issue.number, title: 'Update the documentation', labels: [label], head: { sha: 'head', ref: 'branch' } };
    const paginate = async (endpoint: string) => {
        if (endpoint.endsWith('/pulls')) return [pr];
        if (endpoint.includes('/issues/')) return [{ ...comment, body: '!propr please review the updates' }];
        return [];
    };
    await pollForPullRequestComments({ paginate } as never, repository.full_name, 'poll', config);
    assert.equal(enqueue.mock.callCount(), 0);
    assert.ok(github.request.mock.calls.every(({ arguments: [route] }) => route.startsWith('GET ')));
    assert.equal(await redis.get('pr-comment-processed:example:widgets:12:501'), null);
    assert.equal((await readAgentIntakeSkips(redis, 'pr')).length, 1);
});

test('an instance without agents reports runtime first, then missing credentials', async () => {
    const config = { agents: [], credentialsReady: readyCredentials };
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async () => false }), 'runtime_unavailable');
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: readyRuntime }), 'agent_credentials_missing');
});

test('a synthetic default uses its enabled members for runtime and credential checks', async () => {
    const defaultAgent = { ...agent, id: 'synthetic', alias: 'routing', defaultModel: 'balanced' };
    const defaultRoutes = [{ alias: agent.alias, model: agent.defaultModel! }];
    const state = await evaluateWorkerIntakeReadiness({
        agents: [agent], defaultAgent, defaultRoutes, runtimeReady: readyRuntime,
        credentialsReady: async (target, model) => target.id === agent.id && model === agent.defaultModel,
    });
    assert.equal(state, 'ready');
});
