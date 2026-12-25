import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Redis } from 'ioredis';
import type { TaskStateData } from '../packages/core/src/utils/workerStateManager.types.js';
import { automaticCiFixtureRedisPort } from './helpers/automaticCiFixtureRedis.js';

// A real Lua check is exercised in the existing explicitly isolated Redis CI
// fixture. Without that fixture it must not connect to any default Redis.
test('a fenced terminal task CAS requires both the exact state and current PR lease in Redis', { timeout: 5000 }, async t => {
    const port = automaticCiFixtureRedisPort();
    if (!port) { t.skip('An explicitly isolated Redis port is required'); return; }
    const { compareAndSetTaskState, taskStateExpectation } = await import('../packages/core/src/utils/workerStateTransition.js');
    const { closeConnection } = await import('../packages/core/src/db/connection.js');
    const id = randomUUID();
    const key = `test:ci-expiry:${id}:task`;
    const lease = { key: `test:ci-expiry:${id}:lease`, token: 'fixture-owner' };
    const redis = new Redis({ host: '127.0.0.1', port: Number(port), connectTimeout: 250, maxRetriesPerRequest: 1, retryStrategy: () => null });
    t.after(async () => { try { await redis.del(key, lease.key); } finally { redis.disconnect(); await closeConnection(); } });
    const timestamp = new Date().toISOString();
    const state: TaskStateData = { taskId: 'fixture', issueRef: { repoOwner: 'fixture', repoName: 'synthetic', number: 7 },
        state: 'processing', version: 1, attempts: 0, correlationId: 'synthetic', createdAt: timestamp, updatedAt: timestamp, history: [] };
    const expectation = { ...taskStateExpectation(state), lease };
    const options = { key, stateExpiry: 60, expectation, newState: 'failed' as const, metadata: { reason: 'Fixture expiry' } };
    await redis.set(key, JSON.stringify(state), 'EX', 60);
    await redis.set(lease.key, 'fixture-successor', 'EX', 60);
    assert.equal(await compareAndSetTaskState(redis, options), null, 'a lost lease cannot mutate the still-current task');
    assert.deepEqual(JSON.parse((await redis.get(key))!), state);
    await redis.set(lease.key, lease.token, 'EX', 60);
    const stopped = { ...state, version: 2, state: 'cancelled' };
    await redis.set(key, JSON.stringify(stopped), 'EX', 60);
    assert.equal(await compareAndSetTaskState(redis, options), null, 'a concurrent Stop invalidates the task expectation');
    assert.deepEqual(JSON.parse((await redis.get(key))!), stopped);
    await redis.set(key, JSON.stringify(state), 'EX', 60);
    const committed = await compareAndSetTaskState(redis, options);
    assert.equal(committed?.state.state, 'failed');
    const stored = JSON.parse((await redis.get(key))!);
    assert.equal(stored.state, 'failed');
    assert.equal(stored.version, 2);
    assert.equal(JSON.stringify(stored).includes(lease.token), false);
});
