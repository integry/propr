import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Octokit } from '@octokit/core';
import { createGitHubRateMonitor, getGitHubPollingRetryAt, getInstallationRateMonitor, GitHubRateLimitError, readGitHubRateBudgets, withGitHubCaller } from '../src/auth/githubRateLimit.js';
import { withRetry } from '../src/utils/retryHandler.js';

test('GitHub rate-limit errors stop retries and block Octokit until the header deadline', async t => {
    const now = 1_800_000_000_000;
    const resetAt = now + 90_000;
    t.mock.timers.enable({ apis: ['Date'], now });
    const fetch = t.mock.fn(async () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: {
            'content-type': 'application/json',
            'x-ratelimit-resource': 'core',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetAt / 1000),
        },
    }));
    const monitor = createGitHubRateMonitor('123', fetch);
    const snapshots = new Map<string, string>();
    monitor.setStorage(async key => snapshots.get(key) ?? null, async (key, value) => snapshots.set(key, value));
    const github = new Octokit({ auth: 'ghs_test', request: { fetch: monitor.fetch } });
    monitor.attach(github);
    const request = () => github.request('GET /installation');
    const operation = t.mock.fn(request);
    const assertDeferred = (error: unknown) => error instanceof GitHubRateLimitError && error.retryAt === resetAt;

    await assert.rejects(withRetry(operation, { maxAttempts: 6, baseDelay: 1 }), assertDeferred);
    assert.equal(operation.mock.callCount(), 1);
    t.mock.timers.tick(89_999);
    await assert.rejects(request(), assertDeferred);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await readGitHubRateBudgets(async key => snapshots.get(key) ?? null, '123'), [
        { resource: 'core', remaining: 0, limit: 5000, resetAt },
    ]);

    t.mock.timers.tick(1);
    fetch.mock.mockImplementation(async () => Response.json({ id: 123 }));
    assert.deepEqual((await request()).data, { id: 123 });
    assert.equal(fetch.mock.callCount(), 2);
});

test('a low budget reserves requests for urgent work', async t => {
    const resetAt = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
    const fetch = t.mock.fn(async () => Response.json({}, { headers: {
        'x-ratelimit-resource': 'core',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '499',
        'x-ratelimit-reset': String(resetAt / 1000),
    } }));
    const monitor = createGitHubRateMonitor('123', fetch);
    const github = new Octokit({ auth: 'ghs_test', request: { fetch: monitor.fetch } });
    monitor.attach(github);
    await github.request('GET /installation');

    for (const caller of ['merge_conflict_sweep', 'pr_status_block', 'label_sync'] as const) {
        await assert.rejects(withGitHubCaller(caller, () => github.request('GET /installation'), true), GitHubRateLimitError);
    }
    await withGitHubCaller('pr_head', () => github.request('GET /installation'));
    assert.equal(fetch.mock.callCount(), 2);
});

test('a GraphQL primary rate limit pauses GraphQL while REST remains available', async t => {
    const now = 1_800_000_000_000;
    const resetAt = now + 60_000;
    t.mock.timers.enable({ apis: ['Date'], now });
    const fetch = t.mock.fn(async (url: string | URL | Request) => String(url).endsWith('/graphql')
        ? Response.json({ errors: [{ type: 'RATE_LIMITED' }] }, { headers: {
            'x-ratelimit-resource': 'graphql',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-reset': String(resetAt / 1000),
        } })
        : Response.json({ id: 123 }));
    const monitor = createGitHubRateMonitor('123', fetch);
    const github = new Octokit({ auth: 'ghs_test', request: { fetch: monitor.fetch } });
    monitor.attach(github);

    const graph = () => github.graphql('query { viewer { login } }');
    for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(graph(), error => error instanceof GitHubRateLimitError && error.retryAt === resetAt);
    }
    assert.deepEqual((await github.request('GET /installation')).data, { id: 123 });
    assert.equal(fetch.mock.callCount(), 2);
});

test('daemon polling honors a shared REST cooldown but ignores GraphQL-only exhaustion', async t => {
    const now = 1_800_000_000_000;
    t.mock.timers.enable({ apis: ['Date'], now });
    const window = (resource: 'graphql' | 'core', resetAt: number) =>
        JSON.stringify({ budget: { resource, remaining: 0, limit: 5000, resetAt } });
    const monitor = getInstallationRateMonitor('polling-test');
    const github = new Octokit({ auth: 'ghs_test', request: {
        fetch: async () => Response.json({ id: 123 }),
    } });
    monitor.attach(github);
    const windows = new Map<string, string>([
        ['system:github-rate-budget:polling-test:graphql', window('graphql', now + 60_000)],
    ]);
    monitor.setStorage(async key => windows.get(key) ?? null, async () => {});
    await github.request('GET /installation');
    assert.equal(getGitHubPollingRetryAt(), 0);

    const resetAt = now + 30_000;
    windows.set('system:github-rate-budget:polling-test:core', window('core', resetAt));
    t.mock.timers.tick(15_001);
    await assert.rejects(github.request('GET /installation'), GitHubRateLimitError);
    assert.equal(getGitHubPollingRetryAt(), resetAt);
    t.mock.timers.tick(resetAt - Date.now());
    await github.request('GET /installation');
    assert.ok(getGitHubPollingRetryAt() <= Date.now());
});
