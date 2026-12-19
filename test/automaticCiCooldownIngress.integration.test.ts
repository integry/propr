import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock, test, type TestContext } from 'node:test';
import { Redis } from 'ioredis';
import {
    automaticCiCooldownReceiptKey, createAutomaticCiCooldownIngress, publishAutomaticCiCooldownIngress,
} from '../packages/core/src/webhook/automaticCiCooldownIngress.js';
import { AutomaticCiCooldownSpool } from '../packages/core/src/webhook/automaticCiCooldownSpool.js';
import { classifyAutomaticCiReport } from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';

const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

async function fixture(t: TestContext) {
    const port = process.env.PROPR_TEST_AUTO_CI_REDIS_PORT ?? process.env.REDIS_PORT;
    const host = process.env.PROPR_TEST_AUTO_CI_REDIS_PORT ? '127.0.0.1' : process.env.REDIS_HOST ?? '127.0.0.1';
    const redis = new Redis({
        host, port: Number(port ?? 6379), connectTimeout: 250, enableReadyCheck: false, lazyConnect: true,
        retryStrategy: () => null, maxRetriesPerRequest: 1,
    });
    redis.on('error', () => {});
    const cleanupKeys = new Set<string>();
    const name = `test-${randomUUID()}`;
    const prefix = `test:ci-ingress:${name}:`;
    t.after(async () => {
        try {
            if (redis.status === 'ready') {
                const keys = await redis.keys(prefix + '*');
                if (keys.length || cleanupKeys.size) await redis.del(...keys, ...cleanupKeys);
            }
        } finally { redis.disconnect(); }
    });
    await redis.connect();
    const [secs, micros] = (await redis.time()).map(Number);
    const now = secs * 1000 + Math.floor(micros / 1000);
    const scope = {
        repoOwner: name, repoName: 'Sample', pullRequestNumber: 23, branchName: 'candidate',
        llm: 'codex-fixture', reasoningLevel: 'high', generation: 'generation-1',
    };
    const schedule = { primaryJobId: 'original-1', fallbackJobId: 'fallback-1', wakeAt: now + 8000 };
    const delayedKey = prefix + 'delayed';
    const proof = { delayedKey, primaryScore: String(schedule.wakeAt * 4096), fallbackScore: String(schedule.wakeAt * 4096 + 1) };
    await redis.zadd(delayedKey, proof.primaryScore, schedule.primaryJobId, proof.fallbackScore, schedule.fallbackJobId);
    // Capture only keys this disposable fixture actually uses.
    const trackedRedis = {
        get: (key: string) => { cleanupKeys.add(key); return redis.get(key); },
        eval: (script: string, count: number, ...args: Array<string | number>) => {
            if (typeof args[0] === 'string') cleanupKeys.add(args[0]);
            return redis.eval(script, count, ...args);
        },
    };
    const spool = new AutomaticCiCooldownSpool(redis, prefix);
    const publish = () => publishAutomaticCiCooldownIngress(trackedRedis, spool, scope, schedule, proof, HEAD);
    const githubScope = { owner: scope.repoOwner, repo: scope.repoName, prNumber: scope.pullRequestNumber };
    const comment = (id: number, head = HEAD, detail = 'test row') => {
        const original = {
            id, user: { login: 'propr-fixture[bot]', id: 33, type: 'Bot' },
            issue_url: `https://api.github.com/repos/${githubScope.owner}/${githubScope.repo}/issues/${githubScope.prNumber}`,
            body: [
                'CI failed: fixtures', '', 'Please investigate and fix this CI failure.', '', detail, '',
                '<!-- propr:ci-failure-followup key="' + 'e'.repeat(64) + '" -->',
                '<!-- propr:ci-failure-head sha="' + head + '" -->',
            ].join('\n'),
            updated_at: '2026-01-03T03:02:01Z',
        };
        const evidence = classifyAutomaticCiReport(githubScope, original, {
            eventType: 'issue_comment', hasExplicitCommand: false, hasExplicitModel: false,
        }, new Set([original.user.login]));
        assert.ok(evidence, 'fixture should represent an authenticated app report');
        cleanupKeys.add(automaticCiCooldownReceiptKey(evidence));
        return evidence;
    };
    const prDetails = (headSha = HEAD, branch = scope.branchName) => ({
        id: 777, number: scope.pullRequestNumber, state: 'open',
        head: { sha: headSha, ref: branch, repo: { id: 33 } },
        base: { sha: BASE, ref: 'main', repo: { id: 33, full_name: scope.repoOwner + '/' + scope.repoName } },
    });
    const github = (headSha = HEAD, branch = scope.branchName) => ({ request: mock.fn(async (route: string) => {
        assert.equal(route, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
        return { data: prDetails(headSha, branch) };
    }) });
    return { redis, trackedRedis, spool, scope, schedule, proof, publish, comment, github, prDetails, prefix };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function withRedis(name: string, testFixture: (f: Fixture) => Promise<void>) {
    test(name, { timeout: 5000 }, async t => {
        let f: Fixture;
        try { f = await fixture(t); }
        catch (error) {
            if (process.env.PROPR_TEST_AUTO_CI_REDIS_PORT || process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1'
                || (error as Error).message !== 'Connection is closed.') throw error;
            t.skip('Redis is not available for Lua integration testing');
            return;
        }
        await testFixture(f);
    });
}

withRedis('accepts only after both exact delayed owners are advertised, storing a compact report without logs', async f => {
    const evidence = f.comment(1, HEAD, 'fixture log line\n'.repeat(3000));
    const github = f.github();
    const verifyWake = mock.fn(async () => f.proof);
    const appendGuarded = mock.fn(f.spool.appendGuarded.bind(f.spool));
    const collect = createAutomaticCiCooldownIngress({ redis: f.trackedRedis, spool: { appendGuarded }, getGithub: async () => github, verifyWake });
    assert.equal(await collect({ route: f.scope, evidence }), false);
    assert.equal(verifyWake.mock.callCount(), 0);
    assert.equal(github.request.mock.callCount(), 0);
    assert.equal(await f.publish(), true);
    for (const route of [
        { ...f.scope, branchName: 'other' }, { ...f.scope, reasoningLevel: 'medium' }, { ...f.scope, llm: 'other' },
        { ...f.scope, pullRequestNumber: f.scope.pullRequestNumber + 1 }, { ...f.scope, repoName: 'different' },
    ]) assert.equal(await collect({ route, evidence }), false);
    assert.equal(verifyWake.mock.callCount(), 0);
    assert.equal(await collect({ route: f.scope, evidence }), true);
    const [, stored] = appendGuarded.mock.calls[0].arguments;
    assert.deepEqual(JSON.parse(stored.payload), { evidence, headSha: HEAD });
    assert.equal(stored.revision, evidence.updatedAt);
    const receipt = automaticCiCooldownReceiptKey(evidence);
    assert.equal(await f.redis.get(receipt), f.scope.generation);
    const candidates = await f.redis.keys(f.prefix + '*');
    const [storage] = candidates.filter(key => key !== f.proof.delayedKey);
    assert.ok(storage, 'durable spool exists');
    const horizon = await f.redis.pexpiretime(receipt);
    assert.equal(await f.redis.pexpiretime(storage), horizon);
    assert.ok(horizon > f.schedule.wakeAt + 3_600_000, 'accepted reports survive a busy PR beyond wake plus an hour');
});

withRedis('rejects new head, stale report, or branch changes without swallowing ordinary intake', async f => {
    assert.equal(await f.publish(), true);
    for (const [incomingHead, liveHead, liveRef] of [
        [NEW_HEAD, NEW_HEAD, f.scope.branchName], [HEAD, NEW_HEAD, f.scope.branchName], [HEAD, HEAD, 'other'],
    ]) {
        const evidence = f.comment(1, incomingHead);
        const collect = createAutomaticCiCooldownIngress({
            redis: f.trackedRedis, spool: f.spool, getGithub: async () => f.github(liveHead, liveRef), verifyWake: async () => f.proof,
        });
        assert.equal(await collect({ route: f.scope, evidence }), false);
        assert.equal(await f.redis.get(automaticCiCooldownReceiptKey(evidence)), null);
    }
});

withRedis('rejects lost/superseded fallback during advertisement and if it changes between proof and append', async f => {
    await f.redis.zrem(f.proof.delayedKey, f.schedule.fallbackJobId);
    assert.equal(await f.publish(), false);
    const key = f.spool.generationKey(f.scope);
    assert.equal(await f.redis.exists(key), 1);
    assert.deepEqual(await f.redis.hmget(key, 'publishedHead', 'publishedIndex'), [null, null]);
    await f.redis.zadd(f.proof.delayedKey, f.proof.fallbackScore, f.schedule.fallbackJobId);
    assert.equal(await f.publish(), true);
    assert.equal(await f.redis.hget(key, 'publishedHead'), HEAD);
    assert.deepEqual(JSON.parse((await f.redis.hget(key, 'publishedIndex'))!), { ...f.schedule, generation: f.scope.generation, headSha: HEAD });
    assert.equal(await f.publish(), true);
    const evidence = f.comment(2);
    const collect = createAutomaticCiCooldownIngress({
        redis: f.trackedRedis, spool: f.spool, verifyWake: async () => f.proof,
        getGithub: async () => ({ request: async () => {
            await f.redis.zadd(f.proof.delayedKey, Number(f.proof.fallbackScore) + 10, f.schedule.fallbackJobId);
            return { data: f.prDetails() };
        } }),
    });
    assert.equal(await collect({ route: f.scope, evidence }), false);
    assert.equal(await f.redis.get(automaticCiCooldownReceiptKey(evidence)), null);
});

withRedis('after a lost acknowledgement dispatches no second job for the exact revision even when fallback no longer exists', async f => {
    assert.equal(await f.publish(), true);
    const evidence = f.comment(3);
    const collect = createAutomaticCiCooldownIngress({
        redis: f.trackedRedis, verifyWake: async () => f.proof, getGithub: async () => f.github(),
        spool: { appendGuarded: async (...args) => {
            const result = await f.spool.appendGuarded(...args);
            assert.equal(result.status, 'stored');
            throw new Error('simulated lost Redis reply');
        } },
    });
    await assert.rejects(collect({ route: f.scope, evidence }), /lost Redis reply/);
    await f.redis.zrem(f.proof.delayedKey, f.schedule.fallbackJobId);
    const replay = createAutomaticCiCooldownIngress({
        redis: f.trackedRedis, spool: f.spool, verifyWake: async () => undefined,
        getGithub: async () => { throw new Error('replay should not need a GitHub read'); },
    });
    assert.equal(await replay({ route: { ...f.scope, branchName: 'new-branch' }, evidence }), true);
    assert.equal(await replay({ route: f.scope, evidence: f.comment(3, HEAD, 'edited body') }), false);
});
