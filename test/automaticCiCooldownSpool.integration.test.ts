import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import {
    AutomaticCiCooldownSpool, type AutomaticCiSpoolLease,
} from '../packages/core/src/webhook/automaticCiCooldownSpool.js';
import { AUTOMATIC_CI_WAKE_SLACK_MS, MAX_AUTOMATIC_CI_COOLDOWN_MS } from '../packages/core/src/webhook/automaticCiCooldownPolicy.js';
import { automaticCiFixtureRedisPort } from './helpers/automaticCiFixtureRedis.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(t: TestContext, wakeIn = 250) {
    const port = process.env.PROPR_TEST_AUTO_CI_REDIS_PORT ?? process.env.REDIS_PORT;
    const host = process.env.PROPR_TEST_AUTO_CI_REDIS_PORT ? '127.0.0.1' : process.env.REDIS_HOST ?? '127.0.0.1';
    const connections: Redis[] = [];
    let cleanup = async () => {};
    t.after(async () => {
        try {
            await cleanup();
        } finally {
            for (const db of connections) db.disconnect();
        }
    });
    const connect = async () => {
        const db = new Redis({
            host, port: Number(port ?? 6379), connectTimeout: 250, enableReadyCheck: false,
            lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 1,
        });
        db.on('error', () => {});
        connections.push(db);
        await db.connect();
        return db;
    };
    const redis = await connect();
    const id = randomUUID();
    const prefix = `test:ci-spool:${id}:`;
    const spool = new AutomaticCiCooldownSpool(redis, prefix);
    const scope = {
        repoOwner: `test-${id}`, repoName: 'Synthetic', pullRequestNumber: 14,
        branchName: 'fixture', llm: 'default', reasoningLevel: 'medium', generation: 'generation-a',
    };
    // These runs represent a continuation: actual PR 14 uses source PR 10's lock.
    const lockKey = `lock:pr:${scope.repoOwner}:${scope.repoName}:10`;
    const primary = { jobId: 'original-17', lockKey, lockToken: 'attempt:primary' };
    const fallback = { jobId: 'ci-spool-wake-17', lockKey, lockToken: 'attempt:fallback' };
    const [seconds, micros] = (await redis.time()).map(Number);
    const now = seconds * 1000 + Math.floor(micros / 1000);
    const schedule = { wakeAt: now + wakeIn, primaryJobId: primary.jobId, fallbackJobId: fallback.jobId };
    const wake = async (when = schedule.wakeAt) => {
        const [seconds, micros] = (await redis.time()).map(Number);
        await sleep(Math.max(0, when - (seconds * 1000 + Math.floor(micros / 1000))) + 10);
    };
    const acquire = (lease: AutomaticCiSpoolLease) => redis.set(lease.lockKey, lease.lockToken, 'EX', 5);
    cleanup = async () => {
        if (redis.status === 'ready') {
            const keys = await redis.keys(`${prefix}*`);
            await redis.del(lockKey, ...keys);
        }
    };
    return { redis, spool, scope, schedule, primary, fallback, wake, acquire, prefix, connect };
}

function withFixture(name: string, run: (f: Fixture) => Promise<void>, wakeIn?: number) {
    test(name, { timeout: 5000 }, async t => {
        let f: Fixture;
        try {
            f = await fixture(t, wakeIn);
        } catch (error) {
            if (process.env.PROPR_TEST_AUTO_CI_REDIS_PORT
                || (error as Error).message !== 'Connection is closed.') throw error;
            t.skip('Redis is not available for Lua integration testing');
            return;
        }
        await run(f);
    });
}

const takeFallback = { primaryState: 'primary-unavailable' } as const;

const comment = (id: number, revision = 1, payload = `Report ${id} rev ${revision}`) => ({ id, revision, payload });

withFixture('deduplicates revisions and isolates actual PR, branch, route and collector generation', async f => {
    const { spool, scope, schedule, fallback } = f;
    assert.deepEqual(await spool.open(scope, schedule), { status: 'created' });
    assert.deepEqual(await spool.open({ ...scope, repoName: 'synthetic' }, schedule), { status: 'duplicate' });
    assert.deepEqual(await spool.open(scope, { ...schedule, primaryJobId: 'changed-job' }), { status: 'conflict' });
    assert.equal((await spool.append(scope, comment(1))).status, 'stored');
    assert.equal((await spool.append(scope, comment(1))).status, 'duplicate');
    assert.equal((await spool.append(scope, comment(1, 1, 'different'))).status, 'conflict');
    assert.equal((await spool.append(scope, comment(1, 2))).status, 'stored');
    assert.equal((await spool.append(scope, comment(1))).status, 'superseded');
    for (const other of [
        { pullRequestNumber: 10 }, { generation: 'generation-b' }, { branchName: 'other' },
        { reasoningLevel: 'high' }, { llm: 'other' }, { repoName: 'different' },
    ]) assert.equal((await spool.append({ ...scope, ...other }, comment(2))).status, 'missing');

    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback, takeFallback), { status: 'not-ready' });
    await f.wake();
    assert.equal((await spool.append(scope, comment(4))).status, 'closed');
    const claim = await spool.claim(scope, fallback, takeFallback);
    assert.equal(claim.status, 'claimed');
    if (claim.status !== 'claimed') throw new Error('Expected claimed');
    assert.deepEqual(await spool.seal(scope, fallback, claim), { status: 'sealed' });
    assert.deepEqual(await spool.readHandoff(scope, fallback), { status: 'sealed', comments: [comment(1, 2)] });
    assert.equal((await spool.append(scope, comment(1, 2))).status, 'duplicate');
});

withFixture('primary death before seal preserves data; a changed PR lock fences it and only one destination can read', async f => {
    const { spool, scope, primary, fallback } = f;
    await spool.open(scope, f.schedule);
    await spool.append(scope, comment(1));
    await spool.append(scope, comment(2));
    await f.wake();
    await f.acquire(primary);
    const stale = await spool.claim(scope, primary, { leaseMs: 50 });
    if (stale.status !== 'claimed') throw new Error('Expected claimed');
    assert.equal((await spool.readHandoff(scope, primary)).status, 'not-ready');
    // Simulate process death before a durable acknowledgement.
    await f.acquire(fallback);
    const afterRestart = new AutomaticCiCooldownSpool(await f.connect(), f.prefix);
    assert.equal((await afterRestart.seal(scope, primary, stale)).status, 'lease-lost');
    await sleep(60);
    const recovered = await afterRestart.claim(scope, fallback, takeFallback);
    if (recovered.status !== 'claimed') throw new Error('Expected recovered claim');
    assert.ok(recovered.fence > stale.fence);
    assert.equal((await afterRestart.seal(scope, fallback, stale)).status, 'fenced');
    assert.equal((await afterRestart.seal(scope, fallback, recovered)).status, 'sealed');
    assert.deepEqual(await afterRestart.readHandoff(scope, fallback), { status: 'sealed', comments: [comment(1), comment(2)] });

    // Lost reply after seal must not select a second destination or repeat the transfer.
    const afterLostReply = new AutomaticCiCooldownSpool(await f.connect(), f.prefix);
    await f.acquire(primary);
    assert.deepEqual(await afterLostReply.claim(scope, primary), { status: 'sealed', executionJobId: fallback.jobId });
    assert.equal((await afterLostReply.readHandoff(scope, primary)).status, 'wrong-owner');
    await f.acquire(fallback);
    assert.deepEqual(await afterLostReply.claim(scope, fallback), { status: 'sealed', executionJobId: fallback.jobId });
    assert.deepEqual(await afterLostReply.readHandoff(scope, fallback), { status: 'sealed', comments: [comment(1), comment(2)] });
});

withFixture('cancelling the original owner releases its exact fence; per-ID withdrawal preserves siblings after transfer', async f => {
    const { spool, scope, primary, fallback } = f;
    await spool.open(scope, f.schedule);
    await spool.append(scope, comment(1, 2));
    await spool.append(scope, comment(2));
    await spool.append(scope, comment(3));
    // Out-of-order delete of the previous revision must not affect the current one.
    assert.equal((await spool.withdraw(scope, 1, 1)).status, 'superseded');
    assert.equal((await spool.withdraw(scope, 4, 1)).status, 'withdrawn');
    assert.equal((await spool.append(scope, comment(4))).status, 'superseded');

    await f.wake();
    await f.acquire(primary);
    const initial = await spool.claim(scope, primary);
    if (initial.status !== 'claimed') throw new Error('Expected claimed');
    assert.equal((await spool.release(scope, primary, initial.fence)).status, 'released');
    assert.equal((await spool.seal(scope, primary, initial)).status, 'fenced');
    await f.acquire(fallback);
    const alternate = await spool.claim(scope, fallback, takeFallback);
    if (alternate.status !== 'claimed') throw new Error('Expected fallback ownership');
    assert.equal((await spool.withdraw(scope, 2, 1)).status, 'withdrawn');
    assert.equal((await spool.seal(scope, fallback, alternate)).status, 'changed');
    const refreshed = await spool.claim(scope, fallback, takeFallback);
    if (refreshed.status !== 'claimed') throw new Error('Expected refreshed version');
    assert.equal(refreshed.fence, alternate.fence);
    assert.equal((await spool.seal(scope, fallback, refreshed)).status, 'sealed');

    assert.equal((await spool.withdraw(scope, 3, 1)).status, 'withdrawn');
    assert.equal((await spool.append(scope, comment(3))).status, 'superseded');
    assert.deepEqual(await spool.readHandoff(scope, fallback), { status: 'sealed', comments: [comment(1, 2)] });
    assert.equal((await spool.withdraw(scope, 1, 1)).status, 'superseded');
    assert.deepEqual(await spool.readHandoff(scope, fallback), { status: 'sealed', comments: [comment(1, 2)] });

    // The executing destination now durably records its own cancellation.
    await f.acquire(primary);
    assert.equal((await spool.settleHandoff(scope, primary)).status, 'wrong-owner');
    await f.acquire(fallback);
    assert.equal((await spool.settleHandoff(scope, fallback)).status, 'terminal');
    assert.equal((await spool.settleHandoff(scope, fallback)).status, 'terminal');
    await f.acquire(primary);
    assert.deepEqual(await spool.claim(scope, primary), { status: 'terminal', executionJobId: fallback.jobId });
    await f.acquire(fallback);
    assert.equal((await spool.readHandoff(scope, fallback)).status, 'terminal');
    assert.equal((await spool.append(scope, comment(1, 2))).status, 'superseded');
});

withFixture('bounded payload/count, no shortening/revival, and an extension prevents the early fallback waking', async f => {
    const { redis, spool, scope, schedule, fallback } = f;
    assert.equal((await spool.open(scope, { ...schedule, wakeAt: schedule.wakeAt + MAX_AUTOMATIC_CI_COOLDOWN_MS })).status, 'closed');
    await spool.open(scope, schedule);
    const [key] = await redis.keys(f.prefix + '*');
    const expiry = await redis.pexpiretime(key);
    assert.equal((await spool.append(scope, comment(1, 1, '😀'.repeat(4097)))).status, 'full');
    for (let id = 1; id <= 32; id++) assert.equal((await spool.append(scope, comment(id))).status, 'stored');
    assert.equal((await spool.withdraw(scope, 32, 1)).status, 'withdrawn');
    assert.equal((await spool.append(scope, comment(33))).status, 'full');
    assert.equal((await spool.withdraw(scope, 256, 1)).status, 'full');
    assert.equal(await redis.pexpiretime(key), expiry);

    const later = { ...schedule, wakeAt: schedule.wakeAt + 250 };
    assert.equal((await spool.extend(scope, later)).status, 'extended');
    assert.equal(await redis.pexpiretime(key), expiry + 250);
    assert.equal((await spool.open(scope, schedule)).status, 'conflict');
    assert.equal((await spool.extend(scope, schedule)).status, 'closed');
    await f.wake();
    await f.acquire(fallback);
    assert.equal((await spool.claim(scope, fallback, takeFallback)).status, 'not-ready');
    await f.wake(later.wakeAt);
    const grant = await spool.claim(scope, fallback, takeFallback);
    if (grant.status !== 'claimed') throw new Error('Expected claimed at extended wake');
    assert.equal((await spool.seal(scope, fallback, grant)).status, 'sealed');
    assert.equal((await spool.extend(scope, { ...later, wakeAt: later.wakeAt + 250 })).status, 'closed');

    // Force the key through real Redis expiry without waiting an hour of slack.
    await redis.pexpireat(key, later.wakeAt - 1);
    assert.equal((await spool.append(scope, comment(2))).status, 'missing');
    assert.equal((await spool.readHandoff(scope, fallback)).status, 'missing');
    assert.equal((await spool.open(scope, later)).status, 'closed');
}, 1_000);

withFixture('primary and overlay share one execution; fallback waits, then cannot run or settle a sealed primary batch', async f => {
    const { spool, scope, primary, fallback } = f;
    await spool.open(scope, f.schedule);
    await spool.append(scope, comment(39));
    await f.wake();
    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback), { status: 'primary-pending' });
    await f.acquire(primary);
    const grant = await spool.claim(scope, primary);
    if (grant.status !== 'claimed') throw new Error('Expected primary claim');
    assert.equal((await spool.seal(scope, primary, grant)).status, 'sealed');
    assert.deepEqual(await spool.readHandoff(scope, primary), { status: 'sealed', comments: [comment(39)] });

    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback, takeFallback), { status: 'sealed', executionJobId: primary.jobId });
    assert.equal((await spool.readHandoff(scope, fallback)).status, 'wrong-owner');
    assert.equal((await spool.settleHandoff(scope, fallback)).status, 'wrong-owner');
    const retry = { ...primary, lockToken: 'attempt:primary-retried' };
    await f.acquire(retry);
    assert.deepEqual(await spool.claim(scope, retry), { status: 'sealed', executionJobId: primary.jobId });
    assert.deepEqual(await spool.readHandoff(scope, retry), { status: 'sealed', comments: [comment(39)] });
    assert.equal((await spool.settleHandoff(scope, retry)).status, 'terminal');
    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback, takeFallback), { status: 'terminal', executionJobId: primary.jobId });
    assert.equal((await spool.readHandoff(scope, fallback)).status, 'wrong-owner');
});

withFixture('guarded append compares both exact delayed scores and active generation atomically', async f => {
    const { spool, scope, schedule, redis, prefix } = f;
    await spool.open(scope, schedule);
    const indexKey = prefix + 'index';
    const delayedKey = prefix + 'delayed';
    const guard = {
        indexKey, expectedIndexValue: 'generation-a', delayedKey, primaryJobId: schedule.primaryJobId,
        primaryScore: String(schedule.wakeAt * 4096), fallbackJobId: schedule.fallbackJobId,
        fallbackScore: String(schedule.wakeAt * 4096 + 1), receiptKey: prefix + 'accepted:1',
    };
    await redis.set(indexKey, 'generation-a');
    await redis.zadd(delayedKey, guard.primaryScore, guard.primaryJobId, guard.fallbackScore, guard.fallbackJobId);
    assert.equal((await spool.appendGuarded(scope, comment(1), guard)).status, 'changed', 'an index alone is not proof of publication');
    assert.equal(await redis.exists(guard.receiptKey), 0);
    // Stand in for the advertisement transaction in this direct spool guard fixture.
    await redis.hset(spool.generationKey(scope), 'publishedIndex', guard.expectedIndexValue);
    assert.equal((await spool.appendGuarded(scope, comment(1), guard)).status, 'stored');
    assert.equal(await redis.get(guard.receiptKey), scope.generation);
    await redis.zrem(delayedKey, guard.fallbackJobId);
    assert.equal((await spool.appendGuarded(scope, comment(2), { ...guard, receiptKey: prefix + 'accepted:2' })).status, 'changed');
    assert.equal(await redis.exists(prefix + 'accepted:2'), 0);
    await redis.zadd(delayedKey, guard.fallbackScore, guard.fallbackJobId);
    await redis.set(indexKey, 'replacement-generation');
    assert.equal((await spool.appendGuarded(scope, comment(3), { ...guard, receiptKey: prefix + 'accepted:3' })).status, 'changed');
    await f.wake();
    await f.acquire(f.primary);
    const claimed = await spool.claim(scope, f.primary);
    if (claimed.status !== 'claimed') throw new Error('Expected claimed');
    await spool.seal(scope, f.primary, claimed);
    assert.deepEqual(await spool.readHandoff(scope, f.primary), { status: 'sealed', comments: [comment(1)] });
    await spool.settleHandoff(scope, f.primary);
    assert.equal((await spool.appendGuarded(scope, comment(1), guard)).status, 'duplicate');
    assert.equal(await redis.get(guard.receiptKey), scope.generation);
});

withFixture('explicit Stop of the original suppresses all pre-seal automatic work without admitting a second job', async f => {
    const { spool, scope, schedule, primary, fallback } = f;
    await spool.open(scope, schedule);
    await spool.append(scope, comment(1));
    await spool.append(scope, comment(2));
    await f.wake();
    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback, { primaryState: 'primary-stopped' }),
        { status: 'terminal', executionJobId: primary.jobId });
    assert.equal((await spool.readHandoff(scope, fallback)).status, 'wrong-owner');
    // A surviving or retried primary cannot revive the superseded generation.
    await f.acquire(primary);
    assert.equal((await spool.readHandoff(scope, primary)).status, 'terminal');
    assert.equal((await spool.append(scope, comment(1))).status, 'superseded');
    assert.equal((await spool.append(scope, comment(3))).status, 'closed');
});

withFixture('a later provider quota keeps the exact sealed batch through fresh locks and wakes', async f => {
    const { spool, scope, schedule, primary, fallback, redis } = f;
    await spool.open(scope, schedule);
    await spool.append(scope, comment(7));
    await f.wake();
    await f.acquire(primary);
    const first = await spool.claim(scope, primary);
    if (first.status !== 'claimed') throw new Error('Expected claimed');
    await spool.seal(scope, primary, first);
    const [key] = await redis.keys(f.prefix + '*');
    const before = await redis.pexpiretime(key);
    const when = schedule.wakeAt + 500;
    assert.equal((await spool.deferExecution(scope, primary, when)).status, 'deferred');
    assert.equal((await spool.deferExecution(scope, primary, when)).status, 'duplicate');
    assert.equal(await redis.pexpiretime(key), before + 500);
    assert.deepEqual(await spool.claim(scope, primary), { status: 'deferred', resumeAt: when });
    assert.equal((await spool.readHandoff(scope, primary)).status, 'not-ready');
    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback, takeFallback), { status: 'sealed', executionJobId: primary.jobId });
    assert.equal((await spool.deferExecution(scope, fallback, when + 500)).status, 'wrong-owner');
    await f.wake(when);
    const retry = { ...primary, lockToken: 'attempt:post-quota' };
    await f.acquire(retry);
    assert.deepEqual(await spool.readHandoff(scope, retry), { status: 'sealed', comments: [comment(7)] });
    assert.equal((await spool.deferExecution(scope, retry, when + MAX_AUTOMATIC_CI_COOLDOWN_MS)).status, 'closed');
    const maxWake = Number(await redis.hget(key, 'maxWake'));
    assert.equal(await redis.pexpiretime(key), maxWake + AUTOMATIC_CI_WAKE_SLACK_MS, 'retains the closed proof through the original bounded window');
    assert.equal(await redis.hget(key, 'terminal'), '1', 'legacy collector readers must also refuse execution');
    assert.equal(await redis.hget(key, 'cooldownClosed'), '1', 'the exact new owner may finish the pending disposition');
    // These are the previous collector's terminal-first claim/read checks,
    // including the same PR lock and executor proof. It must not read or
    // delete the retained handoff merely because it sees terminal.
    const legacy = `
        if redis.call('GET', KEYS[2]) ~= ARGV[1] then return {'lease-lost'} end
        local executor = redis.call('HGET', KEYS[1], 'sealedBy')
        if ARGV[2] == 'read' and executor ~= ARGV[3] then return {'wrong-owner'} end
        if redis.call('HEXISTS', KEYS[1], 'terminal') == 1 then
            if ARGV[2] == 'read' then return {'terminal'} end
            return {'terminal', executor}
        end
        return {'sealed', executor}
    `;
    assert.deepEqual(await redis.eval(legacy, 2, key, retry.lockKey, retry.lockToken, 'claim', retry.jobId), ['terminal', retry.jobId]);
    assert.deepEqual(await redis.eval(legacy, 2, key, retry.lockKey, retry.lockToken, 'read', retry.jobId), ['terminal']);
    assert.equal(await redis.hget(key, 'h:7'), comment(7).payload);
    assert.equal((await spool.deferExecution(scope, retry, Date.now() + 60_000)).status, 'closed', 'a shorter reset cannot reopen the refusal');
    assert.deepEqual(await spool.claim(scope, retry), { status: 'closed', executionJobId: primary.jobId });
    assert.deepEqual(await spool.readHandoff(scope, retry), { status: 'closed', expiresAt: maxWake + AUTOMATIC_CI_WAKE_SLACK_MS });
    await f.acquire(fallback);
    assert.deepEqual(await spool.claim(scope, fallback, takeFallback), { status: 'terminal', executionJobId: primary.jobId });
    assert.equal((await spool.readHandoff(scope, fallback)).status, 'wrong-owner');
    await f.acquire(retry);
    assert.equal((await spool.settleHandoff(scope, retry)).status, 'terminal');
    assert.deepEqual(await spool.claim(scope, retry), { status: 'terminal', executionJobId: primary.jobId });
    assert.equal(await redis.hget(key, 'cooldownClosed'), null);
    assert.equal(await redis.hget(key, 'h:7'), null);
});

test('BullMQ second quota uses the same durable job ID and does not count a failure attempt', { timeout: 8000 }, async t => {
    const port = automaticCiFixtureRedisPort();
    if (!port) {
        t.skip('An explicitly isolated Redis port is required for the real BullMQ fixture');
        return;
    }
    const { Queue, QueueEvents, Worker, DelayedError } = await import('bullmq');
    const { delayAutomaticCiJob } = await import('../src/jobs/prAutomaticCiBatch.js');
    const f = await fixture(t);
    await f.spool.open(f.scope, f.schedule);
    await f.spool.append(f.scope, comment(11));
    await f.wake();
    const name = `test-auto-ci-${randomUUID()}`;
    const connection = { host: '127.0.0.1', port: Number(port), maxRetriesPerRequest: null };
    const queue = new Queue(name, { connection });
    const events = new QueueEvents(name, { connection });
    let calls = 0;
    const queueIds: string[] = [];
    const worker = new Worker(name, async job => {
        calls++;
        queueIds.push(job.id!);
        const lease = { ...f.primary, lockToken: `test-worker-attempt-${calls}` };
        await f.acquire(lease);
        assert.equal(job.attemptsMade, 0);
        if (calls === 1) {
            const claim = await f.spool.claim(f.scope, lease);
            if (claim.status !== 'claimed') throw new Error('Expected initial owner');
            await f.spool.seal(f.scope, lease, claim);
            const then = Date.now() + 1_100;
            assert.equal((await f.spool.deferExecution(f.scope, lease, then)).status, 'deferred');
            // Exact BullMQ token is available on the active job, not inferred.
            try {
                await delayAutomaticCiJob(job, then);
            } catch (error) {
                assert.ok(error instanceof DelayedError);
                throw error;
            }
        }
        assert.deepEqual(await f.spool.readHandoff(f.scope, lease), { status: 'sealed', comments: [comment(11)] });
        await f.spool.settleHandoff(f.scope, lease);
        return 'settled';
    }, { connection });
    t.after(async () => {
        await worker.close();
        await events.close();
        await queue.obliterate({ force: true });
        await queue.close();
    });
    await events.waitUntilReady();
    const job = await queue.add('fixture', { ...f.scope }, { jobId: f.primary.jobId, attempts: 2 });
    assert.equal(await job.waitUntilFinished(events, 5_000), 'settled');
    assert.deepEqual(queueIds, [f.primary.jobId, f.primary.jobId]);
    assert.equal((await queue.getJobCounts('completed')).completed, 1);
});
