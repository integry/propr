import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import knex from 'knex';
import { up as ledgerMigration } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as effectsMigration } from '../src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as retryMigration } from '../src/db/migrations/20261211004000_record_issue_dispatch_provider_retries.js';
import { up as restartMigration } from '../src/db/migrations/20261211007000_record_issue_dispatch_restart_evidence.js';
import { createIssueDispatchTerminalReceipts } from '../../../src/jobs/durableIssueDispatchTerminalReceipt.js';
import { taskIntentIssueRef } from '../src/services/taskIntentIssueRef.js';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';
import { currentDispatchProcessIdentity, issueDispatchProcessStatus, type DispatchProcessIdentity } from '../src/queue/issueDispatchProcessProof.js';
import { attestIssueDispatchRestart, inspectHeldIssueDispatches, recoverInterruptedIssueDispatch } from '../src/queue/issueDispatchRestart.js';

const worker: DispatchProcessIdentity = { pid: 42, start: '100', pidNamespace: 'pid:[1]', bootId: '01234567-89ab-cdef-0123-456789abcdef' };
const stopped = async () => 'stopped' as const;
const unknown = async () => 'unknown' as const;
const absentTask = async () => null;

async function fixture(t: TestContext) {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
    t.after(() => db.destroy());
    await ledgerMigration(db); await effectsMigration(db); await retryMigration(db); await restartMigration(db);
    await db.schema.createTable('tasks', table => {
        table.text('task_id').primary(); table.text('job_id').unique(); table.text('initial_job_data'); table.text('repository');
    });
    await db.schema.createTable('task_history', table => {
        table.increments('history_id'); table.text('task_id'); table.text('state'); table.text('reason'); table.text('timestamp'); table.text('metadata');
    });
    await db('issue_dispatch_mode').update({ mode: 'durable' });
    const issue = 'github/42#13';
    const dispatch = issueDispatchLedger(db);
    const accepted = await dispatch.reserve({ issue, requestKey: 'key', jobPrefix: 'issue-42-13', observedGeneration: 0,
        intent: {}, parentPayload: { durableFollowup: { body: 'Do not blindly post this.' } } });
    assert.equal(accepted.outcome, 'accepted');
    const parent = await dispatch.admit(accepted.identity, accepted.jobId, 'runner-parent');
    assert.ok(parent);
    const child = async () => {
        assert.ok(await dispatch.completeParent(parent, [{ key: 'an-exact-child', payload: {} }]));
        const job = await db('issue_dispatch_jobs').where({ kind: 'execution' }).first('id');
        const owner = await dispatch.admit(accepted.identity, job.id, 'runner-child');
        assert.ok(owner);
        assert.ok(await dispatch.beginEffects(owner, worker));
        assert.ok(await dispatch.bindTask(owner, 'task'));
        const issueRef = taskIntentIssueRef({ durableDispatchId: owner.identity.dispatch_id }, {
            kind: 'issue', repoOwner: 'owner', repoName: 'repo', number: 13,
        });
        assert.equal(issueRef.durableDispatchId, owner.identity.dispatch_id, 'the real task creation path keeps its occurrence');
        await db('tasks').insert({ task_id: 'task', job_id: owner.jobId, initial_job_data: JSON.stringify(issueRef), repository: 'owner/repo' });
        await db('task_history').insert({ task_id: 'task', state: 'processing', timestamp: new Date().toISOString() });
        return owner;
    };
    return { db, dispatch, parent, child };
}

test('proc proof is exact, with no inference across boot, namespace, permission error or a live matching worker', async () => {
    const scope = async () => ({ ...worker, pid: 2 });
    assert.equal(await issueDispatchProcessStatus(worker, { scope, stat: async () => ({ pid: 42, start: '100', state: 'S' }) }), 'alive');
    assert.equal(await issueDispatchProcessStatus(worker, { scope, stat: async () => ({ pid: 42, start: '101', state: 'S' }) }), 'stopped');
    assert.equal(await issueDispatchProcessStatus(worker, { scope, stat: async () => ({ pid: 42, start: '100', state: 'Z' }) }), 'stopped');
    assert.equal(await issueDispatchProcessStatus(worker, { scope, stat: async () => 'absent' }), 'stopped');
    assert.equal(await issueDispatchProcessStatus(worker, { scope, stat: async () => null }), 'unknown');
    for (const changed of [{ pidNamespace: 'pid:[2]' }, { bootId: 'something different' }]) {
        assert.equal(await issueDispatchProcessStatus(worker, {
            scope: async () => ({ ...worker, ...changed }), stat: async () => assert.fail('must not inspect a foreign worker'),
        }), 'unknown');
    }
});

test('real exited process proves exact stopped worker in the same Linux proc scope', { skip: process.platform !== 'linux' }, async t => {
    const scope = await currentDispatchProcessIdentity();
    if (!scope) return t.skip('proc view is not verifiably in the caller PID namespace');
    const processToStop = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000);']);
    const exit = once(processToStop, 'exit');
    try {
        assert.ok(processToStop.pid);
        const running = await readFile(`/proc/${processToStop.pid}/stat`, 'utf8');
        const start = running.slice(running.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
        const owner = { ...scope, pid: processToStop.pid, start };
        assert.equal(await issueDispatchProcessStatus(owner), 'alive');
        processToStop.kill('SIGTERM');
        await exit;
        assert.equal(await issueDispatchProcessStatus(owner), 'stopped');
    } finally { processToStop.kill('SIGTERM'); await exit; }
});

test('parent restart is exactly fenced and does not erase the ambiguous follow-up checkpoint', async t => {
    const { db, dispatch, parent } = await fixture(t);
    await dispatch.beginEffects(parent, worker);
    const checkpoint = { retryCommentId: undefined, durableFollowup: { body: 'Do not blindly post this.', commentStarted: true } };
    await dispatch.saveRuntimePayload(parent, checkpoint);
    assert.equal(await recoverInterruptedIssueDispatch(db, parent, { workerStatus: unknown, prepareTask: absentTask }), 'held');
    const results = await Promise.all([0, 1].map(() => recoverInterruptedIssueDispatch(db, parent, { workerStatus: stopped, prepareTask: absentTask })));
    assert.deepEqual(results.sort(), ['requeued', 'stale']);
    assert.equal(await dispatch.saveRuntimePayload(parent, {}), false, 'old claim cannot overwrite the checkpoint');
    const replay = await dispatch.claimDelivery(parent.identity, parent.jobId, 'parent', 'runner-parent');
    assert.deepEqual(replay?.payload, JSON.parse(JSON.stringify(checkpoint)));
});

test('proof that the worker stopped is not proof its runtime stopped; then settle existing terminal history exactly once', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    assert.equal(await dispatch.recordExecutionStart(owner, true), true);
    let taskProbes = 0;
    const dependencies = { workerStatus: stopped, prepareTask: async () => { taskProbes++; return null; } };
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'held');
    assert.equal(taskProbes, 0);
    assert.equal(await dispatch.recordExecutionStop(owner), true);
    const result = await db('task_history').insert({ task_id: 'task', state: 'completed', metadata: JSON.stringify({ prResult: { status: 'complete_with_pr', prCreated: true, prNumber: 104, prUrl: 'https://github.com/Owner/Repo/pull/104' } }) }, ['history_id']);
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'settled');
    assert.equal(taskProbes, 0, 'SQL terminal output takes precedence over stale Redis');
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'stale');
    assert.equal((await db('issue_dispatch_jobs').where({ id: owner.jobId }).first()).state, 'completed');
    assert.equal((await db('issue_dispatch_jobs').where({ id: owner.jobId }).first()).reason, 'complete_with_pr:104');
    const terminal = await db('task_history').where({ task_id: 'task' }).orderBy('history_id', 'desc').first();
    assert.equal(terminal.history_id, result[0].history_id);
    assert.equal(JSON.parse(terminal.metadata).prResult.prNumber, 104);
});

test('a stopped implementation with an exact publication checkpoint is redriven without terminalizing its task', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    const raw = {
        repoOwner: 'owner', repoName: 'repo', number: 13,
        issuePublication: { taskId: 'task', repository: 'owner/repo', issueNumber: 13,
            commit: { commitHash: 'a'.repeat(40) }, pullRequestNumber: 104, boundVerificationFailures: 2 },
    };
    assert.ok(await dispatch.recordExecutionStart(owner, true));
    assert.ok(await dispatch.saveRuntimePayload(owner, raw));
    const dependencies = { workerStatus: stopped, prepareTask: async () => assert.fail('publication never terminalizes the existing task on recovery') };
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'held', 'a dead worker alone is not a stopped agent');
    assert.ok(await dispatch.recordExecutionStop(owner));
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, { ...dependencies, workerStatus: unknown }), 'held');
    const results = await Promise.all([0, 1].map(() => recoverInterruptedIssueDispatch(db, owner, dependencies)));
    assert.deepEqual(results.sort(), ['requeued', 'stale']);
    assert.equal(await dispatch.saveRuntimePayload(owner, {}), false, 'the previous owner cannot remove the checkpoint');
    const resumed = await dispatch.claimDelivery(owner.identity, owner.jobId, 'execution', 'runner-child');
    assert.deepEqual(resumed?.payload, raw);
    assert.deepEqual(await db('task_history').pluck('state'), ['processing']);
});

test('a stopped publication successor cannot replay a task cancelled before successor binding', async t => {
    const { db, dispatch, child } = await fixture(t);
    const original = await child();
    const raw = {
        repoOwner: 'owner', repoName: 'repo', number: 13,
        issuePublication: { taskId: 'task', repository: 'owner/repo', issueNumber: 13, commit: { commitHash: 'a'.repeat(40) } },
    };
    const next = { payload: raw, notBefore: 0, reason: 'github_cooldown' };
    const handoff = await dispatch.handoffExecution(original, next);
    assert.ok(handoff.outcome === 'accepted');
    assert.deepEqual(await dispatch.handoffExecution(original, next), { outcome: 'replay', jobId: handoff.jobId });
    const owner = await dispatch.admit(original.identity, handoff.jobId, 'runner-publication');
    assert.ok(owner);
    assert.ok(await dispatch.beginEffects(owner, worker));
    await db('task_history').insert({ task_id: 'task', state: 'cancelled', metadata: JSON.stringify({ terminalReason: 'cancelled_issue_closed' }) });
    const dependencies = { workerStatus: stopped, prepareTask: async () => assert.fail('known terminal task must not be re-opened') };
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'settled');
    assert.deepEqual(await db('issue_dispatch_jobs').where({ id: handoff.jobId }).first('state', 'reason'), {
        state: 'failed', reason: 'cancelled_issue_closed',
    });
    assert.equal(await dispatch.claimDelivery(owner.identity, handoff.jobId, 'execution', 'runner-publication'), null);
    assert.deepEqual(await db('task_history').orderBy('history_id').pluck('state'), ['processing', 'cancelled']);
});

test('only an exact no-launch withdrawal exit permits reconciliation while the worker is still alive', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    const dependencies = { workerStatus: async () => 'alive' as const, prepareTask: absentTask };
    assert.equal(await dispatch.finish(owner, 'withdrawal_interrupted', 'foreign-task'), false);
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'live');
    assert.equal(await dispatch.finish(owner, 'withdrawal_interrupted', 'task'), true);
    assert.equal(await dispatch.allowRetry(owner), false, 'a retired guard cannot reopen admission');
    assert.equal(await dispatch.recordExecutionStart(owner, true), false, 'the retired claim cannot launch');
    assert.equal(await dispatch.finish(owner, 'completed'), false);
    assert.equal(await dispatch.claimDelivery(owner.identity, owner.jobId, 'execution', 'runner-child'), null);
    const outcomes = await Promise.all([0, 1].map(() => recoverInterruptedIssueDispatch(db, owner, dependencies)));
    assert.deepEqual(outcomes.sort(), ['settled', 'stale']);
    assert.deepEqual(await db('task_history').orderBy('history_id').pluck('state'), ['processing', 'failed']);
    assert.deepEqual(await db('issue_dispatch_jobs').where({ id: owner.jobId }).first('state', 'reason'), {
        state: 'failed', reason: 'withdrawal_interrupted',
    });
});

test('an interrupted guard retains a cancelled task’s exact issue-closed receipt, not just its exit', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    await db('task_history').insert({ task_id: 'task', state: 'cancelled', metadata: JSON.stringify({ terminalReason: 'cancelled_issue_closed' }) });
    assert.ok(await dispatch.finish(owner, 'withdrawal_interrupted', 'task'));
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, {
        workerStatus: async () => 'alive', prepareTask: async () => assert.fail('the SQL cancellation is already durable'),
    }), 'settled');
    assert.deepEqual(await db('issue_dispatch_jobs').where({ id: owner.jobId }).first('state', 'reason'), {
        state: 'failed', reason: 'preflight: cancelled_issue_closed',
    });
});

test('restart retains a recovered issue closure only for explicit cancellation evidence', async t => {
    for (const [label, state, terminalReason, reason] of [
        ['closed', 'cancelled', 'cancelled_issue_closed', 'cancelled_issue_closed'],
        ['other withdrawal', 'cancelled', 'cancelled_label_removed', 'worker_interrupted_and_reconciled'],
        ['failed, not cancelled', 'failed', 'cancelled_issue_closed', 'worker_interrupted_and_reconciled'],
    ] as const) await t.test(label, async subtest => {
        const { db, child } = await fixture(subtest);
        const owner = await child();
        assert.equal(await recoverInterruptedIssueDispatch(db, owner, {
            workerStatus: stopped, prepareTask: async () => ({ state, metadata: { terminalReason } }),
        }), 'settled');
        assert.deepEqual(await db('issue_dispatch_jobs').where({ id: owner.jobId }).first('state', 'reason'), { state: 'failed', reason });
    });
});

test('a withdrawal checkpoint cannot be issued over a launched runtime', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    assert.equal(await dispatch.recordExecutionStart(owner, true), true);
    assert.equal(await dispatch.finish(owner, 'withdrawal_interrupted', 'task'), false);
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, { workerStatus: stopped, prepareTask: absentTask }), 'held');
});

test('a proved no-launch boundary finalizes only its exact task and never enqueues another child', async t => {
    const { db, child } = await fixture(t);
    const owner = await child();
    const dependencies = { workerStatus: stopped, prepareTask: absentTask };
    await db('tasks').update({ initial_job_data: JSON.stringify({ durableDispatchId: 'newer-occurrence' }) });
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'held');
    assert.equal((await db('task_history').first()).state, 'processing');
    await db('tasks').update({ initial_job_data: JSON.stringify({ durableDispatchId: owner.identity.dispatch_id }) });
    const results = await Promise.all([0, 1].map(() => recoverInterruptedIssueDispatch(db, owner, dependencies)));
    assert.deepEqual(results.sort(), ['settled', 'stale']);
    assert.deepEqual((await db('task_history').orderBy('history_id')).map(row => row.state), ['processing', 'failed']);
    assert.equal((await db('issue_dispatch_jobs').where({ kind: 'execution' })).length, 1);
});

test('attestation needs an exact claim, does not mutate live work, and cannot be reused after a parent redrives', async t => {
    const { db, dispatch, parent } = await fixture(t);
    await dispatch.beginEffects(parent, await currentDispatchProcessIdentity());
    const [live] = await inspectHeldIssueDispatches(db);
    if (await currentDispatchProcessIdentity()) {
        assert.equal(await attestIssueDispatchRestart(db, { ...live, reference: 'incident-1' }), false);
    }
    await db('issue_dispatch_jobs').where({ id: parent.jobId }).update({ effects_owner: null });
    assert.equal(await attestIssueDispatchRestart(db, { ...live, claim: 'a'.repeat(64), reference: 'incident-1' }), false);
    assert.equal(await attestIssueDispatchRestart(db, { ...live, reference: 'incident-1' }), true);
    assert.equal((await db('issue_dispatch_jobs').where({ id: parent.jobId }).first()).state, 'running');
    assert.equal(await recoverInterruptedIssueDispatch(db, parent, { workerStatus: unknown, prepareTask: absentTask }), 'requeued');
    assert.equal((await db('issue_dispatch_restart_receipts').first()).reference, 'incident-1');
    const next = await dispatch.admit(parent.identity, parent.jobId, 'runner-parent');
    assert.ok(next);
    await dispatch.beginEffects(next, null);
    assert.equal(await attestIssueDispatchRestart(db, { ...live, reference: 'cannot-reuse' }), false);
    assert.equal(await recoverInterruptedIssueDispatch(db, next, { workerStatus: unknown, prepareTask: absentTask }), 'held');
});

test('attested retirement terminals only the interrupted parent without submitting a comment or registering a child', async t => {
    const { db, dispatch, parent } = await fixture(t);
    await dispatch.beginEffects(parent, null);
    await dispatch.saveRuntimePayload(parent, { durableFollowup: { commentStarted: true } });
    const [claim] = await inspectHeldIssueDispatches(db);
    const preparation = { workerStatus: unknown, prepareTask: async () => assert.fail('parent retirement must not mutate tasks') };
    assert.equal(await attestIssueDispatchRestart(db, { ...claim, reference: 'incident-2', retireParent: true }), true);
    assert.deepEqual((await Promise.all([0, 1].map(() => recoverInterruptedIssueDispatch(db, parent, preparation)))).sort(),
        ['settled', 'stale']);
    const records = await db('issue_dispatch_jobs').where({ dispatch_id: parent.identity.dispatch_id });
    assert.equal(records.length, 1);
    assert.equal(records[0].state, 'failed');
    assert.equal(JSON.parse(records[0].runtime_payload).durableFollowup.commentStarted, true);
    assert.equal((await db('issue_dispatch_restart_receipts').first()).resolution, 'retire_parent');
    assert.equal(await dispatch.admit(parent.identity, parent.jobId, 'runner-parent'), null);
});

test('failed terminal task write leaves the exact dispatch owned and recoverable', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    const dependencies = { workerStatus: stopped, prepareTask: absentTask };
    await db.raw("CREATE TRIGGER fail_recovered_task BEFORE INSERT ON task_history WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'injected terminal write failure'); END");
    await assert.rejects(recoverInterruptedIssueDispatch(db, owner, dependencies), /injected terminal write failure/);
    assert.equal((await db('issue_dispatch_jobs').where({ id: owner.jobId }).first()).state, 'running');
    assert.equal((await dispatch.unsettled())[0].dispatch_id, owner.identity.dispatch_id);
    await db.raw('DROP TRIGGER fail_recovered_task');
    assert.equal(await recoverInterruptedIssueDispatch(db, owner, dependencies), 'settled');
    assert.equal((await db('task_history').where({ state: 'failed' })).length, 1);
});

test('restart preserves only proven terminal PR, blocker and no-change dispositions', async t => {
    const pr = { prCreated: true, prNumber: 104, prUrl: 'https://github.com/owner/repo/pull/104' };
    const cases = [
        ['partial PR', 'completed', { status: 'partial_with_pr', ...pr }, 'completed', 'partial_with_pr:104'],
        ['published PR followed by agent failure', 'failed', { status: 'claude_processing_failed', ...pr }, 'completed', 'partial_with_pr:104'],
        ['another repository', 'completed', { status: 'complete_with_pr', ...pr, prUrl: 'https://github.com/org/other/pull/104' }, 'completed', 'reconciled_completed_task'],
        ['different PR number', 'completed', { status: 'complete_with_pr', ...pr, prNumber: 14 }, 'completed', 'reconciled_completed_task'],
        ['noncanonical lookalike PR URL', 'completed', { status: 'complete_with_pr', ...pr, prUrl: 'https://example.net/owner/repo/pull/104' }, 'completed', 'reconciled_completed_task'],
        ['reported blocker', 'completed', { status: 'blocked', terminalReason: 'blocked', prCreated: false }, 'failed', 'blocked'],
        ['no change without verified merge disposition', 'completed', { status: 'claude_success_no_changes', claudeSuccess: true, prCreated: false }, 'completed', 'claude_success_no_changes'],
        ['agent failed without PR', 'failed', { status: 'claude_processing_failed', claudeSuccess: false, prCreated: false }, 'failed', 'claude_processing_failed'],
    ] as const;
    for (const [label, state, prResult, jobState, jobReason] of cases) await t.test(label, async subtest => {
        const { db, child } = await fixture(subtest);
        const owner = await child();
        await db('task_history').insert({ task_id: 'task', state, metadata: JSON.stringify({ prResult }) });
        assert.equal(await recoverInterruptedIssueDispatch(db, owner, {
            workerStatus: stopped, prepareTask: async () => assert.fail('known terminal history must not be rewritten'),
        }), 'settled');
        const result = await db('issue_dispatch_jobs').where({ id: owner.jobId }).first('state', 'reason');
        assert.deepEqual(result, { state: jobState, reason: jobReason });
    });
});

test('same live executor repairs the exact verified terminal SQLite write only after its callback exits', async t => {
    const { db, dispatch, child } = await fixture(t);
    const owner = await child();
    const actualWorker = await currentDispatchProcessIdentity();
    if (actualWorker) await db('issue_dispatch_jobs').where({ id: owner.jobId }).update({ effects_owner: JSON.stringify(actualWorker) });
    assert.equal(await dispatch.recordExecutionStart(owner, true), true);
    assert.equal(await dispatch.recordExecutionStop(owner), true);
    const receipts = createIssueDispatchTerminalReceipts();
    const anotherExecutor = createIssueDispatchTerminalReceipts();
    const finish = dispatch.finish;
    // The real SQLite terminal CAS fails even after agent stop was persisted.
    await db.raw("CREATE TRIGGER fail_terminal_cas BEFORE UPDATE OF state ON issue_dispatch_jobs WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'injected terminal CAS failure'); END");
    let entered!: () => void;
    let exit!: () => void;
    const caught = new Promise<void>(resolve => { entered = resolve; });
    const stillInCallback = new Promise<void>(resolve => { exit = resolve; });
    const old = receipts.run(owner, finish, async write => {
        try {
            await write('completed', 'complete_with_pr:104');
        } catch (error) {
            entered();
            await stillInCallback;
            throw error;
        }
    });
    const rejected = assert.rejects(old, /injected terminal CAS failure/);
    await caught;
    try {
        await receipts.drain(async () => assert.fail('shutdown cannot certify a callback still running'), () => assert.fail('unexpected drain'));
        assert.equal(await receipts.replay(owner, finish), 'missing', 'callback is still running');
        await db.raw('DROP TRIGGER fail_terminal_cas');
        assert.equal(await recoverInterruptedIssueDispatch(db, owner, {
            ...(actualWorker ? {} : { workerStatus: async () => 'alive' as const }),
            prepareTask: async () => assert.fail('must not assume a live worker stopped'),
        }), 'live');
    } finally { exit(); }
    await rejected;
    assert.equal(await anotherExecutor.replay(owner, finish), 'missing', 'a second executor has no positive evidence');
    assert.equal(await receipts.replay({ ...owner, jobId: 'other-job' }, finish), 'missing', 'claim token alone is insufficient');
    assert.equal(await receipts.replay({ ...owner, identity: { ...owner.identity, generation: owner.identity.generation + 1 } }, finish), 'missing');
    const exactJob = () => db('issue_dispatch_jobs').where({ id: owner.jobId }).first('state', 'reason');
    assert.equal((await exactJob()).state, 'running');
    assert.equal(await dispatch.claimDelivery(owner.identity, owner.jobId, 'execution', 'runner-child'), null,
        'transport retry alone cannot finish the already-owned claim');
    assert.equal(await receipts.replay(owner, finish), 'settled');
    assert.deepEqual(await exactJob(), { state: 'completed', reason: 'complete_with_pr:104' });
    assert.equal(await receipts.replay(owner, finish), 'missing');
    assert.equal((await db('issue_dispatch_jobs').where({ kind: 'execution' })).length, 1, 'there was no child relaunch');
});

test('same-executor cache is bounded and retains nothing for stale CAS or provider-handoff failures', async t => {
    const { dispatch, child } = await fixture(t);
    const owner = await child();
    const receipts = createIssueDispatchTerminalReceipts(1);
    const finish = () => Promise.reject(new Error('database closed'));
    await assert.rejects(receipts.run(owner, finish, write => write('failed', 'test')), /database closed/);
    const successor = { ...owner, token: 'different-token' };
    await assert.rejects(receipts.run(successor, finish, write => write('failed', 'test')), /database closed/);
    assert.equal(await receipts.replay(owner, dispatch.finish), 'missing', 'bounded cache cannot infer a decision for an evicted receipt');
    assert.equal(await receipts.replay(successor, dispatch.finish), 'stale');
    assert.equal(await receipts.replay(successor, dispatch.finish), 'missing');
    await assert.rejects(receipts.run(owner, finish, async () => { throw new Error('provider handoff failed without a terminal result'); }),
        /provider handoff failed/);
    assert.equal(await receipts.replay(owner, dispatch.finish), 'missing');
});
