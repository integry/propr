import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { inspectIssueDispatchCutover } from '../src/queue/issueDispatchCutover.js';
import { assertCompatibleQueueLayout, checkApiQueueLayouts, deploymentQueueNames } from '../src/queue/queueCompatibility.js';

test('preflight names and the queues use the same deployment configuration after it loads', () => {
    assert.deepEqual(deploymentQueueNames({ GITHUB_ISSUE_QUEUE_NAME: 'review', INDEXING_QUEUE_NAME: 'search' }), {
        issue: 'review', indexing: 'search', imagePreparation: 'agent-image-preparation', runtimeBuild: 'agent-runtime-build',
    });
});

test('preflight checks every selected queue and page, including hashed/ambiguous repeat IDs', async () => {
    const ids = Array.from({ length: 129 }, (_, n) => String(n));
    const calls: string[] = [];
    const reader = {
        llen: async (key: string) => { calls.push(key); return 0; },
        zrange: async (key: string, start: number, end: number) => key === 'custom:b:repeat' ? ids.slice(start, end + 1) : [],
        hget: async (key: string, field: string) => field === 'ic' ? (key === 'custom:b:repeat:128' ? null : '1') : (field === 'every' ? '60000' : null),
        zscore: async () => null,
    };
    await assert.rejects(assertCompatibleQueueLayout(reader, ['a', 'b'], 'custom'), /b has an unverified repeat/);
    assert.deepEqual(calls, ['custom:a:paused', 'custom:b:paused']);
    await assert.rejects(assertCompatibleQueueLayout({ ...reader, llen: async () => { throw Error('Redis unavailable'); } }, ['a']), /unavailable/);
});

test('native paused jobs stay visible; an occupied v5 list blocks rather than resuming or dropping jobs', async t => {
    const host = process.env.REDIS_HOST || '127.0.0.1';
    const port = Number(process.env.REDIS_PORT || 6379);
    const redis = new Redis({ host, port, lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: null });
    redis.on('error', () => {});
    try { await redis.connect(); } catch (error) {
        redis.disconnect();
        if (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1') throw error;
        return t.skip('requires isolated Redis');
    }
    const prefix = 'propr-upgrade-' + randomUUID();
    const name = 'compat';
    const q = new Queue(name, { connection: redis, prefix });
    try {
        await q.pause();
        await q.add('issue', { n: 1 }, { jobId: 'earlier' });
        await q.add('issue', { n: 2 }, { jobId: 'later' });
        await assertCompatibleQueueLayout(redis, [name], prefix);
        assert.equal(await q.isPaused(), true);
        assert.equal(await q.getWaitingCount(), 2);
        // Persisted v5 layout: queue remains paused, populated list is named paused.
        const before = await redis.lrange(q.toKey('wait'), 0, -1);
        await redis.rename(q.toKey('wait'), q.toKey('paused'));
        await assert.rejects(assertCompatibleQueueLayout(redis, [name], prefix), /v5 paused entries/);
        assert.equal(await q.isPaused(), true);
        assert.equal((await inspectIssueDispatchCutover(q, { producersStopped: true, executionsReconciled: true })).state, 'not_quiesced');
        assert.deepEqual(await redis.lrange(q.toKey('paused'), 0, -1), before);
        // Explicit offline operation only, never performed by application startup.
        await q.resume(); await q.pause();
        await assertCompatibleQueueLayout(redis, [name], prefix);
        assert.equal(await q.isPaused(), true);
        assert.deepEqual(await redis.lrange(q.toKey('wait'), 0, -1), before);
        assert.equal((await q.getJob('earlier'))?.data.n, 1);
        assert.equal((await q.getJob('later'))?.data.n, 2);
        await q.upsertJobScheduler('has:many:colon:parts:123', { every: 60_000 });
        await assertCompatibleQueueLayout(redis, [name], prefix);
        const missing = await q.upsertJobScheduler('unknown-zone', { pattern: '0 9 * * *' });
        assert.ok(missing.id);
        await assert.rejects(assertCompatibleQueueLayout(redis, [name], prefix), /cron timezone/);
        await q.removeJobScheduler('unknown-zone');
        const interval = q.toKey('repeat:has:many:colon:parts:123');
        await redis.hdel(interval, 'every');
        await assert.rejects(assertCompatibleQueueLayout(redis, [name], prefix), /unverified repeat/);
        await redis.hset(interval, 'every', '60000');
        const cron = await q.upsertJobScheduler('cron', { pattern: '0 9 * * *', tz: 'Europe/Riga' });
        const nextKey = q.toKey(cron.id!);
        const opts = JSON.parse((await redis.hget(nextKey, 'opts'))!);
        await assertCompatibleQueueLayout(redis, [name], prefix);
        // v5 persisted this legacy flag on the generated job, not on its
        // scheduler hash. It overrode even an explicit non-UTC timezone.
        await redis.hset(nextKey, 'opts', JSON.stringify({ ...opts, repeat: { ...opts.repeat, utc: true } }));
        await assert.rejects(assertCompatibleQueueLayout(redis, [name], prefix), /cron timezone/);
        await redis.hdel(nextKey, 'opts');
        await assert.rejects(assertCompatibleQueueLayout(redis, [name], prefix), /cron timezone/);
        await q.upsertJobScheduler('cron', { pattern: '0 9 * * *', tz: 'UTC' });
        await assertCompatibleQueueLayout(redis, [name], prefix);
    } finally { try { await q.obliterate({ force: true }); } finally { await q.close(); redis.disconnect(); } }
});

test('a clean API Redis database cannot mask unconverted core queues, or vice versa', async t => {
    const host = process.env.REDIS_HOST || '127.0.0.1';
    const port = Number(process.env.REDIS_PORT || 6379);
    const opts = { host, port, lazyConnect: true, retryStrategy: () => null };
    const core = new Redis(opts), api = new Redis({ ...opts, db: 1 });
    core.on('error', () => {}); api.on('error', () => {});
    try { await Promise.all([core.connect(), api.connect()]); } catch (error) {
        core.disconnect(); api.disconnect();
        if (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1') throw error;
        return t.skip('requires isolated Redis with two logical databases');
    }
    const run = 'upgrade-split-' + randomUUID();
    const names = { issue: run + '-issue', indexing: run + '-index', runtimeBuild: run + '-build', imagePreparation: run + '-images' };
    const coreKey = 'bull:' + names.indexing + ':paused', apiKey = 'bull:' + names.runtimeBuild + ':paused';
    try {
        await core.rpush(coreKey, 'held');
        await assert.rejects(checkApiQueueLayouts(api, names), /index has v5 paused entries/);
        assert.equal(await api.exists(coreKey), 0);
        await core.del(coreKey);
        await api.rpush(apiKey, 'held');
        await assert.rejects(checkApiQueueLayouts(api, names), /build has v5 paused entries/);
        assert.equal(await core.exists(apiKey), 0);
        await api.del(apiKey);
        await checkApiQueueLayouts(api, names);
    } finally { try { await Promise.all([core.del(coreKey), api.del(apiKey)]); } finally { core.disconnect(); api.disconnect(); } }
});
