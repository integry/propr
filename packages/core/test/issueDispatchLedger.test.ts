import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import knex from 'knex';
import { up, down } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as addEffectsGuard } from '../src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as addLabelReceipts, down as dropLabelReceipts } from '../src/db/migrations/20261211003000_remember_projected_issue_labels.js';
import { up as addProviderRetries } from '../src/db/migrations/20261211004000_record_issue_dispatch_provider_retries.js';
import { addCutoverLegacyFixture } from './fixtures/issueDispatchCutover.js';
import { installSqliteRetry } from '../src/db/sqliteRetry.js';
import { consumeIssueDispatch, deliverIssueDispatches, type IssueDispatchEnvelope } from '../src/queue/issueDispatchDelivery.js';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';
import { createIssueDispatchPublisher, scheduleIssueDispatchPublicationSweep } from '../src/queue/issueDispatchPublication.js';

function gate() {
    let open!: () => void;
    const wait = new Promise<void>(resolve => { open = resolve; });
    return { open, wait };
}

async function setup(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-dispatch-ledger-'));
    const connect = () => installSqliteRetry(knex({
        client: 'better-sqlite3', connection: { filename: join(dir, 'dispatch.sqlite') },
        useNullAsDefault: true, pool: { min: 0, max: 1 },
    }));
    const database = connect();
    const second = connect();
    await Promise.all([database.raw('PRAGMA busy_timeout = 20'), second.raw('PRAGMA busy_timeout = 20')]);
    t.after(async () => { await Promise.all([database.destroy(), second.destroy()]); await rm(dir, { force: true, recursive: true }); });
    await up(database);
    await addEffectsGuard(database);
    await addLabelReceipts(database);
    await addProviderRetries(database);
    await addCutoverLegacyFixture(database);
    await database.schema.createTable('projections', table => { table.text('value'); });
    await database.schema.createTable('issue_dispatch_refusal_reports', table => {
        table.text('dispatch_id').primary();
        table.bigInteger('delivered_at').nullable();
    });
    let time = 0;
    const now = () => ++time;
    const ledger = issueDispatchLedger(database, now);
    const restart = issueDispatchLedger(second, now);
    const request = (requestKey: string, observedGeneration = 0) => ({
        issue: 'github/123#17', jobPrefix: 'issue-owner-repo-17', requestKey, observedGeneration,
        parentPayload: { requestKey }, intent: { requestKey },
    });
    return { database, second, ledger, restart, request };
}

test('two producers on separate connections reserve once, and only the owner binds its plan', async t => {
    const { database, ledger, restart, request } = await setup(t);
    const [a, b] = await Promise.all([
        ledger.reserve(request('plan'), async trx => { await trx('projections').insert({ value: 'plan' }); }),
        restart.reserve(request('followup'), async trx => { await trx('projections').insert({ value: 'followup' }); }),
    ]);
    const winner = a.outcome === 'accepted' ? a : b;
    const requestKey = a.outcome === 'accepted' ? 'plan' : 'followup';
    assert.equal(winner.outcome, 'accepted');
    assert.equal((a.outcome === 'accepted' ? b : a).outcome, 'busy');
    assert.deepEqual(await database('projections').select('value'), [{ value: requestKey }]);
    assert.deepEqual(await restart.reserve(request(requestKey)), { ...winner, outcome: 'replay' });
});

test('reservation and plan binding roll back together', async t => {
    const { ledger, database, request } = await setup(t);
    await assert.rejects(ledger.reserve(request('broken'), async trx => {
        await trx('projections').insert({ value: 'partial' });
        throw new Error('injected');
    }), /injected/);
    assert.deepEqual(await database('projections'), []);
    const result = await ledger.reserve(request('replacement'));
    assert.equal(result.outcome, 'accepted');
    assert.equal(result.identity.generation, 1);
});

test('a Redis stall holds no writer lock and a lost acknowledgment reuses the same immutable job', async t => {
    const { ledger, restart, second, request } = await setup(t);
    const accepted = await ledger.reserve(request('original'));
    assert.equal(accepted.outcome, 'accepted');
    const entered = gate();
    const reply = gate();
    const ids: string[] = [];
    const publish = ledger.publishPending(async ({ jobId }) => {
        ids.push(jobId);
        entered.open();
        await reply.wait;
        throw new Error('lost reply');
    });
    await entered.wait;
    try {
        await second('projections').insert({ value: 'unrelated write committed' });
        assert.deepEqual(await restart.reserve(request('competing')), { outcome: 'busy' });
    } finally { reply.open(); }
    await assert.rejects(publish, AggregateError);
    await restart.publishPending(async ({ jobId, payload }) => {
        ids.push(jobId);
        assert.deepEqual(payload, { requestKey: 'original' });
    });
    assert.deepEqual(ids, [accepted.jobId, accepted.jobId]);
});

test('terminal projection survives restart, retains refusal facts and fences a late publisher', async t => {
    const { ledger, restart, database, request } = await setup(t);
    const accepted = await ledger.reserve(request('old'));
    assert.equal(accepted.outcome, 'accepted');
    const entered = gate();
    const reply = gate();
    const oldPublisher = ledger.publishPending(async () => { entered.open(); await reply.wait; });
    await entered.wait;
    const { identity, jobId } = accepted;
    const parent = await restart.admit(identity, jobId, 'matrix');
    assert.ok(parent);
    assert.equal(await ledger.admit(identity, jobId, 'other-matrix'), null);
    assert.equal(await ledger.recordExecutionStart(parent), false);
    await ledger.registerChildren(parent, [{ key: 'agent/base', payload: { expected: true } }]);
    await ledger.registerChildren(parent, [{ key: 'agent/base', payload: { expected: false } }]);
    await ledger.finish(parent, 'completed');
    assert.equal(await ledger.settle(identity, async () => assert.fail('child still live')), false);
    let childId = '';
    await restart.publishPending(async child => { childId = child.jobId; assert.deepEqual(child.payload, { expected: true }); });
    const child = await restart.admit(identity, childId, 'stable-run');
    assert.ok(child);
    assert.equal(await ledger.admit(identity, childId, 'stale-run'), null);
    await restart.finish(child, 'refused', 'disk pressure');

    await assert.rejects(ledger.settle(identity, async trx => {
        await trx('projections').insert({ value: 'partial' });
        throw new Error('crash during settlement');
    }), /crash during settlement/);
    assert.deepEqual(await restart.unsettled(), [identity]);
    assert.deepEqual(await ledger.reserve(request('still-busy')), { outcome: 'busy' });
    assert.equal(await restart.settle(identity, async (trx, _identity, evidence) => {
        assert.equal(evidence.startedAt, null);
        const childEvidence = evidence.jobs.find(job => job.kind === 'execution');
        assert.equal(childEvidence?.reason, 'disk pressure');
        await trx('projections').insert({ value: 'refusal' });
    }), true);
    assert.deepEqual(await database('projections').select('value'), [{ value: 'refusal' }]);
    const next = await ledger.reserve(request('new', await ledger.readGeneration(identity.issue)));
    assert.equal(next.outcome, 'accepted');
    assert.notEqual(next.jobId, jobId);
    assert.equal(next.identity.generation, identity.generation + 1);
    reply.open();
    await oldPublisher;
    assert.equal(await restart.admit(identity, jobId, 'matrix'), null);
    assert.equal(await restart.settle(identity, async () => assert.fail('stale projection')), false);
    assert.deepEqual(await restart.reserve(request('old')), { ...accepted, outcome: 'replay' });
    assert.deepEqual(await restart.unsettled(), [next.identity]);
});

test('migration can run up, down and up on an empty SQLite database', async t => {
    const { database } = await setup(t);
    await dropLabelReceipts(database);
    await down(database);
    assert.equal(await database.schema.hasTable('issue_dispatch'), false);
    await up(database);
    assert.equal(await database.schema.hasTable('issue_dispatch_jobs'), true);
});

const redisPort = Number(process.env.PROPR_TEST_REDIS_PORT
    ?? (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1' ? process.env.REDIS_PORT ?? 6379 : undefined));
const redisHost = process.env.REDIS_HOST ?? '127.0.0.1';
test('BullMQ redelivery after a lost add reply admits only the accepted dispatch', { skip: !redisPort, timeout: 15_000 }, async t => {
    const { ledger, restart, request } = await setup(t);
    const connection = { host: redisHost, port: redisPort };
    const queueName = `propr-issue-dispatch-test-${randomUUID()}`;
    const queue = new Queue<IssueDispatchEnvelope>(queueName, { connection });
    const admitted: string[] = [];
    const completed = gate();
    const worker = new Worker<IssueDispatchEnvelope>(queueName, async job => {
        await consumeIssueDispatch(restart, job, async (claim, payload) => {
            assert.deepEqual(payload, { requestKey: 'real-redis' });
            admitted.push(claim.jobId);
            await restart.finish(claim, 'completed');
            completed.open();
        });
    }, { connection, autorun: false });
    t.after(async () => { await worker.close(); await queue.obliterate({ force: true }); await queue.close(); });
    const result = await ledger.reserve(request('real-redis'));
    assert.equal(result.outcome, 'accepted');
    await assert.rejects(deliverIssueDispatches(ledger, {
        getJob: id => queue.getJob(id),
        add: async (...args) => { await queue.add(...args); throw new Error('injected lost reply after Redis accepted job'); },
    }), AggregateError);
    await deliverIssueDispatches(restart, queue);
    assert.equal(await queue.getWaitingCount(), 1);
    const queued = await queue.getJob(result.jobId);
    assert.ok(queued);
    await queued.updateData({ ...queued.data, payload: { requestKey: 'foreign-payload' } });
    const running = worker.run();
    void running.catch(() => completed.open());
    await completed.wait;
    assert.deepEqual(admitted, [result.jobId]);
    assert.equal(await restart.settle(result.identity, async () => {}), true);
});

test('cutover inventory finds a delayed legacy child even when its fixed-ID parent no longer exists',
    { skip: !redisPort, timeout: 15_000 }, async t => {
        const { inspectIssueDispatchCutover } = await import('../src/queue/issueDispatchCutover.js');
        const queue = new Queue(`propr-issue-cutover-test-${randomUUID()}`, {
            connection: { host: redisHost, port: redisPort },
        });
        t.after(async () => { await queue.obliterate({ force: true }); await queue.close(); });
        const quiesced = { producersStopped: true, executionsReconciled: true };
        assert.equal((await inspectIssueDispatchCutover(queue, quiesced)).state, 'not_quiesced');
        await queue.pause();
        await queue.add('processGitHubIssue', { repoOwner: 'Org', repoName: 'Repo', number: 17, isChildJob: true }, {
            jobId: 'legacy-child-only', delay: 600_000,
        });
        await queue.add('processGitHubIssue', {}, { jobId: 'unknown-legacy-job', priority: 1 });
        await queue.add('processPullRequestComment', {}, { jobId: 'unrelated' });
        assert.equal((await inspectIssueDispatchCutover(queue, { ...quiesced, executionsReconciled: false })).state, 'not_quiesced');
        assert.deepEqual(await inspectIssueDispatchCutover(queue, quiesced), {
            state: 'blocked',
            live: [{ jobId: 'legacy-child-only', repository: 'org/repo', issueNumber: 17, execution: true }],
            uncorrelated: ['unknown-legacy-job'],
        });
    });

test('matrix registration and parent completion commit together, before Redis is involved', async t => {
    const { ledger, restart, request } = await setup(t);
    const accepted = await ledger.reserve(request('matrix'));
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, 'matrix');
    assert.ok(parent);
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    await assert.rejects(ledger.completeParent(parent, [
        { key: 'valid', payload: { version: 1 } }, { key: 'invalid', payload: cyclic },
    ]), TypeError);
    await restart.publishPending(async () => assert.fail('partial child registration survived'));
    assert.equal(await restart.settle(accepted.identity, async () => assert.fail('parent not complete')), false);

    assert.equal(await restart.completeParent(parent, [{ key: 'valid', payload: { version: 2 } }]), true);
    assert.equal(await ledger.completeParent(parent, [{ key: 'late', payload: {} }]), false);
    const delivered: string[] = [];
    await restart.publishPending(async item => {
        delivered.push(item.jobId);
        assert.equal(item.kind, 'execution');
        assert.deepEqual(item.payload, { version: 2 });
    });
    assert.equal(delivered.length, 1);
    const child = await restart.admit(accepted.identity, delivered[0]!, 'worker');
    assert.ok(child);
    assert.equal(await restart.finish(child, 'completed'), true);
    assert.equal(await ledger.settle(accepted.identity, async () => {}), true);
});

test('queue loss after ACK redrives pending work but does not replay a claimed execution',
    { skip: !redisPort, timeout: 15_000 }, async t => {
        const { ledger, restart, request } = await setup(t);
        const queue = new Queue<IssueDispatchEnvelope>(`propr-issue-redis-loss-${randomUUID()}`, {
            connection: { host: redisHost, port: redisPort },
        });
        t.after(async () => { await queue.obliterate({ force: true }); await queue.close(); });
        const first = await ledger.reserve(request('waiting'));
        const second = await ledger.reserve({ ...request('claimed'), issue: 'github/123#18' });
        assert.equal(first.outcome, 'accepted');
        assert.equal(second.outcome, 'accepted');
        await deliverIssueDispatches(ledger, queue);
        const claimed = await ledger.admit(second.identity, second.jobId, 'existing-run');
        assert.ok(claimed);
        await queue.obliterate({ force: true });
        await deliverIssueDispatches(restart, queue, { includePublished: true });
        const restored = await queue.getJob(first.jobId);
        assert.deepEqual(restored?.data.payload, { requestKey: 'waiting' });
        assert.equal(await queue.getJob(second.jobId), undefined);
        assert.equal(await restart.admit(second.identity, second.jobId, 'existing-run'), null);
        await deliverIssueDispatches(restart, queue, { includePublished: true });
        assert.equal(await queue.getWaitingCount(), 1);
    });

test('a producer paused before a completed generation cannot create a successor with stale intent', async t => {
    const { ledger, restart, database, request } = await setup(t);
    const issue = request('old').issue;
    const observed = await restart.readGeneration(issue);
    const prepared = request('stale-producer', observed);
    const accepted = await ledger.reserve(request('trigger-event-1', observed));
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, 'matrix');
    assert.ok(parent);
    await ledger.finish(parent, 'refused', 'disk pressure');
    assert.equal(await ledger.settle(accepted.identity, async () => {}), true);

    assert.deepEqual(await restart.reserve(prepared, async trx => {
        await trx('projections').insert({ value: 'stale side effect' });
    }), { outcome: 'stale' });
    assert.deepEqual(await database('projections'), []);
    const currentGeneration = await restart.readGeneration(issue);
    assert.deepEqual(await restart.reserve(request('trigger-event-1', currentGeneration)), { ...accepted, outcome: 'replay' });
    const fresh = await restart.reserve(request('trigger-event-2', currentGeneration));
    assert.equal(fresh.outcome, 'accepted');
    assert.equal(fresh.identity.generation, currentGeneration + 1);
    assert.notEqual(fresh.jobId, accepted.jobId);
});

test('a delayed handoff survives restart without replacing the old job or shortening its wait',
    { skip: !redisPort, timeout: 15_000 }, async t => {
        const { ledger, restart, request } = await setup(t);
        const queue = new Queue<IssueDispatchEnvelope>(`propr-issue-handoff-${randomUUID()}`, {
            connection: { host: redisHost, port: redisPort },
        });
        t.after(async () => { await queue.obliterate({ force: true }); await queue.close(); });
        const accepted = await ledger.reserve(request('handoff'));
        assert.equal(accepted.outcome, 'accepted');
        const parent = await ledger.admit(accepted.identity, accepted.jobId, 'matrix');
        assert.ok(parent);
        assert.equal(await ledger.completeParent(parent, [{ key: 'agent/base', payload: { version: 1 } }]), true);
        await deliverIssueDispatches(ledger, queue);
        const previous = (await queue.getWaiting())[0];
        assert.ok(previous?.id);
        const run = await ledger.admit(accepted.identity, previous.id, 'first-run');
        assert.ok(run);
        const notBefore = Date.now() + 600_000;
        const cyclic: { self?: unknown } = {};
        cyclic.self = cyclic;
        await assert.rejects(ledger.handoffExecution(run, { payload: cyclic, notBefore, reason: 'transient' }), TypeError);

        const saved = await ledger.handoffExecution(run, { payload: { version: 2 }, notBefore, reason: 'transient' });
        assert.equal(saved.outcome, 'accepted');
        assert.notEqual(saved.jobId, previous.id);
        const replay = await restart.handoffExecution(run, { payload: { version: 3 }, notBefore: 0, reason: 'not the original' });
        assert.deepEqual(replay, { outcome: 'replay', jobId: saved.jobId });
        assert.equal(await restart.settle(accepted.identity, async () => assert.fail('successor still pending')), false);
        assert.equal(await restart.admit(accepted.identity, saved.jobId, 'new-run'), null, 'cannot run ahead of durable delay');
        await deliverIssueDispatches(restart, queue);
        const delayed = await queue.getJob(saved.jobId);
        assert.equal(await delayed?.getState(), 'delayed');
        assert.deepEqual(delayed?.data.payload, { version: 2 });
        assert.equal(delayed?.data.notBefore, notBefore);
        assert.ok(await queue.getJob(previous.id));
    });

test('cutover persists only from the transition lock and keeps a paused legacy child out of activation',
    { skip: !redisPort, timeout: 15_000 }, async t => {
        const { database, second } = await setup(t);
        const { activateIssueDispatchCutover, guardIssueQueueMode, lockIssueDispatchForCutover, readIssueDispatchMode } =
            await import('../src/queue/issueDispatchCutover.js');
        const queue = new Queue(`propr-issue-activate-${randomUUID()}`, {
            connection: { host: redisHost, port: redisPort },
        });
        t.after(async () => { await queue.obliterate({ force: true }); await queue.close(); });
        const proof = { producersStopped: true, executionsReconciled: true };
        await guardIssueQueueMode(database, 'processGitHubIssue');
        await assert.rejects(guardIssueQueueMode(database, 'dispatchIssueV3'), /legacy/);
        assert.deepEqual(await activateIssueDispatchCutover(database, queue, proof), { state: 'not_locked' });
        assert.equal(await lockIssueDispatchForCutover(database), true);
        assert.equal(await lockIssueDispatchForCutover(second), false);
        await assert.rejects(guardIssueQueueMode(second, 'processGitHubIssue'), /transition/);
        await assert.rejects(guardIssueQueueMode(second, 'dispatchIssueV3'), /transition/);
        await guardIssueQueueMode(second, 'processPullRequestComment');
        assert.equal((await activateIssueDispatchCutover(second, queue, proof)).state, 'not_quiesced');
        await queue.pause();
        await queue.add('processGitHubIssue', { repoOwner: 'o', repoName: 'r', number: 42, isChildJob: true }, { delay: 5000 });
        assert.equal((await activateIssueDispatchCutover(second, queue, proof)).state, 'blocked');
        assert.equal(await readIssueDispatchMode(database), 'transition');
        // Simulate the legacy drain before the operator re-pauses and rechecks.
        await queue.obliterate({ force: true });
        await queue.pause();
        assert.equal((await activateIssueDispatchCutover(second, queue, { ...proof, executionsReconciled: false })).state, 'not_quiesced');
        assert.deepEqual(await activateIssueDispatchCutover(second, queue, proof), { state: 'activated' });
        assert.equal(await readIssueDispatchMode(database), 'durable');
        await guardIssueQueueMode(database, 'dispatchIssueV3');
        await assert.rejects(guardIssueQueueMode(database, 'processGitHubIssue'), /durable/);
        assert.equal(await queue.isPaused(), true);
    });

test('recovery and the old worker race for the same effects checkpoint', async t => {
    const { ledger, restart, request } = await setup(t);
    const accepted = await ledger.reserve(request('crash-before-effects'));
    assert.equal(accepted.outcome, 'accepted');
    const old = await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId);
    assert.ok(old);
    assert.deepEqual(await restart.runningClaims(), [{ owner: old, effectsStarted: false }]);
    assert.equal(await restart.revokeBeforeEffects(old), true);
    assert.equal(await ledger.beginEffects(old), false);
    const resumed = await restart.admit(accepted.identity, accepted.jobId, accepted.jobId);
    assert.ok(resumed);
    assert.equal(await restart.beginEffects(resumed), true);
    assert.equal(await ledger.revokeBeforeEffects(resumed), false);
    assert.deepEqual(await ledger.runningClaims(), [{ owner: resumed, effectsStarted: true }]);
    assert.equal(await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId), null);
    assert.equal(await ledger.finish(old, 'failed'), false);
});

test('a terminal delivery can be revived with the original ID after a safe claim revocation',
    { skip: !redisPort, timeout: 15_000 }, async t => {
        const { ledger, restart, request } = await setup(t);
        const connection = { host: redisHost, port: redisPort };
        const queue = new Queue<IssueDispatchEnvelope>(`propr-dispatch-claim-recovery-${randomUUID()}`, { connection });
        const worker = new Worker<IssueDispatchEnvelope>(queue.name, async job => {
            await consumeIssueDispatch(ledger, job, async () => {});
        }, { connection, autorun: false });
        t.after(async () => { await worker.close(); await queue.obliterate({ force: true }); await queue.close(); });
        const accepted = await ledger.reserve(request('pending-after-exit'));
        assert.equal(accepted.outcome, 'accepted');
        const done = new Promise<void>(resolve => worker.once('completed', () => resolve()));
        await deliverIssueDispatches(ledger, queue);
        void worker.run();
        await done;
        await worker.close();
        const [live] = await restart.runningClaims();
        assert.equal(live?.effectsStarted, false);
        assert.equal(await restart.revokeBeforeEffects(live!.owner), true);
        await deliverIssueDispatches(restart, queue, { includePublished: true });
        assert.equal(await (await queue.getJob(accepted.jobId))?.getState(), 'waiting');
        assert.equal(await queue.getWaitingCount(), 1);
    });

test('initial publication redrives a job that failed before SQLite admission and before the add read-back',
    { skip: !redisPort, timeout: 15_000 }, async t => {
        const { ledger, database, request } = await setup(t);
        const connection = { host: redisHost, port: redisPort };
        const queue = new Queue<IssueDispatchEnvelope>(`publication-terminal-readback-${randomUUID()}`, { connection });
        const worker = new Worker<IssueDispatchEnvelope>(queue.name, async () => {
            throw new UnrecoverableError('Injected failure before persisting a claim');
        }, { connection, autorun: false });
        t.after(async () => { await worker.close(); await queue.obliterate({ force: true }); await queue.close(); });
        const failed = new Promise<void>(resolve => worker.once('failed', () => resolve()));
        const accepted = await ledger.reserve(request('terminal-readback'));
        assert.equal(accepted.outcome, 'accepted');
        await deliverIssueDispatches(ledger, {
            getJob: id => queue.getJob(id),
            add: async (...args) => {
                const added = await queue.add(...args);
                void worker.run();
                await failed;
                await worker.close();
                assert.equal(await added.getState(), 'failed');
                return added;
            },
        });
        const row = await database('issue_dispatch_jobs').where({ id: accepted.jobId }).first();
        assert.equal(row.state, 'pending');
        assert.ok(row.published_at);
        const revived = await queue.getJob(accepted.jobId);
        assert.equal(await revived?.getState(), 'waiting');
        assert.equal(revived?.attemptsMade, 1, 'read-back must not reset attempt counters');
    });

test('the app label projected by an explicit dispatch is a receipt, not a second request', async t => {
    const { ledger, restart, request } = await setup(t);
    const accepted = await ledger.reserve(request('explicit-plan'));
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId);
    assert.ok(parent);
    assert.equal(await ledger.recordProjectedLabel(parent, 'github-label:967'), true);
    assert.equal(await ledger.finish(parent, 'completed'), true);
    assert.equal(await restart.settle(accepted.identity, async () => {}), true);
    assert.equal(await ledger.recordProjectedLabel(parent, 'github-label:968'), false);
    assert.deepEqual(await restart.reserve(request('github-label:967', 1)), { ...accepted, outcome: 'replay' });
    const newHumanLabel = await restart.reserve(request('github-label:968', 1));
    assert.equal(newHumanLabel.outcome, 'accepted');
});

test('a provider retry keeps the original slot across restart and accepts exactly its persisted successor', async t => {
    const { ledger, restart, request } = await setup(t);
    const accepted = await ledger.reserve(request('provider-failure'));
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId);
    assert.ok(parent);
    await ledger.completeParent(parent, [{ key: 'agent/base', payload: {} }]);
    let childId = '';
    await ledger.publishPending(async child => { childId = child.jobId; });
    const child = await ledger.admit(accepted.identity, childId, childId);
    assert.ok(child);
    assert.equal(await ledger.bindTask(child, 'task-for-first-attempt'), true);
    assert.equal(await ledger.recordProviderRetry(child, 'unrelated-task', 'not ours'), false);
    assert.equal(await ledger.recordProviderRetry(child, 'task-for-first-attempt', 'Provider returned HTTP 503'), true);
    assert.equal(await restart.settle(accepted.identity, async () => assert.fail('replacement is unresolved')), false);
    assert.deepEqual(await restart.pendingProviderRetries(), [{
        owner: child, taskId: 'task-for-first-attempt', error: 'Provider returned HTTP 503',
    }]);
    const next = { payload: { correlationId: 'second-attempt' }, notBefore: 0, reason: 'provider_transient', successorId: 'persisted-next-job' };
    assert.deepEqual(await restart.handoffExecution(child, next), { outcome: 'accepted', jobId: next.successorId });
    assert.deepEqual(await restart.handoffExecution(child, { ...next, successorId: 'wrong-job' }), { outcome: 'stale' });
    assert.deepEqual(await ledger.handoffExecution(child, next), { outcome: 'replay', jobId: next.successorId });
    assert.deepEqual(await ledger.pendingProviderRetries(), []);
    assert.deepEqual(await ledger.reserve(request('independent-request', 1)), { outcome: 'busy' });
});

test('outbox kicks do not need Redis to acknowledge admission; independent sweep retries the same parent', async t => {
    const { ledger, restart, request, database } = await setup(t);
    const entered = gate();
    const reconnect = gate();
    const warned = gate();
    const deliveries = new Map<string, { name: string; id: string; data: IssueDispatchEnvelope; getState(): Promise<string> }>();
    let connected = false;
    const publisher = createIssueDispatchPublisher(async () => ({
        add: async (name: string, data: IssueDispatchEnvelope) => {
            entered.open();
            if (!connected) { await reconnect.wait; throw new Error('injected loss of transport'); }
            const job = { name, id: data.jobId, data, getState: async () => 'waiting' };
            deliveries.set(job.id, job);
            return job;
        },
        getJob: async (id: string) => deliveries.get(id),
    }) as never, () => warned.open());
    const accepted = await ledger.reserve(request('detached'));
    assert.equal(accepted.outcome, 'accepted');
    publisher.kick(ledger, accepted.identity.dispatch_id);
    await entered.wait;
    // Unrelated persistent work can proceed even while the transport has no reply.
    assert.deepEqual(await restart.reserve(request('competing')), { outcome: 'busy' });
    assert.equal((await database('issue_dispatch_jobs').where({ id: accepted.jobId }).first()).published_at, null);
    reconnect.open();
    await warned.wait;
    assert.equal((await database('issue_dispatch_jobs').where({ id: accepted.jobId }).first()).published_at, null);
    connected = true;
    await publisher.sweep(restart);
    assert.deepEqual([...deliveries.keys()], [accepted.jobId]);
    assert.deepEqual(deliveries.get(accepted.jobId)?.data.identity, accepted.identity);
    assert.ok((await database('issue_dispatch_jobs').where({ id: accepted.jobId }).first()).published_at);
});

test('a late kick from a superseded dispatch cannot publish that dispatch or the next generation', async t => {
    const { ledger, restart, request, database } = await setup(t);
    const first = await ledger.reserve(request('first'));
    assert.equal(first.outcome, 'accepted');
    const parent = await ledger.admit(first.identity, first.jobId, 'matrix');
    assert.ok(parent);
    assert.ok(await ledger.completeParent(parent, [{ key: 'agent/base', payload: { generation: 1 } }]));
    const childJob = await database('issue_dispatch_jobs').where({ dispatch_id: first.identity.dispatch_id, kind: 'execution' }).first('id');
    const child = await ledger.admit(first.identity, childJob.id, 'execution');
    assert.ok(child);
    assert.ok(await ledger.finish(child, 'completed'));
    assert.ok(await ledger.settle(first.identity, async () => {}));
    const next = await ledger.reserve(request('next', first.identity.generation));
    assert.equal(next.outcome, 'accepted');
    const lateJobs: string[] = [];
    await restart.publishPending(async job => { lateJobs.push(job.jobId); }, { dispatchId: first.identity.dispatch_id });
    assert.deepEqual(lateJobs, []);
    assert.deepEqual(await ledger.handoffExecution(child, { payload: { generation: 1 }, notBefore: 0, reason: 'stale' }), { outcome: 'stale' });
    await restart.publishPending(async job => { lateJobs.push(job.jobId); }, { dispatchId: next.identity.dispatch_id });
    assert.deepEqual(lateJobs, [next.jobId]);
});

test('the separate publication timer delivers the committed parent, matrix and successor on real BullMQ', { skip: !redisPort, timeout: 15_000 }, async t => {
    const { ledger, database, request } = await setup(t);
    const connection = { host: redisHost, port: redisPort };
    const queue = new Queue<IssueDispatchEnvelope>(`publication-timer-${randomUUID()}`, { connection });
    const errors: unknown[] = [];
    const publisher = createIssueDispatchPublisher(async () => queue, error => { errors.push(error); });
    const timer = scheduleIssueDispatchPublicationSweep(publisher, database, 20);
    t.after(async () => { clearInterval(timer); await queue.obliterate({ force: true }); await queue.close(); });
    async function delivered(jobId: string) {
        for (let attempt = 0; attempt < 75; attempt++) {
            const job = await queue.getJob(jobId);
            if (job) return job;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error(`Timed out waiting for ${jobId}`);
    }
    const accepted = await ledger.reserve(request('undelivered'));
    assert.equal(accepted.outcome, 'accepted');
    for (const mode of ['legacy', 'transition']) {
        await database('issue_dispatch_mode').where({ id: 1 }).update({ mode });
        await new Promise(resolve => setTimeout(resolve, 65));
        assert.equal(await queue.getJob(accepted.jobId), undefined, `the ${mode} timer must not enqueue durable work`);
    }
    await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    assert.equal((await delivered(accepted.jobId)).data.kind, 'parent');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, 'matrix');
    assert.ok(parent);
    assert.ok(await ledger.completeParent(parent, [{ key: 'agent/base', payload: { generation: 1 } }]));
    const childJob = await database('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first('id');
    assert.deepEqual((await delivered(childJob.id)).data.payload, { generation: 1 });
    const child = await ledger.admit(accepted.identity, childJob.id, 'execution');
    assert.ok(child);
    const notBefore = Date.now() + 60_000;
    const handoff = await ledger.handoffExecution(child, { payload: { generation: 2 }, notBefore, reason: 'rate_limit' });
    assert.equal(handoff.outcome, 'accepted');
    const successor = await delivered(handoff.jobId);
    assert.equal(await successor.getState(), 'delayed');
    assert.equal(successor.data.notBefore, notBefore);
    assert.deepEqual(successor.data.payload, { generation: 2 });
    clearInterval(timer);
    await publisher.sweep(ledger);
    assert.deepEqual(errors, [], 'publication must not need any other reconciler');
});
