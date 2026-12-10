import assert from 'node:assert/strict';
import { test } from 'node:test';
import RedisMock from 'ioredis-mock';
import { runnerSessionHolderKey } from '@propr/shared';
import { createRedisRunnerFenceSchedule } from '../src/runners/runnerSessionDirectory.js';

// The Redis fence queue's claim and cancel exclude each other, and a claim sees the runner's session record.
test('a claimed fence cannot be cancelled, a cancelled one cannot be claimed, and a recorded session blocks a claim', async () => {
    const redis = new RedisMock();
    await redis.flushall();
    const fences = createRedisRunnerFenceSchedule(redis as never, 'test:fences');

    await fences.schedule('laptop', 1_000);
    assert.equal(await fences.claim('laptop', 999, 60_000), null, 'not yet due');
    await redis.set(runnerSessionHolderKey('laptop'), '{}');
    assert.equal(await fences.claim('laptop', 1_000, 60_000), null, 'a session of the runner is recorded');
    await redis.del(runnerSessionHolderKey('laptop'));

    const token = await fences.claim('laptop', 1_000, 60_000);
    assert.ok(token);
    assert.equal(await fences.claim('laptop', 1_000, 60_000), null, 'claimed once');
    assert.equal(await fences.cancel('laptop'), 'fencing', 'a reconnect cannot cancel a fence being carried out');
    assert.deepEqual(await fences.due(1_000), ['laptop']);

    // A failed fence gives up its claim and stays pending; a reconnect then cancels it, and no sweep can claim it.
    await fences.release('laptop', token);
    assert.equal(await fences.cancel('laptop'), 'cancelled');
    assert.deepEqual(await fences.due(1_000), []);
    assert.equal(await fences.claim('laptop', 1_000, 60_000), null);

    // A fence carried out is removed with its claim; a stale token removes nothing.
    await fences.schedule('laptop', 1_000);
    const second = await fences.claim('laptop', 1_000, 60_000);
    assert.ok(second);
    await fences.finish('laptop', 'stale');
    assert.deepEqual(await fences.due(1_000), ['laptop']);
    await fences.finish('laptop', second);
    assert.deepEqual(await fences.due(1_000), []);
    assert.equal(await fences.cancel('laptop'), 'cancelled');
    redis.disconnect();
});
