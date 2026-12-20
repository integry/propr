import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Request, Response } from 'express';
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

test('a direct label delivery interrupted by an installation pause is rechecked once after retryAt', async t => {
    await redis.flushall();
    github.request.mock.resetCalls();
    github.paginate.mock.resetCalls();
    enqueue.mock.resetCalls();
    await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
    const { GitHubRateLimitError } = await import('../packages/core/src/auth/githubRateLimit.js');
    let now = Date.now();
    const retryAt = now + 30_000;
    t.mock.method(Date, 'now', () => now);
    const delivery = { repository, action: 'labeled', label, sender: issue.user, issue };
    await initializeWebhookHandler({
        redisClient: redis,
        issueProcessor: (detected, cid) => processDetectedIssue(detected, cid, redis),
        commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
    });
    github.request.mock.mockImplementationOnce(async () => { throw new GitHubRateLimitError(retryAt); });
    // Connect must withhold its ACK, not settle the delivery or bypass its billing and admission policy.
    await assert.rejects(processWebhookEvent(delivery, 'issues', 'relay', 'relay-1'), GitHubRateLimitError);
    assert.deepEqual(await readAgentIntakeSkips(redis, 'issue'), []);
    github.request.mock.mockImplementationOnce(async () => { throw new GitHubRateLimitError(retryAt); });
    // /webhook does not release the reserved delivery ID on a failure; secure the recovery before returning.
    const { handleWebhookRequest } = await import('../packages/api/webhookHandler.js');
    const body = Buffer.from(JSON.stringify(delivery));
    const webhookSecret = 'inert-test-secret';
    const request = { body, headers: { 'x-github-delivery': 'direct-1', 'x-github-event': 'issues',
        'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}` } } as unknown as Request;
    const codes: number[] = [];
    const response = { status(code: number) { codes.push(code); return this; }, send() {} } as unknown as Response;
    const post = () => handleWebhookRequest(request, response, {
        webhookSecret, correlationId: 'direct', redis: { set: async (key, value) => redis.getset(key, value) },
        processor: async (payload, _type, cid, id) => { await processWebhookEvent(payload, 'issues', cid, { directDeliveryId: id }); },
    });
    await post();
    await post();
    assert.deepEqual(codes, [200, 409]);
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);
    await recoverSkippedIssues(redis, true);
    assert.equal(github.paginate.mock.callCount(), 0);
    assert.equal(github.request.mock.callCount(), 2); // Only the original relay and direct deliveries.
    assert.equal(enqueue.mock.callCount(), 0);
    now = retryAt;
    await recoverSkippedIssues(redis); // A change to Connect mode must not consume this direct receipt.
    assert.equal(github.paginate.mock.callCount(), 0);
    await recoverSkippedIssues(redis, true);
    await recoverSkippedIssues(redis, true);
    assert.equal(enqueue.mock.callCount(), 1);
    assert.equal(github.paginate.mock.callCount(), 0);
    assert.equal((enqueue.mock.calls[0].arguments as unknown as [string, { userId: string }])[1].userId, String(issue.user.id));
    assert.deepEqual(await readAgentIntakeSkips(redis, 'issue'), []);
});

test('a deferred direct observation cannot start a replaced, withdrawn, denied or already-owned issue', async t => {
    const { GitHubRateLimitError } = await import('../packages/core/src/auth/githubRateLimit.js');
    const cases = ['closed', 'withdrawn', 'done', 'cancelled', 'waiting', 'different issue', 'changed actor', 'new application', 'same-second reapplication', 'unproven page boundary', 'configured label replaced', 'expired', 'duplicate job'] as const;
    for (const [index, condition] of cases.entries()) {
        await t.test(condition, async t => {
            await redis.flushall();
            await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
            enqueue.mock.resetCalls();
            const numbered = { ...issue, number: 300 + index, id: 800 + index };
            const delivery = { repository, action: 'labeled', label, sender: issue.user, issue: numbered };
            const failed = new GitHubRateLimitError(Date.now());
            const api = t.mock.method(github, 'request', async () => { throw failed; });
            await initializeWebhookHandler({
                redisClient: redis,
                issueProcessor: (detected, cid) => processDetectedIssue(detected, cid, redis),
                commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
            });
            await processWebhookEvent(delivery, 'issues', 'direct', { directDeliveryId: `direct-${index}` });
            assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);
            api.mock.restore();
            if (condition === 'configured label replaced') {
                await setPersistedConfig(db, 'primary_processing_labels', ['build']);
                await loadAllConfigs();
                t.after(async () => { await setPersistedConfig(db, 'primary_processing_labels', [label.name]); await loadAllConfigs(); });
            }
            const currentLabel = condition === 'configured label replaced' ? { name: 'build' } : label;
            const markers = condition === 'cancelled' || condition === 'waiting' || condition === 'done' ? [{ name: `AI-${condition}` }] : [];
            const current = { ...numbered, id: condition === 'different issue' ? numbered.id + 1000 : numbered.id,
                state: condition === 'closed' ? 'closed' : 'open', labels: condition === 'withdrawn' ? [] : [currentLabel, ...markers] };
            const paginate = t.mock.method(github, 'paginate', async () => [current]);
            const later = '2026-01-01T10:11:00Z';
            const actor = condition === 'changed actor' ? { login: 'other', id: 987 } : issue.user;
            const application = { id: 55, event: 'labeled', label: currentLabel, actor, created_at: condition === 'new application' ? later : issue.updated_at };
            const earlier = condition === 'same-second reapplication' ? [
                { ...application, id: 53 }, { ...application, id: 54, event: 'unlabeled' },
            ] : [];
            if (condition === 'same-second reapplication') {
                // Prime the normal cache with the older application and the same issue.updated_at.
                const before = t.mock.method(github, 'request', async () => ({ headers: {}, data: [earlier[0]] }));
                const { fetchIssuesForRepo } = await import('@propr/core');
                await fetchIssuesForRepo(github as never, repository.full_name, 'ordinary-poll');
                before.mock.restore();
                paginate.mock.resetCalls();
            }
            t.mock.method(github, 'request', async (route: string, input?: { page?: number }) => {
                assert.match(route, /^GET /);
                if (condition === 'unproven page boundary' && route.endsWith('/timeline')) {
                    if (input?.page === 1) return { headers: { link: '<https://api.example.test/x?page=3>; rel="last"' }, data: [] };
                    if (input?.page === 2) return { headers: {}, data: [] };
                }
                return route.endsWith('/timeline') ? { headers: {}, data: [...earlier, application, ...markers.map(marker => ({
                    ...application, id: 56, label: marker, created_at: later,
                }))] } : { data: current };
            });
            if (condition === 'expired') {
                const later = Date.now() + 31 * 86400_000;
                t.mock.method(Date, 'now', () => later);
                await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
            }
            if (condition === 'duplicate job') t.mock.method(queue, 'getJobs', async () => [{
                name: 'processGitHubIssue', data: { number: current.number, repoOwner: 'example', repoName: 'widgets' },
            }]);
            await recoverSkippedIssues(redis, true);
            assert.equal(enqueue.mock.callCount(), 0);
            assert.equal(paginate.mock.callCount(), 0);
            assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, condition === 'unproven page boundary' ? 1 : 0);
        });
    }
});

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
test('exact recovery uses adjacent timeline pages and fails closed at ties or holes', async t => {
    const cases = [
        { name: 'application on page two with known older page one', total: 2, applied: 2, outcome: 'queued', calls: [1, 2] },
        { name: 'same-second label change on page one', total: 2, applied: 2, tie: true, outcome: 'discarded', calls: [1, 2] },
        { name: 'application on page three with older page two', total: 3, applied: 3, outcome: 'queued', calls: [1, 3, 2] },
        { name: 'same-second comments extend over page two', total: 3, applied: 3, sameSecond: true, outcome: 'queued', calls: [1, 3, 2] },
        { name: 'missing preceding page', total: 3, applied: 3, hole: 2, outcome: 'retained', calls: [1, 3, 2] },
        { name: 'missing newer page', total: 3, applied: 2, hole: 3, outcome: 'retained', calls: [1, 3, 2] },
        { name: 'gap before the bounded recent window', total: 8, applied: 4, outcome: 'retained', calls: [1, 8, 7, 6, 5, 4] },
    ];
    for (const [index, fixture] of cases.entries()) await t.test(fixture.name, async t => {
        await redis.flushall();
        await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
        enqueue.mock.resetCalls();
        const target = { ...issue, id: 7001 + index, number: 171 + index };
        const { GitHubRateLimitError } = await import('../packages/core/src/auth/githubRateLimit.js');
        const fail = t.mock.method(github, 'request', async () => { throw new GitHubRateLimitError(Date.now()); });
        await initializeWebhookHandler({
            redisClient: redis, issueProcessor: (detected, cid) => processDetectedIssue(detected, cid, redis),
            commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
        });
        await processWebhookEvent({ repository, action: 'labeled', label, sender: target.user, issue: target },
            'issues', 'direct', { directDeliveryId: `fixture-page-boundary-${index}` });
        assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);
        fail.mock.restore();
        const paginate = t.mock.method(github, 'paginate', async () => assert.fail('Direct recovery enumerated repository issues'));
        const pageReads: number[] = [];
        t.mock.method(github, 'request', async (route: string, args?: { page?: number; issue_number?: number }) => {
            assert.equal(args?.issue_number, target.number);
            if (!route.endsWith('/timeline')) return { data: target };
            const page = args?.page ?? 1;
            pageReads.push(page);
            const headers = page === 1 ? { link: `<https://api.example.test/x?page=${fixture.total}>; rel="last"` } : {};
            const applied = { id: 900, event: 'labeled', label, actor: target.user, created_at: target.updated_at };
            if (page === fixture.hole) return { headers, data: [] };
            if (page === fixture.applied) return { headers, data: [applied] };
            const created_at = page > fixture.applied ? '2026-01-01T10:10:01Z' : (page === 2 && fixture.sameSecond ? target.updated_at : '2026-01-01T10:09:59Z');
            const comments = Array.from({ length: 100 }, (_, i) => ({ id: page * 100 + i, event: 'commented', created_at }));
            return { headers, data: fixture.tie && page === 1 ? [...comments.slice(1), { ...applied, event: 'unlabeled', id: 899 }] : comments };
        });
        await recoverSkippedIssues(redis, true);
        await recoverSkippedIssues(redis, true);
        assert.equal(paginate.mock.callCount(), 0);
        assert.deepEqual(pageReads, fixture.calls);
        assert.equal(enqueue.mock.callCount(), fixture.outcome === 'queued' ? 1 : 0);
        assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, fixture.outcome === 'retained' ? 1 : 0);
    });
});

test('direct recovery is capped per pass and lets untouched due work through an inconclusive batch', async t => {
    await redis.flushall();
    await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
    enqueue.mock.resetCalls();
    const { GitHubRateLimitError } = await import('../packages/core/src/auth/githubRateLimit.js');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const targets = Array.from({ length: 12 }, (_, i) => ({ ...issue, number: 501 + i, id: 900 + i }));
    const indexed = new Map(targets.map(target => [target.number, target]));
    const fail = t.mock.method(github, 'request', async () => { throw new GitHubRateLimitError(now); });
    await initializeWebhookHandler({
        redisClient: redis, issueProcessor: (detected, cid) => processDetectedIssue(detected, cid, redis),
        commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
    });
    for (const target of targets) {
        await processWebhookEvent({ repository, action: 'labeled', label, sender: target.user, issue: target },
            'issues', 'direct', { directDeliveryId: `fixture-backlog-${target.number}` });
        now += 1;
    }
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, targets.length);
    fail.mock.restore();
    const paginate = t.mock.method(github, 'paginate', async () => assert.fail('Direct recovery enumerated repository issues'));
    const issueReads: number[] = [];
    t.mock.method(github, 'request', async (route: string, params: { issue_number: number }) => {
        const target = indexed.get(params.issue_number);
        assert.ok(target);
        if (route.endsWith('/timeline')) return { headers: {}, data: target.number <= 505 ? []
            : [{ id: target.id, created_at: target.updated_at, label, event: 'labeled', actor: target.user }] };
        assert.equal(route, 'GET /repos/{owner}/{repo}/issues/{issue_number}');
        issueReads.push(target.number);
        return { data: target };
    });
    await recoverSkippedIssues(redis, true);
    assert.deepEqual(issueReads, [501, 502, 503, 504, 505]);
    assert.equal(enqueue.mock.callCount(), 0);
    await recoverSkippedIssues(redis, true);
    assert.deepEqual(issueReads.slice(5), [506, 507, 508, 509, 510]);
    assert.equal(enqueue.mock.callCount(), 5);
    await recoverSkippedIssues(redis, true);
    assert.deepEqual(issueReads.slice(10), [511, 512]);
    assert.equal(enqueue.mock.callCount(), 7);
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 5);
    assert.equal(paginate.mock.callCount(), 0);
    now += 60_000;
    await recoverSkippedIssues(redis, true);
    assert.deepEqual(issueReads.slice(12), [501, 502, 503, 504, 505]);
    assert.equal(enqueue.mock.callCount(), 7);
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 5);
});

test('direct recovery uses normalized live scope without dropping receipts when monitoring is unavailable', async t => {
    await redis.flushall();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
    enqueue.mock.resetCalls();
    const { getRepos, isMonitoredRepository, loadReposFromConfig, monitoredRepositoryFilter } = await import('@propr/core');
    const { GitHubRateLimitError } = await import('../packages/core/src/auth/githubRateLimit.js');
    const target = { ...issue, number: 181, id: 7081 };
    const configuredName = ` ${repository.full_name.toUpperCase()} `;
    const setScope = async (value: unknown) => {
        await setPersistedConfig(db, 'repos_to_monitor', value);
        await loadReposFromConfig();
    };
    const useMonitoredScope = () => setScope([{ name: configuredName, enabled: true }]);
    t.after(() => setScope([{ name: repository.full_name, enabled: true }]));
    await useMonitoredScope();
    assert.deepEqual(getRepos(), [configuredName]);
    assert.equal(isMonitoredRepository(repository.full_name), true);
    await initializeWebhookHandler({
        redisClient: redis, repositoryFilter: monitoredRepositoryFilter,
        issueProcessor: (detected, cid) => processDetectedIssue(detected, cid, redis),
        commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
    });
    const fail = t.mock.method(github, 'request', async () => { throw new GitHubRateLimitError(now); });
    const deliver = (targetIssue = target) => processWebhookEvent({ repository, action: 'labeled', label, sender: targetIssue.user, issue: targetIssue },
        'issues', 'direct', { directDeliveryId: `fixture-scope-${targetIssue.number}` });
    await deliver();
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);
    fail.mock.restore();
    const paginate = t.mock.method(github, 'paginate', async () => assert.fail('Direct recovery enumerated repository issues'));
    let pauseDuringRead = false;
    const read = t.mock.method(github, 'request', async (route: string, args: { owner: string; repo: string; issue_number: number }) => {
        assert.deepEqual([args.owner, args.repo, args.issue_number], ['example', 'widgets', target.number]);
        if (!route.endsWith('/timeline')) return { data: target };
        if (pauseDuringRead) await setScope({ unreadable: true });
        return { headers: {}, data: [{ id: 136, created_at: target.updated_at, label, event: 'labeled', actor: target.user }] };
    });

    for (const unavailable of [{ unreadable: true }, [{ name: configuredName, enabled: false }]]) {
        await setScope(unavailable);
        assert.equal(isMonitoredRepository(repository.full_name), false);
        await deliver({ ...target, number: target.number + 1, id: target.id + 1 });
        await recoverSkippedIssues(redis, true);
        assert.equal(read.mock.callCount(), 0);
        assert.equal(enqueue.mock.callCount(), 0);
        assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);
        now += 60_000;
        await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
    }

    await useMonitoredScope();
    pauseDuringRead = true;
    await recoverSkippedIssues(redis, true);
    assert.equal(read.mock.callCount(), 2);
    assert.equal(enqueue.mock.callCount(), 0);
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 1);

    now += 60_000;
    await publishAgentIntakeReadiness(redis, 'worker:test', 'ready');
    await useMonitoredScope();
    pauseDuringRead = false;
    await recoverSkippedIssues(redis, true);
    await recoverSkippedIssues(redis, true);
    assert.equal(read.mock.callCount(), 4);
    assert.equal(enqueue.mock.callCount(), 1);
    assert.equal((await readAgentIntakeSkips(redis, 'issue')).length, 0);
    assert.equal(paginate.mock.callCount(), 0);
});
