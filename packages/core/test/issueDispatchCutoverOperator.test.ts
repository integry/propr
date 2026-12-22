import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex from 'knex';
import { Queue } from 'bullmq';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';
import { recoverInterruptedIssueDispatch } from '../src/queue/issueDispatchRestart.js';
import { inspectPendingFollowups, retirePendingFollowup } from '../src/queue/issueDispatchPendingFollowup.js';
import { currentDispatchProcessIdentity } from '../src/queue/issueDispatchProcessProof.js';
import { publishOwnedFollowup } from '../../../src/jobs/durableIssueFollowupComment.js';
import { activateIssueDispatchCutover, inspectDurableDispatchWork, lockIssueDispatchForCutover, prepareIssueDispatchCutover, readIssueDispatchMode,
    rollbackIssueDispatch, type ReadQueue } from '../src/queue/issueDispatchCutover.js';
import { addCutoverLegacyFixture, dispatchMigrations } from './fixtures/issueDispatchCutover.js';
import { parseCutoverArgs } from '../../../scripts/issue-dispatch-cutover.js';

const proof = { producersStopped: true, executionsReconciled: true };
const empty = { toKey: (key: string) => key, getBackend: () => ({ client: Promise.resolve({ llen: async () => 0 }) }), isPaused: async () => true, getJobs: async () => [] };
async function setup(t: TestContext, applied = dispatchMigrations.length) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-cutover-operator-'));
    const filename = join(dir, 'test.sqlite');
    const db = knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true });
    t.after(async () => { await db.destroy(); await rm(dir, { recursive: true, force: true }); });
    await addCutoverLegacyFixture(db);
    for (const migration of dispatchMigrations.slice(0, applied)) await migration.up(db);
    return { db, filename };
}

test('operator defaults to read-only status; both distinct acknowledgements required for every change', () => {
    assert.equal(parseCutoverArgs([]).command, 'status');
    for (const args of [['activate'], ['rollback', '--all-instances-stopped'], ['abort', '--all-instances-stopped', '--all-instances-stopped'],
        ['activate', '--force'], ['status', '--all-executions-reconciled']]) assert.throws(() => parseCutoverArgs(args));
    assert.deepEqual(parseCutoverArgs(['abort', '--all-executions-reconciled', '--all-instances-stopped']).proof, proof);
});

test('abort and rollback require the exact mode and an externally fenced, continuously paused queue', async t => {
    const { db } = await setup(t);
    assert.ok(await lockIssueDispatchForCutover(db));
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'not_locked');
    for (const missing of [{ ...proof, executionsReconciled: false }, { ...proof, producersStopped: false }]) {
        assert.equal((await rollbackIssueDispatch(db, empty, missing, 'transition')).state, 'not_quiesced');
    }
    let checks = 0;
    assert.equal((await activateIssueDispatchCutover(db, { ...empty, isPaused: async () => ++checks === 1 }, proof)).state, 'not_quiesced');
    assert.equal(await readIssueDispatchMode(db), 'transition');
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'transition')).state, 'legacy_restored');
    assert.equal(await readIssueDispatchMode(db), 'legacy');
});

test('rollback blocks on detached versioned/legacy Redis jobs and SQLite ownership even after Redis retention', async t => {
    const { db } = await setup(t);
    await lockIssueDispatchForCutover(db);
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'activated');
    for (const [name, expected] of [['dispatchIssueV3', 'versioned_deliveries'], ['processGitHubIssue', 'blocked']]) {
        const queue = { ...empty, getJobs: async () => [{ id: 'only-a-child', name, data: {} }] } as unknown as ReadQueue;
        assert.equal((await rollbackIssueDispatch(db, queue, proof, 'durable')).state, expected);
    }
    await db('issue_dispatch_attempts').insert({ id: 'dispatch', issue: 'example#1', generation: 1, request_key: 'req', intent: '{}' });
    await db('issue_dispatch').insert({ issue: 'example#1', generation: 1, dispatch_id: 'dispatch' });
    await db('issue_dispatch_jobs').insert({ id: 'job', dispatch_id: 'dispatch', execution_key: 'child:1', kind: 'execution',
        payload: '{}', state: 'running', task_key: 'task', run_key: 'run', claim_token: 'private-token', effects_started_at: 20,
        reason: 'runner state unknown' });
    const blocked = await rollbackIssueDispatch(db, empty, proof, 'durable');
    assert.equal(blocked.state, 'durable_work');
    const inv = await inspectDurableDispatchWork(db);
    assert.equal(inv.jobs[0].reason, 'runner state unknown');
    assert.equal(inv.jobs[0].task_key, 'task');
    assert.ok(!JSON.stringify(inv).includes('private-token'));
    // Critically, a detached running occurrence also blocks even without an occupied slot.
    await db('issue_dispatch').update({ dispatch_id: null });
    await db('issue_dispatch_attempts').update({ settled_at: 30 });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'durable_work');
    await db('issue_dispatch_jobs').update({ state: 'failed' });
    await db('issue_dispatch_refusal_reports').insert({ dispatch_id: 'dispatch', repository: 'owner/repo', issue_number: 1, reason: 'disk' });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'durable_work');
    await db('issue_dispatch_refusal_reports').update({ delivered_at: 40 });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_restored');
    assert.ok(await db('issue_dispatch_attempts').where({ id: 'dispatch' }).first(), 'historical receipt survives rollback');
});

test('unexpected durable activity after a staged lock cannot be abandoned by aborting or finishing cutover', async t => {
    const { db } = await setup(t);
    assert.equal((await prepareIssueDispatchCutover(db, empty, proof)).state, 'locked');
    await db('issue_dispatch_attempts').insert({ id: 'legacy-writer-race', issue: 'example#2', generation: 1, request_key: 'req', intent: '{}' });
    for (const result of [
        await rollbackIssueDispatch(db, empty, proof, 'transition'),
        await activateIssueDispatchCutover(db, empty, proof),
    ]) assert.equal(result.state, 'durable_work');
    assert.equal(await readIssueDispatchMode(db), 'transition');
    assert.equal((await db('issue_dispatch_attempts').where({ id: 'legacy-writer-race' }).first()).settled_at, null);
});

test('a partial dispatch upgrade cannot lock legacy intake or activate an unusable protocol', async t => {
    // At this point the empty ledger and effects columns exist, but even
    // the first label reservation would need a table not yet installed.
    const { db } = await setup(t, 3);
    for (const migration of dispatchMigrations.slice(3)) {
        await assert.rejects(prepareIssueDispatchCutover(db, empty, proof), /no such (?:column|table)/);
        assert.equal(await readIssueDispatchMode(db), 'legacy');
        await migration.up(db);
    }
    assert.equal((await prepareIssueDispatchCutover(db, empty, proof)).state, 'locked');
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'activated');
    const result = await issueDispatchLedger(db).reserve({
        issue: 'github/issue/1', requestKey: 'github-label:1', observedGeneration: 0,
        jobPrefix: 'issue-org-repo-1', intent: {}, parentPayload: {}, requireDurable: true,
    });
    assert.equal(result.outcome, 'accepted');
});

test('the final activation rechecks label receipts even when later migrations are present', async t => {
    const { db } = await setup(t);
    assert.equal((await prepareIssueDispatchCutover(db, empty, proof)).state, 'locked');
    await db.schema.dropTable('issue_dispatch_label_receipts');
    await assert.rejects(activateIssueDispatchCutover(db, empty, proof), /no such table: issue_dispatch_label_receipts/);
    assert.equal(await readIssueDispatchMode(db), 'transition');
});

test('a missing migration raises an error and does not change mode', async t => {
    const { db } = await setup(t);
    await lockIssueDispatchForCutover(db);
    await db.schema.dropTable('issue_dispatch_refusal_reports');
    await assert.rejects(activateIssueDispatchCutover(db, empty, proof), /no such table/);
    assert.equal(await readIssueDispatchMode(db), 'transition');
});

test('local evidence blocks an empty queue with a stopped parent and no authoritative terminal result', async t => {
    const { db } = await setup(t);
    await db('tasks').insert({ task_id: 'detached', task_type: 'issue', repository: 'org/repo', issue_number: 1 });
    await db('task_submissions').insert({ id: 'initial', repository: 'org/repo', issue_number: 2, state: 'queued' });
    await db('plan_issues').insert({ id: 7, repository: 'org/repo', issue_number: 3, status: 'processing' });
    assert.equal((await prepareIssueDispatchCutover(db, empty, proof)).state, 'legacy_work');
    assert.equal(await readIssueDispatchMode(db), 'legacy', 'ordinary drain can continue');
    // Simulate conflicting evidence appearing after the gate was locked.
    await lockIssueDispatchForCutover(db);
    const blocked = await activateIssueDispatchCutover(db, empty, proof);
    assert.equal(blocked.state, 'legacy_work');
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'transition')).state, 'legacy_work');
    assert.equal(blocked.work.submissions[0].id, 'initial');
    assert.equal(blocked.work.tasks[0].state, null);
    assert.equal(blocked.work.plans[0].id, 7);
    await db('task_history').insert([{ task_id: 'detached', state: 'completed' }, { task_id: 'detached', state: 'processing' }]);
    await db('task_submissions').update({ state: 'failed' });
    await db('plan_issues').update({ status: 'merged' });
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'legacy_work');
    await db('task_history').insert({ task_id: 'detached', state: 'failed' });
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'activated');
});

const redisPort = Number(process.env.PROPR_TEST_REDIS_PORT
    ?? (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1' ? process.env.REDIS_PORT ?? 6379 : undefined));
const redisHost = process.env.REDIS_HOST ?? '127.0.0.1';
async function cliDeployment(t: TestContext) {
    const { db, filename } = await setup(t);
    const queue = new Queue('test-dispatch-cutover-' + randomUUID(), { connection: { host: redisHost, port: redisPort } });
    t.after(async () => { await queue.obliterate({ force: true }); await queue.close(); });
    const env = { ...process.env, DB_FILENAME: filename, REDIS_HOST: redisHost, REDIS_PORT: String(redisPort), GITHUB_ISSUE_QUEUE_NAME: queue.name };
    const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, ['--import', 'tsx',
        new URL('../../../scripts/issue-dispatch-cutover.ts', import.meta.url).pathname, ...args], { env })).stdout);
    const flags = ['--all-instances-stopped', '--all-executions-reconciled'];
    return { db, queue, cli, flags };
}

async function seedHeldRefusal(db: ReturnType<typeof knex>) {
    await db('issue_dispatch_attempts').insert({ id: 'refused', issue: 'example#1', generation: 1, request_key: 'r', intent: '{}', settled_at: 20 });
    const report = { dispatch_id: 'refused', repository: 'owner/repo', issue_number: 1, reason: 'disk', send_claim: randomUUID() };
    await db('issue_dispatch_refusal_reports').insert(report);
    return report;
}

test('operator CLI describes, activates and rolls back only an isolated paused SQLite/BullMQ deployment',
    { skip: !redisPort, timeout: 30_000 }, async t => {
        const { db, queue, cli, flags } = await cliDeployment(t);
        assert.equal((await cli()).mode, 'legacy');
        await assert.rejects(cli('activate', ...flags), /Command failed/);
        assert.equal(await readIssueDispatchMode(db), 'legacy');
        await queue.pause();
        assert.equal((await cli('activate', ...flags)).state, 'activated');
        await queue.add('dispatchIssueV3', {}, { delay: 600_000 });
        await assert.rejects(cli('rollback', ...flags), /Command failed/);
        assert.equal((await cli('status')).queueSnapshot.state, 'versioned_deliveries');
        await queue.clean(0, 100, 'delayed'); // fixture only
        assert.equal((await cli('rollback', ...flags)).state, 'legacy_restored');
        assert.equal(await queue.isPaused(), true);
        assert.equal((await cli('activate', ...flags)).state, 'activated');
        const ledger = issueDispatchLedger(db);
        const accepted = await ledger.reserve({ issue: 'example#12', jobPrefix: 'issue-12', requestKey: 'example',
            observedGeneration: 0, parentPayload: {}, intent: {} });
        assert.equal(accepted.outcome, 'accepted');
        const held = await ledger.admit(accepted.identity, accepted.jobId, 'runner-parent');
        assert.ok(held);
        await ledger.beginEffects(held, null);
        const [claim] = (await cli('status')).heldClaims;
        assert.equal(claim.jobId, held.jobId);
        assert.notEqual(claim.claim, held.token, 'status never discloses the live fencing token');
        await queue.resume();
        await assert.rejects(cli('retire-parent', claim.dispatchId, claim.jobId, claim.claim, 'incident-3', ...flags), /Pause the issue queue/);
        await queue.pause();
        assert.equal((await cli('retire-parent', claim.dispatchId, claim.jobId, claim.claim, 'incident-3', ...flags)).state, 'attested');
        assert.equal((await cli('status')).heldClaims[0].attestedResolution, 'retire_parent');
        assert.equal(await recoverInterruptedIssueDispatch(db, held, { prepareTask: async () => assert.fail('parent has no task') }), 'settled');
        assert.equal(await queue.isPaused(), true, 'operator attestation never resumes application intake');
    });

test('refusal CLI requires a paused queue and the exact fingerprint from read-only status',
    { skip: !redisPort, timeout: 30_000 }, async t => {
        const { db, queue, cli, flags } = await cliDeployment(t);
        await db('issue_dispatch_mode').update({ mode: 'durable' });
        const report = await seedHeldRefusal(db);
        const [refusal] = (await cli('status')).heldRefusals;
        assert.equal(refusal.dispatchId, report.dispatch_id);
        assert.ok(!JSON.stringify(refusal).includes(report.send_claim));
        const args = ['attest-refusal-not-sent', refusal.dispatchId, refusal.claim, 'incident-4', ...flags];
        assert.throws(() => parseCutoverArgs(args.slice(0, -1)));
        assert.throws(() => parseCutoverArgs([...args, '--force']));
        await assert.rejects(cli(...args), /Pause the issue queue/);
        await queue.pause();
        assert.equal((await cli(...args)).state, 'non_delivery_attested');
        assert.equal((await cli('status')).heldRefusals[0].nonDeliveryAttested, true);
        await assert.rejects(cli(...args), /already attested/);
        assert.equal(await queue.isPaused(), true, 'operator attestation never resumes application intake');
    });

async function seedReadbackWait(db: ReturnType<typeof knex>) {
    await db('issue_dispatch_mode').update({ mode: 'durable' });
    const ledger = issueDispatchLedger(db);
    const body = 'Private retry instructions';
    const userId = '1234';
    const fingerprint = createHash('sha256').update(JSON.stringify([userId, body])).digest('hex');
    const payload = {
        repoOwner: 'org', repoName: 'repo', number: 12, userId, triggeringLabel: 'AI', durableRouteLabels: [],
        durableFollowup: { body }, retryRequesterId: userId, isChildJob: false,
        durableLabels: { add: ['AI'], remove: ['AI-processing', 'AI-waiting'] },
    };
    const accepted = await ledger.reserve({
        issue: 'github/issue/42', jobPrefix: 'issue-12', requestKey: `followup:task:${fingerprint}`, observedGeneration: 0,
        parentPayload: payload, intent: { request: { kind: 'followup', sourceTask: 'task', fingerprint },
            occurrence: { repository: 'org/repo', issueNumber: 12, submission: { id: 's', retryOfTask: 'task' } } },
    });
    assert.equal(accepted.outcome, 'accepted');
    const { identity, jobId } = accepted;
    const owner = await ledger.admit(identity, jobId, jobId);
    assert.ok(owner && await ledger.beginEffects(owner, null));
    const job = {
        data: { ...payload, dispatchId: identity.dispatch_id, durableDispatchId: identity.dispatch_id, issueJobAdmitted: true },
        updateData: async (data: unknown) => { assert.ok(await ledger.saveRuntimePayload(owner, data)); },
    };
    assert.equal(await publishOwnedFollowup(job as Parameters<typeof publishOwnedFollowup>[0], identity.dispatch_id, {
        read: async () => undefined, post: async () => { throw new Error('No response'); },
    }), false);
    assert.ok(await ledger.allowRetry(owner, Date.now() + 60_000));
    return { ledger, identity, jobId, body };
}

test('only an exact pending follow-up read-back can be retired; recovery never treats it as a new claim', async t => {
    const { db } = await setup(t);
    const { identity, jobId, ledger, body } = await seedReadbackWait(db);
    const [item] = await inspectPendingFollowups(db);
    assert.ok(item && !JSON.stringify(item).includes(body));
    const input = { jobId, dispatchId: identity.dispatch_id, claim: item.checkpoint, reference: 'incident-8' };
    const parent = () => db('issue_dispatch_jobs').where({ id: jobId });
    const saved = await parent().first();
    const runtime = JSON.parse(saved.runtime_payload);
    for (const change of [{ retryCommentId: 321 }, { durableFollowup: { body } }, { durablePlanPreparation: {} },
        { durableProjectedTriggerId: '4' }, { retryRequesterId: 'different' }, { durableDispatchId: 'other' }]) {
        await parent().update({ runtime_payload: JSON.stringify({ ...runtime, ...change }) });
        assert.deepEqual(await inspectPendingFollowups(db), []);
        assert.equal(await retirePendingFollowup(db, input), false);
    }
    await parent().update({ runtime_payload: saved.runtime_payload, hold_until: saved.hold_until + 1 });
    assert.equal(await retirePendingFollowup(db, input), false, 'a newer wait changed the checkpoint');
    await parent().update({ hold_until: saved.hold_until });
    await db('issue_dispatch_mode').update({ mode: 'legacy' });
    assert.equal(await retirePendingFollowup(db, input), false);
    await db('issue_dispatch_mode').update({ mode: 'durable' });
    const live = await currentDispatchProcessIdentity();
    if (live) {
        await parent().update({ effects_owner: JSON.stringify(live) });
        const [current] = await inspectPendingFollowups(db);
        assert.equal(await retirePendingFollowup(db, { ...input, claim: current!.checkpoint }), false);
        await parent().update({ effects_owner: null });
    }
    await db('issue_dispatch_jobs').insert({ id: 'child', dispatch_id: identity.dispatch_id,
        execution_key: 'child:1', kind: 'execution', state: 'pending', payload: '{}' });
    assert.deepEqual(await inspectPendingFollowups(db), []);
    assert.equal(await retirePendingFollowup(db, input), false);
    await db('issue_dispatch_jobs').where({ id: 'child' }).delete();
    await db.raw("CREATE TRIGGER audit_fail BEFORE INSERT ON issue_dispatch_restart_receipts BEGIN SELECT RAISE(ABORT, 'no audit'); END");
    await assert.rejects(retirePendingFollowup(db, input), /no audit/);
    assert.equal((await parent().first()).state, 'pending');
    await db.raw('DROP TRIGGER audit_fail');
    assert.equal(await retirePendingFollowup(db, input), true);
    assert.equal(await retirePendingFollowup(db, input), false);
    assert.equal((await parent().first()).runtime_payload, saved.runtime_payload);
    assert.equal((await db('issue_dispatch_restart_receipts').first()).claim_fingerprint, item.checkpoint);
    assert.deepEqual(await ledger.unsettled(), [identity]);
    assert.equal(await issueDispatchLedger(db, () => saved.hold_until + 1).claimDelivery(identity, jobId, 'parent', jobId), null);
    assert.ok(await ledger.settle(identity, async () => {}));
});

test('CLI requires explicit comment reconciliation and a paused queue before retiring a pending follow-up',
    { skip: !redisPort, timeout: 30_000 }, async t => {
        const { db, queue, cli, flags } = await cliDeployment(t);
        const { body, jobId } = await seedReadbackWait(db);
        const status = await cli('status');
        assert.ok(!JSON.stringify(status).includes(body));
        const [item] = status.pendingFollowups;
        const args = ['retire-pending-followup', item.dispatchId, jobId, item.checkpoint, 'incident-8', ...flags];
        assert.throws(() => parseCutoverArgs(args));
        args.push('--comment-reconciled');
        await assert.rejects(cli(...args), /Pause the issue queue/);
        await queue.pause();
        assert.equal((await cli(...args)).state, 'pending_followup_retired');
        assert.equal(await queue.isPaused(), true);
        assert.deepEqual((await cli('status')).pendingFollowups, []);
        assert.equal((await db('issue_dispatch_jobs').first()).reason, 'operator_retired_pending_followup');
        assert.equal((await db('issue_dispatch_restart_receipts').first()).reference, 'incident-8');
    });

test('rollback preserves an exact drained parked plan but refuses a changed occurrence or live runner', async t => {
    const { db } = await setup(t);
    await lockIssueDispatchForCutover(db);
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'activated');
    const plan = { id: 7, draft_id: 'active', repository: 'org/repo', issue_number: 3, status: 'processing',
        task_id: 'durable-blocked-task', updated_at: '2026-12-11 12:00:00' };
    await db('plan_issues').insert(plan);
    await db('issue_dispatch_attempts').insert({ id: 'dispatch', issue: 'example#3', generation: 1, request_key: 'req', intent: '{}', settled_at: 1 });
    await db('tasks').insert({ task_id: plan.task_id, task_type: 'issue', repository: plan.repository, issue_number: plan.issue_number });
    await db('issue_dispatch_parked_plans').insert({ dispatch_id: 'dispatch', plan_issue_id: plan.id, draft_id: plan.draft_id,
        task_id: plan.task_id, revision: plan.updated_at, reason: 'agent_blocked' });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_work', 'latest task unknown');
    await db('task_history').insert({ task_id: plan.task_id, state: 'processing' });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_work', 'latest task still live');
    await db('task_history').insert({ task_id: plan.task_id, state: 'completed' });
    await db('plan_issues').where({ id: plan.id }).update({ updated_at: '2026-12-11 12:02:00' });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_work', 'plan occurrence changed');
    await db('plan_issues').where({ id: plan.id }).update({ updated_at: plan.updated_at });
    await db('plan_issues').insert({ ...plan, id: 8, draft_id: 'history' });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_work', 'another plan is never exempt');
    await db('plan_issues').where({ id: 8 }).update({ status: 'closed' });
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_restored');
    assert.deepEqual(await db('plan_issues').where({ id: plan.id }).first(), { ...plan, issue_dispatch_id: null });
    assert.equal((await db('issue_dispatch_parked_plans').first()).reason, 'agent_blocked');
});

test('owed legacy retries block both cutover checks even if no queue job was ever published', async t => {
    const { db } = await setup(t);
    const owed = {
        id: 21, repo_owner: 'owner', repo_name: 'repo', issue_number: 14, owed_issue: 'owner/repo#14',
        requester_id: 'requester-not-in-inventory', requested_at: 20, published_at: 21,
        publication: 'possible', comment_id: 77, recorded_at: 22,
    };
    await db('issue_retry_request_states').insert(owed);
    const blocked = await prepareIssueDispatchCutover(db, empty, proof);
    assert.equal(blocked.state, 'legacy_work');
    assert.deepEqual(blocked.work.owedRetries, [{
        id: 21, repo_owner: 'owner', repo_name: 'repo', issue_number: 14, publication: 'possible', comment_id: 77, published_at: 21,
    }]);
    assert.equal(await readIssueDispatchMode(db), 'legacy', 'legacy owner can finish reconciliation');
    // Simulate conflicting evidence appearing after the gate was locked.
    await lockIssueDispatchForCutover(db);
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'legacy_work');
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'transition')).state, 'legacy_work');
    // The existing legacy protocol keeps the original durable record and updates its disposition.
    await db('issue_retry_request_states').where({ id: 21 }).update({ owed_issue: null, consumed_at: 23 });
    assert.equal((await activateIssueDispatchCutover(db, empty, proof)).state, 'activated');
    assert.ok(await db('issue_retry_request_states').where({ id: 21 }).first());
});

test('a refusal non-delivery proof permits one exact claim rotation, not automatic retry or rollback', async t => {
    const { db } = await setup(t);
    const { attestRefusalNotSent, inspectHeldRefusals, publishIssueDispatchRefusalReports } =
        await import('../src/services/issueDispatchRefusalOutbox.js');
    const report = await seedHeldRefusal(db);
    const [held] = await inspectHeldRefusals(db);
    const input = { ...held, reference: ' incident-2 ' };
    assert.equal(await attestRefusalNotSent(db, input), false, 'legacy protocol');
    await db('issue_dispatch_mode').update({ mode: 'durable' });
    assert.equal(await attestRefusalNotSent(db, { ...input, claim: 'a'.repeat(64) }), false);
    assert.equal(await attestRefusalNotSent(db, { ...input, dispatchId: 'other' }), false);
    assert.equal(await attestRefusalNotSent(db, { ...input, reference: ' ' }), false);
    let posts = 0;
    const transport = {
        hasMarker: async () => false,
        post: async () => { posts++; throw new Error('second ambiguous send'); },
    };
    const publish = () => publishIssueDispatchRefusalReports(db, transport);
    assert.equal((await publish()).ambiguous, 1, 'absence alone is not proof');
    assert.equal(await attestRefusalNotSent(db, input), true);
    assert.equal(await attestRefusalNotSent(db, input), false);
    assert.equal((await db('issue_dispatch_refusal_reports').first()).send_claim, report.send_claim);
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'durable_work');
    assert.equal((await publishIssueDispatchRefusalReports(db, {
        ...transport, hasMarker: async () => { throw new Error('GitHub unavailable'); },
    })).errors, 1);
    assert.equal(posts, 0, 'must have a fresh, successful marker read');
    await Promise.all([publish(), publish()]);
    assert.equal(posts, 1, 'two sweepers cannot spend the same proof');
    const [next] = await inspectHeldRefusals(db);
    assert.notEqual(next.claim, held.claim);
    assert.equal(next.nonDeliveryAttested, false);
    assert.equal(await attestRefusalNotSent(db, input), false, 'no replay against another claim');
    assert.equal((await publish()).ambiguous, 1);
    assert.equal(posts, 1);
    assert.equal(await attestRefusalNotSent(db, { ...next, reference: 'incident-3' }), true);
    const delivered = await publishIssueDispatchRefusalReports(db, {
        ...transport, post: async () => { posts++; return 'accepted'; },
    });
    assert.equal(delivered.delivered, 1);
    assert.equal(posts, 2);
    assert.equal(await attestRefusalNotSent(db, { ...next, reference: 'incident-4' }), false);
    assert.equal((await rollbackIssueDispatch(db, empty, proof, 'durable')).state, 'legacy_restored');
    assert.deepEqual(await db('issue_dispatch_refusal_receipts').orderBy('reference').pluck('reference'), ['incident-2', 'incident-3']);
});
