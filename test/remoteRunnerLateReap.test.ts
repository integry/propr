import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createInProcessRunnerChannelPair, RUNNER_PROTOCOL_VERSION, type RunnerReapedRun } from '@propr/shared';
import { RemoteRunnerConnection } from '../packages/core/src/agents/runtime/remote/runnerConnection.ts';
import { remoteRunTimelineRecorder } from '../packages/core/src/agents/runtime/remote/remoteRunTimeline.ts';
import { bindRunnerReapHistory, recordRunnerReap } from '../packages/core/src/agents/runtime/remote/runnerReapReceipt.ts';
import { up, down } from '../packages/core/src/db/migrations/20261220000000_link_remote_runner_reaps.js';

test('a later worker records only the matched runner receipt against its original attempt', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'propr-late-reap-'));
    const previous = process.env.DB_FILENAME;
    process.env.DB_FILENAME = join(dir, 'isolated.sqlite');
    const { db, closeConnection } = await import('../packages/core/src/db/connection.ts');
    t.after(async () => {
        await closeConnection();
        if (previous === undefined) delete process.env.DB_FILENAME; else process.env.DB_FILENAME = previous;
        rmSync(dir, { recursive: true, force: true });
    });
    await db.schema.createTable('task_history', t => {
        t.increments('history_id'); t.string('task_id'); t.string('state'); t.string('timestamp'); t.text('reason'); t.text('metadata');
    });
    await db('task_history').insert({ task_id: 'task', state: 'failed', metadata: null, timestamp: '2000-01-01' });
    await up(db);
    const bindings: Promise<void>[] = [];
    const record = remoteRunTimelineRecorder((...args) => {
        const bound = bindRunnerReapHistory(...args);
        bindings.push(bound);
        return bound;
    });
    const old = 'propr-' + randomUUID(), next = 'propr-' + randomUUID();
    for (const [run, runner, id] of [['old-attempt', 'one', old], ['new-attempt', 'one', next], ['other-runner', 'two', old]]) {
        await record('task', 'slot', { event: 'agent.runner.startup', runner, run, step: 'slot', status: 'completed' }, id);
    }
    await record('task', 'lease elapsed', { event: 'agent.runner.teardown', runner: 'one', run: 'old-attempt', outcome: 'lease_elapsed' });
    await Promise.all(bindings);
    const rows = () => db('task_history').orderBy('history_id');
    const baseline = await rows();
    const meta = (row: typeof baseline[number]) => JSON.parse(row.metadata).remoteRunner;
    const report: RunnerReapedRun = { runId: old, reason: 'lease-expired', leaseExpiredAt: 1000, reapedAt: 2000, whileDown: true };
    const pair = createInProcessRunnerChannelPair();
    const observations: Promise<void>[] = [];
    // A replacement worker: no original listener or runtime records exist in this connection.
    const conn = new RemoteRunnerConnection({ runnerId: 'one', channel: async () => pair.instance,
        observeReap: (runner, receipt) => { const p = recordRunnerReap(runner, receipt); observations.push(p); return p; } });
    t.after(() => conn.close());
    const opened = conn.ensure();
    await new Promise(resolve => setImmediate(resolve));
    pair.runner.send({ type: 'hello', protocolVersion: RUNNER_PROTOCOL_VERSION, runnerId: 'one', runs: [], reaped: [report] });
    await opened;
    await Promise.all(observations);
    assert.equal(observations.length, 1);
    pair.runner.send({ type: 'run-reaped', report: { ...report, reapedAt: 3000 } });
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(observations);
    assert.equal(observations.length, 2);
    // Bad timestamps, an unknown physical runner or protocol run id cannot manufacture a receipt.
    await recordRunnerReap('one', { ...report, runId: next, reapedAt: 999 });
    await recordRunnerReap('other', { ...report, runId: next });
    await recordRunnerReap('one', { ...report, runId: 'unknown' });
    const after = await rows();
    assert.equal(after.length, baseline.length);
    assert.deepEqual(after.map(r => [r.history_id, r.state, r.timestamp, r.reason]), baseline.map(r => [r.history_id, r.state, r.timestamp, r.reason]));
    assert.deepEqual(meta(after[1]), { ...meta(baseline[1]), reapedAt: new Date(2000).toISOString() });
    assert.deepEqual(Object.keys(after[1]).sort(), ['history_id', 'metadata', 'reason', 'state', 'task_id', 'timestamp'],
        'MCP and other raw task_history readers gain no internal correlation fields');
    assert.deepEqual(after.slice(2), baseline.slice(2)); // newer attempt, other runner and original unconfirmed state remain intact.
    assert.ok(!JSON.stringify(after).includes(old) && !JSON.stringify(after).includes(next));
    const early = 'propr-' + randomUUID();
    let resumeBinding!: () => void;
    const pending = new Promise<void>(resolve => { resumeBinding = resolve; });
    t.after(resumeBinding);
    let bindFinished: Promise<void> | undefined;
    const delayed = remoteRunTimelineRecorder((...args) =>
        bindFinished = pending.then(() => bindRunnerReapHistory(...args)));
    const task = 'other-task';
    await delayed(task, 'slot', { event: 'agent.runner.startup', runner: 'one',
        run: 'delayed-history', step: 'slot', status: 'completed' }, early);
    assert.ok(bindFinished, 'the slot record returns while its receipt binding is still pending');

    pair.runner.send({ type: 'run-reaped', report: { ...report, runId: early, reapedAt: 4000 } });
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(observations);
    assert.equal(observations.length, 3);
    await recordRunnerReap('one', { ...report, runId: early, reapedAt: 5000 }); // replay before the slot is bound
    assert.deepEqual((await rows()).slice(0, after.length), after, 'early receipt does not change any other slot');
    assert.equal(meta((await rows()).at(-1)!).reapedAt, undefined, 'the early receipt is staged');
    const terminal = { task_id: task, state: 'completed', timestamp: new Date(Date.now() + 10).toISOString(),
        reason: 'runner-independent terminal reason', metadata: JSON.stringify({ review: { score: 9 }, validation: 'passed' }) };
    await db('task_history').insert(terminal);
    const latestById = () => db('task_history').where({ task_id: task }).orderBy('history_id', 'desc').first();
    const latestByTime = () => db('task_history').where({ task_id: task }).orderBy('timestamp', 'desc').orderBy('history_id', 'desc').first();
    const beforeBinding = await latestById();
    resumeBinding();
    await bindFinished;
    assert.deepEqual(await latestById(), beforeBinding);
    assert.deepEqual(await latestByTime(), beforeBinding);
    assert.equal((await db('task_history').where({ task_id: task })).length, 2, 'no late append at all');
    const original = await db('task_history').where({ task_id: task, reason: 'slot' }).first();
    assert.equal(meta(original).reapedAt, new Date(4000).toISOString());
    assert.equal((await db('runner_reap_receipts').where({ reaped_at: new Date(4000).toISOString() })).length, 0);
    assert.ok(!JSON.stringify(await rows()).includes(early));

    // Unmatched pre-upgrade reports cannot grow staging without bound; stale entries do not link.
    const stale = 'propr-' + randomUUID();
    await recordRunnerReap('one', { ...report, runId: stale, reapedAt: 7000 });
    await db('runner_reap_receipts').where({ reaped_at: new Date(7000).toISOString() }).update({ observed_at: 1 });
    await record('stale-task', 'slot', { event: 'agent.runner.startup', runner: 'one',
        run: 'stale-history', step: 'slot', status: 'completed' }, stale);
    await Promise.all(bindings);
    assert.equal(meta((await rows()).at(-1)!).reapedAt, undefined);
    await db.batchInsert('runner_reap_receipts', Array.from({ length: 2050 }, (_, i) =>
        ({ reap_key: 'fixture-' + i, reaped_at: new Date(2000).toISOString(), observed_at: Date.now() })), 250);
    await recordRunnerReap('one', { ...report, runId: 'propr-' + randomUUID() });
    assert.equal((await db('runner_reap_receipts').whereNull('history_id')).length, 2048);
    assert.equal((await db('runner_reap_receipts').whereNotNull('history_id')).length, 5);
    await db('task_history').where({ task_id: 'stale-task' }).delete();
    assert.equal((await db('runner_reap_receipts').whereNotNull('history_id')).length, 4, 'history retention also removes its private binding');
    await down(db);
    assert.equal(await db.schema.hasTable('runner_reap_receipts'), false);
});
