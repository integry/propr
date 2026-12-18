import assert from 'node:assert/strict';
import test from 'node:test';
import Redis from 'ioredis-mock';
import {
    acquireCurrentPRProcessingLock, createPRProcessingLockToken, isCurrentPRProcessingLock, persistPRProcessingLockToken,
    releasePRProcessingLock, renewPRProcessingLock, startPRProcessingLockHeartbeat,
} from '../src/jobs/prProcessingLock.js';
import { setTimeout as delay } from 'node:timers/promises';

test('each attempt persists a fresh lease token for the same job', async () => {
    const data = { prProcessingLockToken: 'correlation-id:old-token' };
    const persisted: string[] = [];
    const persist = async () => { persisted.push(data.prProcessingLockToken); };
    const first = await persistPRProcessingLockToken(data, 'correlation-id', persist);
    const retry = await persistPRProcessingLockToken(data, 'correlation-id', persist);
    assert.match(first, /^correlation-id:[0-9a-f-]{36}$/);
    assert.match(retry, /^correlation-id:[0-9a-f-]{36}$/);
    assert.notEqual(first, retry);
    assert.deepEqual(persisted, [first, retry]);
});

test('a follow-up reclaims its stale lease with a new token and fences the former owner', async () => {
    const redis = new Redis();
    const correlationId = 'correlation-id';
    const lockKey = 'lock:pr:acme:web:1';
    const previousToken = createPRProcessingLockToken(correlationId);
    const lockToken = createPRProcessingLockToken(correlationId);
    const acquire = () => acquireCurrentPRProcessingLock(redis, {
        lockKey, lockToken, correlationId, onContended: () => {},
    }, async () => lockKey);

    const otherToken = createPRProcessingLockToken(`${correlationId}:other`);
    await redis.set(lockKey, otherToken, 'EX', 3420);
    assert.equal(await acquire(), null);
    assert.equal(await redis.get(lockKey), otherToken);

    await redis.set(lockKey, previousToken, 'EX', 3600);
    assert.equal(await acquire(), null);
    assert.equal(await redis.get(lockKey), previousToken);

    await redis.expire(lockKey, 3420);
    assert.equal(await acquire(), lockKey);
    assert.equal(await redis.get(lockKey), lockToken);
    assert.equal(await renewPRProcessingLock(redis, lockKey, previousToken), false);
    assert.equal(await releasePRProcessingLock(redis, lockKey, previousToken), false);
    assert.equal(await releasePRProcessingLock(redis, lockKey, lockToken), true);
    await redis.quit();
});

test('ownership lost during continuation revalidation is treated as contention', async () => {
    const redis = new Redis();
    const lockKey = 'lock:pr:acme:web:2';
    const correlationId = 'correlation-id';
    const otherToken = createPRProcessingLockToken('other-job');
    const result = await acquireCurrentPRProcessingLock(redis, {
        lockKey, lockToken: createPRProcessingLockToken(correlationId), correlationId, onContended: () => {},
    }, async () => {
        await redis.set(lockKey, otherToken, 'EX', 3600);
        return lockKey;
    });
    assert.equal(result, null);
    assert.equal(await redis.get(lockKey), otherToken);
    await redis.del(lockKey);
    await redis.quit();
});

test('heartbeat stop is idempotent and drains an awaited renewal', async () => {
    let finish!: (value: number) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    let renewals = 0;
    const stop = startPRProcessingLockHeartbeat({
        redisClient: { set: async () => 'OK', eval: async () => {
            renewals++; began();
            return new Promise<number>(resolve => { finish = resolve; });
        } } as never,
        lockKey: 'pr', lockToken: 'owner', intervalMs: 1,
    });
    await Promise.race([started, delay(1000).then(() => { throw new Error('renewal never started'); })]);
    let drained = false;
    const stopping = stop().then(() => { drained = true; });
    await delay(5);
    assert.equal(drained, false);
    finish(1);
    await stopping;
    await stop();
    await delay(5);
    assert.equal(renewals, 1);
});


test('Dot review ownership is affirmed only by the live exact processing lock', async () => {
    const attempt = new AbortController();
    const lease = { lockKey: 'lock:pr:acme:web:3', lockToken: 'one-owner-token', signal: attempt.signal };
    assert.equal(await isCurrentPRProcessingLock({ get: async key => {
        assert.equal(key, lease.lockKey);
        return lease.lockToken;
    } }, lease), true);
    assert.equal(await isCurrentPRProcessingLock({ get: async () => 'successor-token' }, lease), false);
    assert.equal(await isCurrentPRProcessingLock({ get: async () => null }, lease), false);
    assert.equal(await isCurrentPRProcessingLock({ get: async () => { throw new Error('Redis unavailable'); } }, lease), false);
    const stillReading = isCurrentPRProcessingLock({ get: async () => {
        attempt.abort();
        return lease.lockToken;
    } }, lease);
    assert.equal(await stillReading, false, 'even a same-token reply cannot affirm a stopped attempt');
});

test('an unanswered Dot review ownership lookup times out and an eventual old reply cannot affirm it', async () => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const lease = { lockKey: 'lock:pr:acme:web:4', lockToken: 'slow-owner-token', signal: new AbortController().signal };
    const checked = isCurrentPRProcessingLock({ get: () => promise }, lease);
    // Production uses an unref'ed deadline; this referenced guard lets an isolated suite wait for it.
    const guard = new AbortController();
    try {
        assert.equal(await Promise.race([checked, delay(5_000, 'test deadline', { signal: guard.signal })]), false);
    } finally {
        guard.abort();
    }
    resolve(lease.lockToken);
    assert.equal(await checked, false);
});
