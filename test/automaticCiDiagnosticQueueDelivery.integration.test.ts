import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { automaticCiFixtureRedisPort } from './helpers/automaticCiFixtureRedis.js';

// Exercise the exact native BullMQ lock shape without starting any processor,
// agent or live queue. The explicitly isolated fixture is mandatory.
test('closed diagnostic reattempt requires the actual active BullMQ delivery lock', { timeout: 10000 }, async t => {
    const port = automaticCiFixtureRedisPort();
    if (!port) { t.skip('An explicitly isolated Redis port is required'); return; }
    const priorHost = process.env.REDIS_HOST;
    const priorPort = process.env.REDIS_PORT;
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = port;
    t.after(() => {
        if (priorHost === undefined) delete process.env.REDIS_HOST; else process.env.REDIS_HOST = priorHost;
        if (priorPort === undefined) delete process.env.REDIS_PORT; else process.env.REDIS_PORT = priorPort;
    });
    const { Queue, Worker } = await import('bullmq');
    const { getIssueQueueRedis, shutdownQueue, closeConnection } = await import('@propr/core');
    const { provesActiveAutomaticCiDelivery } = await import('../src/jobs/prAutomaticCiBatch.js');
    const name = `test-ci-diagnostic-${randomUUID()}`;
    const connection = { host: '127.0.0.1', port: Number(port), maxRetriesPerRequest: null };
    const queue = new Queue(name, { connection });
    const worker = new Worker(name, undefined, { connection, autorun: false });
    t.after(async () => {
        try {
            await worker.close();
            await queue.obliterate({ force: true });
            await queue.close();
        } finally { await shutdownQueue(); await closeConnection(); }
    });
    await queue.add('fixture', {}, { jobId: 'original-1', attempts: 2 });
    const token = 'fixture-original-delivery';
    const job = await worker.getNextJob(token, { block: false });
    assert.ok(job);
    const expected = { jobId: 'original-1', token, queueQualifiedName: job.queueQualifiedName };
    const signal = new AbortController().signal;
    const redis = await getIssueQueueRedis();
    const key = `${expected.queueQualifiedName}:${expected.jobId}:lock`;
    assert.equal(await redis.get(key), token);
    assert.equal(await job.getState(), 'active');
    assert.equal(await provesActiveAutomaticCiDelivery(job, expected, signal), true);
    assert.equal(await provesActiveAutomaticCiDelivery(job, { ...expected, token: 'fixture-other-delivery' }, signal), false);
    // The real move removes its lock. An ambiguous acknowledgement cannot
    // authorize a second move, even though the original Job object remains.
    await job.moveToDelayed(Date.now() + 60_000, token);
    assert.equal(await redis.get(key), null);
    assert.equal(await job.getState(), 'delayed');
    assert.equal(await provesActiveAutomaticCiDelivery(job, expected, signal), false);
    assert.equal((await queue.getJobCounts('delayed')).delayed, 1);
    const delayed = await queue.getJob(expected.jobId);
    assert.equal(delayed?.attemptsMade, 0);
});
