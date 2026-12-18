import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import { DelayedError } from 'bullmq';
import type { AgentConfig } from '@propr/core';
import { up as createIssueDispatchLedger } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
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
            return { headers: {}, data: [{ id: 123, event: 'labeled', label, actor: issue.user, created_at: issue.updated_at }] };
        }
        if (route.startsWith('GET ')) return { data: issue };
        throw new Error(`Unexpected GitHub write ${route}`);
    }),
    paginate: mock.fn(async () => [issue]),
};
const enqueue = mock.fn(async () => {});
const queuedJobs = new Map<string, { name: string; id: string; data: object; remove: () => Promise<void> }>();
const queue = {
    add: enqueue, getActive: async () => [], getWaiting: async () => [], getDelayed: async () => [],
    getJobs: async () => [...queuedJobs.values()],
};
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

const { evaluateWorkerIntakeReadiness, guardWorkerIntake, startWorkerIntakeReadiness } = await import('../src/workerIntakeReadiness.js');
const { closeConnection, db, loadAllConfigs, initializeWebhookHandler, processWebhookEvent, processDetectedIssue,
    publishAgentIntakeReadiness, readAgentIntakeBlocker, readAgentIntakeSkipBlocker, readAgentIntakeSkips, processCommentEvent,
    handleCommentDeleted, handleCommentEdited, getPendingPrCommentsKey } = await import('@propr/core');
const { readSkippedIssuesByRepository, recoverSkippedIssues, scanIssueRepository } = await import('../src/daemon/skippedIssueRecovery.js');
const { pollForPullRequestComments } = await import('../src/polling/prCommentPolling.js');
const { readDashboardAgentIntake } = await import('../packages/api/services/dashboardAgentIntake.js');
const redis = new RedisMock();
after(async () => {
    await redis.quit();
    await closeConnection();
    await rm(testDir, { recursive: true, force: true });
});
await createIssueDispatchLedger(db);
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
        redisClient: redis, resolveReceiptAuthor: async () => 'verified[bot]', readIntakeBlocker: () => readAgentIntakeBlocker(redis),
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

test('a starting worker reports itself as starting, not with a half-loaded blocker', async () => {
    await redis.flushall();
    const readiness = startWorkerIntakeReadiness(redis as never, 'worker:starting');
    try {
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(await readAgentIntakeBlocker(redis), 'worker_starting');
        assert.equal(await readAgentIntakeSkipBlocker(redis), null);
        assert.equal(readiness.isReady(), false);
        // Startup is no intake pause: no dashboard banner.
        assert.equal(await readDashboardAgentIntake(redis, 'all'), undefined);
    } finally {
        await readiness.close();
    }
    assert.equal(await readAgentIntakeBlocker(redis), 'worker_unavailable');
});

test('a finished worker evaluation outranks another worker that is still starting', async () => {
    await redis.flushall();
    await publishAgentIntakeReadiness(redis, 'worker:starting', 'worker_starting');
    await publishAgentIntakeReadiness(redis, 'worker:blocked', 'default_model_missing');
    assert.equal(await readAgentIntakeSkipBlocker(redis), 'default_model_missing');
    await publishAgentIntakeReadiness(redis, 'worker:blocked', null);
    assert.equal(await readAgentIntakeSkipBlocker(redis), null);
});

test('a PR comment delivered before the first readiness evaluation is processed once the worker is ready', async () => {
    await redis.flushall();
    enqueue.mock.resetCalls();
    await publishAgentIntakeReadiness(redis, 'worker:test', 'worker_starting');
    const config = {
        redisClient: redis, resolveReceiptAuthor: async () => 'verified[bot]', readIntakeBlocker: () => readAgentIntakeSkipBlocker(redis),
        PR_FOLLOWUP_TRIGGER_KEYWORDS: ['!propr'], MODEL_LABEL_PATTERN: '^llm-(.+)$',
    };
    const comment = { id: 502, body: '!propr please review the updates', user: issue.user, created_at: issue.updated_at };
    const pr = { number: issue.number, title: 'Update the documentation', labels: [label], head: { sha: 'head', ref: 'branch' } };
    const paginate = async (endpoint: string) => {
        if (endpoint.endsWith('/pulls')) return [pr];
        if (endpoint.includes('/issues/')) return [comment];
        return [];
    };
    await pollForPullRequestComments({ paginate } as never, repository.full_name, 'poll', config);
    // Queued rather than skipped.
    assert.equal((await readAgentIntakeSkips(redis, 'pr')).length, 0);
    assert.equal(enqueue.mock.callCount(), 1);
    const [name, data] = enqueue.mock.calls[0]!.arguments as unknown as [string, object];
    assert.equal(name, 'processPullRequestComment');

    // The worker holds the job until its first evaluation reports ready.
    const ready = async () => await readAgentIntakeBlocker(redis) === null;
    let isReady = await ready();
    const job = { id: 'queued-follow-up', name, token: 'lock', data, moveToDelayed: mock.fn(async () => {}) };
    const guard = guardWorkerIntake(() => isReady, redis, async () => null);
    await assert.rejects(guard(job), DelayedError);
    assert.equal(job.moveToDelayed.mock.callCount(), 1);

    await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
    isReady = await ready();
    assert.equal(await guard(job), null);
    assert.equal(job.moveToDelayed.mock.callCount(), 1);
});

for (const eventType of ['issue_comment', 'pull_request_review_comment'] as const) {
    for (const action of ['edited', 'deleted'] as const) {
        test(`paused ${eventType} ${action} withdraws queued and pending follow-ups`, async t => {
            await redis.flushall();
            queuedJobs.clear();
            enqueue.mock.resetCalls();
            github.request.mock.resetCalls();
            const readBlocker = () => readAgentIntakeBlocker(redis);
            await publishAgentIntakeReadiness(redis, 'worker:test', 'runtime_unavailable');
            const reprocess = mock.fn(processCommentEvent);
            const config = { redisClient: redis, PR_FOLLOWUP_TRIGGER_KEYWORDS: ['!propr'], processCommentEvent: reprocess };
            await initializeWebhookHandler({
                redisClient: redis, readIntakeBlocker: readBlocker,
                issueProcessor: async () => {}, commentProcessor: async () => {},
                commentDeletedHandler: (payload, event, correlationId) => handleCommentDeleted(payload, event, correlationId, config),
                commentEditedHandler: (payload, event, correlationId, blocker) =>
                    handleCommentEdited(payload, event, correlationId, {
                        ...config, readIntakeBlocker: blocker ? async () => blocker : readBlocker,
                    }),
            });

            const type = eventType === 'issue_comment' ? 'issue' : 'review';
            const original = { id: 501, body: '/review original', author: issue.user.login, type };
            const other = { ...original, type: type === 'issue' ? 'review' : 'issue' };
            const data = { pullRequestNumber: issue.number, repoOwner: 'example', repoName: 'widgets' };
            const trackingKey = 'pr-comment-processed:example:widgets:12:501';
            const pendingKey = getPendingPrCommentsKey('example', 'widgets', issue.number);
            // ioredis-mock's Lua implementation does not provide Redis's cjson.
            t.mock.method(redis, 'eval', async (_script: string, keyCount: number, key: string, id: string, commentType: string) => {
                assert.equal(keyCount, 1);
                assert.equal(key, pendingKey);
                for (const json of await redis.lrange(key, 0, -1)) {
                    const comment = JSON.parse(json);
                    if (comment.id === Number(id) && comment.type === commentType) await redis.lrem(key, 0, json);
                }
            });
            await redis.set(trackingKey, 'claimed');
            await redis.rpush(pendingKey, JSON.stringify(original), JSON.stringify(other));
            const name = 'processPullRequestComment';
            queuedJobs.set('other', { id: 'other', name, data: { ...data, comments: [other] },
                remove: async () => assert.fail('A comment of the other type was withdrawn') });
            queuedJobs.set('original', { id: 'original', name, data: { ...data, comments: [original] }, remove: async () => {
                assert.equal(JSON.parse((await redis.get('worker:abort:original'))!).reason, `comment_${action}`);
                // Recovery while the mutation is in flight must not admit a replacement.
                await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
                queuedJobs.delete('original');
            } });

            const pr = { ...issue, pull_request: {} };
            const target = eventType === 'issue_comment' ? { issue: pr } : { pull_request: pr };
            const disposition = await processWebhookEvent({
                action, repository, sender: issue.user, ...target,
                comment: { ...original, user: issue.user, body: '/merge', created_at: issue.updated_at },
            }, eventType, 'paused-mutation');

            assert.equal(disposition.status, 'accepted');
            assert.deepEqual([...queuedJobs.keys()], ['other']);
            assert.deepEqual(await redis.lrange(pendingKey, 0, -1), [JSON.stringify(other)]);
            assert.equal(await redis.get(trackingKey), null);
            assert.equal(reprocess.mock.callCount(), 0);
            assert.equal(enqueue.mock.callCount(), 0);
            assert.equal(github.request.mock.callCount(), 0);
        });
    }
}

test('worker pickup defers while unready and honours a comment withdrawal during the intent check', async () => {
    await redis.flushall();
    let ready = false;
    const job = { id: 'follow-up', name: 'processPullRequestComment', token: 'lock', data: {},
        moveToDelayed: mock.fn(async () => {}) };
    const checkIntent = mock.fn(async () => {
        await redis.set('worker:abort:follow-up', JSON.stringify({ reason: 'comment_edited' }));
        return null;
    });
    const guard = guardWorkerIntake(() => ready, redis, checkIntent);
    await assert.rejects(guard(job), DelayedError);
    assert.equal(job.moveToDelayed.mock.callCount(), 1);
    assert.equal(checkIntent.mock.callCount(), 0);

    ready = true;
    assert.deepEqual(await guard(job), { status: 'cancelled', reason: 'comment_edited' });
    assert.equal(checkIntent.mock.callCount(), 1);
});

test('worker pickup defers when readiness drops during the intent check', async () => {
    let ready = true;
    const job = { id: 'follow-up', name: 'processPullRequestComment', token: 'lock', data: {},
        moveToDelayed: mock.fn(async () => {}) };
    const guard = guardWorkerIntake(() => ready, { get: async () => null }, async () => {
        ready = false;
        return null;
    });
    await assert.rejects(guard(job), DelayedError);
    assert.equal(job.moveToDelayed.mock.callCount(), 1);
});

test("the default agent's runners all down stops intake only when no other agent can run", async () => {
    const other: AgentConfig = { ...agent, id: 'codex', alias: 'codex', type: 'codex', supportedModels: ['gpt-6'], defaultModel: 'gpt-6' };
    const config = { agents: [agent, other], defaultAgent: agent, credentialsReady: readyCredentials };
    // Every runner the default agent lists is offline, another agent's runner is up: intake goes on.
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async candidate => candidate?.id === 'codex' }), 'ready');
    // Nothing can run: intake waits.
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async () => false }), 'runtime_unavailable');
    // The other agent can run but cannot sign in: intake waits too.
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async candidate => candidate?.id === 'codex', credentialsReady: async () => false }), 'agent_credentials_missing');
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

test('a default pool with every member down still lets work for another runnable agent in', async () => {
    const outside: AgentConfig = { ...agent, id: 'codex', alias: 'codex', type: 'codex', supportedModels: ['gpt-6'], defaultModel: 'gpt-6' };
    const defaultAgent = { ...agent, id: 'synthetic', alias: 'routing', defaultModel: 'balanced' };
    const config = { agents: [agent, outside], defaultAgent, defaultRoutes: [{ alias: agent.alias, model: agent.defaultModel! }], credentialsReady: readyCredentials };
    // Every runner of the pool's member is offline; an agent outside the pool is up and signed in.
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async candidate => candidate?.id === 'codex' }), 'ready');
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async () => false }), 'runtime_unavailable');
    assert.equal(await evaluateWorkerIntakeReadiness({ ...config, runtimeReady: async candidate => candidate?.id === 'codex', credentialsReady: async () => false }), 'agent_credentials_missing');
});

test('an agent is runnable when any runner it lists is ready, so a revoked or offline first runner does not block intake', async () => {
    const { anyListedRunnerReady } = await import('../src/workerIntakeReadiness.js');
    const runner = (id: string) => ({ id, kind: 'remote', settings: {}, enabled: true });
    const probed: string[] = [];
    const ready = (up: string[]) => async (id: string) => { probed.push(id); return up.includes(id); };

    // The first runner is offline (revoked, or a laptop asleep): the next one carries the agent.
    assert.equal(await anyListedRunnerReady([{ runner: runner('laptop') }, { runner: runner('server') }], ready(['server'])), true);
    assert.deepEqual(probed, ['laptop', 'server']);

    // Stops at the first ready runner; refused runners are not probed.
    probed.length = 0;
    assert.equal(await anyListedRunnerReady([
        { runner: runner('off'), refusal: 'Agent runner "off" is disabled' }, { runner: runner('a') }, { runner: runner('b') },
    ], ready(['a', 'b'])), true);
    assert.deepEqual(probed, ['a']);

    // None ready, or all refused: not runnable.
    assert.equal(await anyListedRunnerReady([{ runner: runner('a') }, { runner: runner('b') }], ready([])), false);
    assert.equal(await anyListedRunnerReady([{ runner: runner('a'), refusal: 'revoked' }], ready(['a'])), false);
    assert.equal(await anyListedRunnerReady([], ready(['a'])), false);
});
