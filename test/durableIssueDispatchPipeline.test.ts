import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { mock } from 'node:test';
import { Worker, type Queue } from 'bullmq';
import type { IssueDispatchEnvelope, IssueJobData } from '@propr/core';
import { setPersistedConfig } from './fixtures/persistedConfig.js';
import { up as createDispatch } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as linkOccurrences } from '../packages/core/src/db/migrations/20261211001000_link_issue_dispatch_occurrences.js';
import { up as guardEffects } from '../packages/core/src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as addLabels } from '../packages/core/src/db/migrations/20261211003000_remember_projected_issue_labels.js';
import { up as createDraftRefresh } from '../packages/core/src/db/migrations/20261211006000_refresh_settled_dispatch_plans.js';
import { up as restartEvidence } from '../packages/core/src/db/migrations/20261211007000_record_issue_dispatch_restart_evidence.js';
import { up as addProviderRetries } from '../packages/core/src/db/migrations/20261211004000_record_issue_dispatch_provider_retries.js';

const redisPort = Number(process.env.PROPR_TEST_REDIS_PORT
    ?? (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1' ? process.env.REDIS_PORT ?? 6379 : undefined));
const redisHost = process.env.REDIS_HOST ?? '127.0.0.1';
async function until(check: () => Promise<boolean>, description: string) {
    const deadline = Date.now() + 10_000;
    while (!await check()) {
        if (Date.now() >= deadline) assert.fail(`timed out: ${description}`);
        await sleep(20);
    }
}

// Real filesystem admission, production SQLite/Redis queue and recovery sweep.
// Force a refusal by setting an impossible reserve, never by filling the disk.
test('durable issue ingress, worker admission and recovery on SQLite and BullMQ', {
    skip: !redisPort && 'set PROPR_TEST_REDIS_PORT to run with Redis', timeout: 75_000,
}, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'propr-durable-pipeline-'));
    const worktrees = join(directory, 'worktrees');
    await mkdir(worktrees);
    const queueName = `propr-durable-pipeline-${randomUUID()}`;
    const env: Record<string, string> = {
        GITHUB_ISSUE_QUEUE_NAME: queueName, INDEXING_QUEUE_NAME: `${queueName}-index`,
        REDIS_HOST: redisHost, REDIS_PORT: String(redisPort),
        DATA_DIR: directory, DB_FILENAME: join(directory, 'propr.sqlite'),
        GIT_WORKTREES_BASE_PATH: worktrees, GIT_CLONES_BASE_PATH: join(directory, 'clones'),
        WORKTREE_TASK_BUDGET_BYTES: '1', WORKTREE_ADMISSION_RESERVE_BYTES: '1',
        WORKTREE_DISK_PRESSURE_MAX_WAIT_MS: '3600000',
    };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    const restoreEnvironment = async () => {
        for (const [k, v] of Object.entries(previous)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        await rm(directory, { force: true, recursive: true });
    };
    // All state, storage admission and transport are real. Stub the GitHub
    // boundary with one open issue that does not yet have a processing label.
    const githubReads: number[] = [];
    const githubWrites: Array<{ route: string; issue: number; labels?: string[] }> = [];
    const githubLabels = new Set<number>();
    const processing = new Set<number>();
    const closedIssues = new Map<number, { id: number; pull_request?: object }>();
    const transientWithdrawal = new Set<number>();
    const github = {
        async request(route: string, input: { issue_number: number; labels?: string[] }) {
            if (!route.startsWith('GET ')) githubWrites.push({ route, issue: input.issue_number, labels: input.labels });
            if (route === 'GET /app') return { data: { slug: 'fixture' } };
            if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
                githubReads.push(input.issue_number);
                if (transientWithdrawal.delete(input.issue_number)) return { data: { id: input.issue_number, number: input.issue_number, state: 'closed', labels: [] } };
                if (processing.has(input.issue_number)) return { data: { state: 'open', labels: ['AI', 'AI-processing'] } };
                const closed = closedIssues.get(input.issue_number);
                if (closed) return { data: { ...closed, state: 'closed', labels: [] } };
                return { data: { id: input.issue_number, number: input.issue_number, state: 'open', labels: githubLabels.has(input.issue_number) ? [{ name: 'AI' }] : [] } };
            }
            if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/labels') {
                githubLabels.add(input.issue_number);
                return { data: [{ name: 'AI' }] };
            }
            if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/timeline') {
                return { headers: {}, data: [{ id: 700, event: 'labeled', actor: { id: 12, login: 'fixture[bot]' }, label: { name: 'AI' } }] };
            }
            // Stop the fixture after the label receipt, before any agent can launch.
            if (route === 'GET /repos/{owner}/{repo}') throw Object.assign(new Error('Fixture stops at matrix validation'), { status: 404 });
            throw new Error(`Unexpected GitHub request in pipeline test: ${route}`);
        },
    };
    const auth = mock.module(new URL('./auth/githubAuth.js', import.meta.resolve('@propr/core')), { namedExports: {
        getAuthenticatedOctokit: async () => github,
        validateGithubIntakePrerequisites: () => undefined,
        getGitHubInstallationToken: async () => 'no-real-token',
    } });
    t.after(() => auth.restore());
    const core = await import('@propr/core');
    const { processDurableIssueDispatch, recoverDurableIssueDispatches, drainIssueDispatchTerminalReceipts } = await import('../src/jobs/durableIssueDispatchWorker.js');
    const { guardWorkerIntake } = await import('../src/workerIntakeReadiness.js');
    const { db } = core;
    const queue = await core.getIssueQueue() as unknown as Queue<IssueDispatchEnvelope>;
    let worker: Worker<IssueDispatchEnvelope> | undefined;
    t.after(async () => {
        await worker?.close(true);
        await queue.obliterate({ force: true });
        await core.shutdownQueue();
        (await import('../src/jobs/issueJob/config.js')).redisClient.disconnect();
        await core.closeStateManager();
        await core.closeConnection();
        await restoreEnvironment();
    });
    await setPersistedConfig(db, 'primary_processing_labels', ['AI']);
    await db.schema.createTable('plan_issues', table => { table.increments('id'); });
    await db.schema.createTable('task_submissions', table => {
        table.text('id').primary(); table.text('repository'); table.integer('issue_number');
        table.text('state'); table.boolean('dispatch_complete'); table.text('task_id'); table.text('latest_task_id');
        table.text('dispatch_claim'); table.text('error');
    });
    for (const migrate of [createDispatch, linkOccurrences, guardEffects, addLabels, addProviderRetries, createDraftRefresh, restartEvidence]) await migrate(db);
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    const ledger = core.issueDispatchLedger(db);
    const reserve = (n: number, event: number, extra: Partial<IssueJobData> = {}, submission?: string) =>
        core.reserveIssueIngress(ledger, {
            issueId: n, observedGeneration: 0, source: { kind: 'label', timelineEvent: String(event) },
            data: { repoOwner: 'Owner', repoName: 'Repo', number: n, ...extra },
            ...(submission ? { occurrence: { submission: { id: submission } } } : {}),
        });
    const reachedProcessor: number[] = [];
    function start(preflight?: Parameters<typeof processDurableIssueDispatch>[1], stopAfterGuard = true) {
        worker = new Worker<IssueDispatchEnvelope>(queueName, job => processDurableIssueDispatch(job, async (scoped, beforeWithdrawal) => {
            const stopped = await preflight?.(scoped, beforeWithdrawal);
            if (stopped) return stopped;
            reachedProcessor.push((scoped.data as IssueJobData).number);
            return stopAfterGuard ? { status: 'cancelled', reason: 'integration stop before GitHub or runner' } : null;
        }), { connection: { host: redisHost, port: redisPort } });
    }
    const row = (id: string) => db('issue_dispatch_jobs').where({ id }).first();
    const state = async (id: string) => (await queue.getJob(id))?.getState();

    await t.test('restart redrives a missing pre-effects delivery, fences its old claim, and never starts a duplicate', async () => {
        const accepted = await reserve(41, 101);
        assert.equal(accepted.outcome, 'accepted');
        await core.deliverIssueDispatches(ledger, queue);
        const abandoned = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(abandoned);
        const old = await queue.getJob(accepted.jobId);
        assert.ok(old);
        await old.remove();
        await recoverDurableIssueDispatches();
        assert.equal(await ledger.beginEffects(abandoned.owner), false, 'the old worker cannot start effects after recovery');
        assert.equal(await (await queue.getJob(accepted.jobId))?.getState(), 'waiting');
        start();
        await until(async () => (await state(accepted.jobId)) === 'completed', 'recovered parent completes');
        assert.deepEqual(reachedProcessor, [41]);
        const duplicate = await queue.getJob(accepted.jobId);
        assert.ok(duplicate);
        assert.deepEqual(await processDurableIssueDispatch(duplicate, async () => assert.fail('duplicate reached processor')), {
            status: 'skipped', reason: 'stale_dispatch_delivery',
        });
        assert.equal((await recoverDurableIssueDispatches()).settled, 1);
        assert.equal((await reserve(41, 101)).outcome, 'replay');
        await worker!.close();
        worker = undefined;
    });

    await t.test('restart quarantines a missing delivery after potentially live effects; neither a new trigger nor a duplicate can start', async () => {
        const accepted = await reserve(42, 102);
        assert.equal(accepted.outcome, 'accepted');
        await core.deliverIssueDispatches(ledger, queue);
        const running = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(running);
        assert.equal(await ledger.beginEffects(running.owner), true);
        const old = await queue.getJob(accepted.jobId);
        assert.ok(old);
        await old.remove();
        await recoverDurableIssueDispatches();
        assert.equal(await queue.getJob(accepted.jobId), undefined);
        assert.equal((await reserve(42, 202)).outcome, 'busy');
        assert.deepEqual(await processDurableIssueDispatch(old, async () => assert.fail('replayed uncertain execution')), {
            status: 'skipped', reason: 'stale_dispatch_delivery',
        });
        assert.equal((await row(accepted.jobId)).state, 'running');
    });

    await t.test('worker preflight does not cancel an explicit parent before it can apply its own trigger', async sub => {
        // Install kicks but no timer: only the accepted SQLite reservation can publish this parent.
        sub.after(core.installIssueDispatchPublication());
        const accepted = await core.reserveIssueIngress(ledger, {
            issueId: 45, observedGeneration: 0, source: { kind: 'plugin', commandIntent: 'explicit-test:45' },
            data: { repoOwner: 'Owner', repoName: 'Repo', number: 45, triggeringLabel: 'AI',
                durableLabels: { add: ['AI'] } },
        });
        assert.equal(accepted.outcome, 'accepted');
        const preflight = guardWorkerIntake(() => true, { get: async () => null }, core.preventWithdrawnJob);
        start(preflight, false);
        await until(async () => ['completed', 'failed'].includes(await state(accepted.jobId) ?? ''), 'explicit parent passes preflight');
        await worker!.close();
        worker = undefined;
        assert.ok(githubReads.includes(45), 'the parent must still verify that the issue is open');
        assert.equal(await state(accepted.jobId), 'failed', 'fixture declines repository validation, not the preflight');
        assert.ok(githubLabels.has(45), 'the accepted explicit parent is allowed to write its own trigger');
        // Each delivery may project its own trigger again, but the rejected
        // validation must not delete any marker or publish a failure.
        for (const write of githubWrites) assert.deepEqual(write, {
            route: 'POST /repos/{owner}/{repo}/issues/{issue_number}/labels', issue: 45, labels: ['AI'],
        });
        const record = await db('issue_dispatch_label_receipts').where({ dispatch_id: accepted.identity.dispatch_id }).first();
        assert.equal(record?.request_key, 'github-label:700');
        assert.equal((await recoverDurableIssueDispatches()).settled, 1);
    });

    await t.test('only a verified close of the reserved GitHub issue is a terminal parent withdrawal', async () => {
        for (const [number, closed, reason] of [
            [49, { id: 49 }, 'cancelled_issue_closed'],
            [50, { id: 501 }, 'intent_not_current'],
            [51, { id: 51, pull_request: {} }, 'intent_not_current'],
        ] as const) {
            const accepted = await reserve(number, number + 100);
            assert.equal(accepted.outcome, 'accepted');
            closedIssues.set(number, closed);
            await core.deliverIssueDispatches(ledger, queue);
            const job = await queue.getJob(accepted.jobId);
            assert.ok(job);
            const result = await processDurableIssueDispatch(job);
            const record = await row(accepted.jobId);
            await job.remove();
            assert.equal((await recoverDurableIssueDispatches()).settled, 1);
            assert.deepEqual(result, { status: 'cancelled', reason });
            assert.equal(record.reason, reason);
            assert.equal(record.effects_started_at, null);
        }
    });

    await t.test('a newly occupied issue skips the persisted child without starting effects or holding the slot', async () => {
        const accepted = await reserve(52, 152);
        assert.equal(accepted.outcome, 'accepted');
        const matrix = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(matrix);
        assert.ok(await ledger.completeParent(matrix.owner, [{ key: 'agent/model/main', payload: {
            repoOwner: 'Owner', repoName: 'Repo', number: 52, isChildJob: true, triggeringLabel: 'AI',
            hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing'],
        } }]));
        await core.deliverIssueDispatches(ledger, queue);
        const child = await db('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first('id');
        processing.add(52);
        const writesBeforePickup = githubWrites.length;
        const job = await queue.getJob(child.id);
        assert.ok(job);
        const guard = guardWorkerIntake(() => true, { get: async () => null }, core.preventWithdrawnJob);
        assert.deepEqual(await processDurableIssueDispatch(job, guard), { status: 'skipped', reason: 'issue_already_processing' });
        assert.equal(githubWrites.length, writesBeforePickup);
        await job.remove();
        assert.equal((await row(child.id)).effects_started_at, null);
        assert.equal((await recoverDurableIssueDispatches()).settled, 1);
    });

    await t.test('transient child preflight failure retries without marking effects or quarantining the slot', async () => {
        const accepted = await reserve(46, 106);
        assert.equal(accepted.outcome, 'accepted');
        const matrix = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(matrix);
        assert.equal(await ledger.completeParent(matrix.owner, [{ key: 'agent/model/main', payload: {
            repoOwner: 'Owner', repoName: 'Repo', number: 46, isChildJob: true,
        } }]), true);
        const child = await db('issue_dispatch_jobs').where({
            dispatch_id: accepted.identity.dispatch_id, kind: 'execution',
        }).first('id');
        assert.ok(child);
        await core.deliverIssueDispatches(ledger, queue);
        let calls = 0;
        start(async scoped => {
            if (++calls === 1) throw new Error('Temporary intake-store read failed');
            assert.equal(scoped.id, child.id);
            assert.equal((await row(child.id)).effects_started_at, null, 'neither preflight call is an execution effect');
            return { status: 'cancelled', reason: 'integration stop before effects' };
        });
        await until(async () => (await state(child.id)) === 'completed', 'child resumes after a transient preflight error');
        await worker!.close();
        worker = undefined;
        assert.equal(calls, 2);
        assert.equal((await row(child.id)).state, 'failed');
        assert.equal((await row(child.id)).effects_started_at, null);
        assert.equal((await recoverDurableIssueDispatches()).settled, 1, 'slot releases without manual recovery');
    });

    await t.test('a withdrawn child fences its first mutation; shutdown persists its exact result without replaying cancellation', async () => {
        const accepted = await reserve(47, 107);
        assert.equal(accepted.outcome, 'accepted');
        const parent = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(parent);
        assert.ok(await ledger.completeParent(parent.owner, [{ key: 'agent/model/main', payload: {
            repoOwner: 'Owner', repoName: 'Repo', number: 47, isChildJob: true,
        } }]));
        await core.deliverIssueDispatches(ledger, queue);
        const child = await db('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first('id');
        const job = await queue.getJob(child.id);
        assert.ok(job);
        let revoke = true;
        const mutations: string[] = [];
        const guard = guardWorkerIntake(() => true, { get: async () => null }, async (_, beforeWithdrawal) => {
            const claim = (await ledger.runningClaims()).find(({ owner }) => owner.jobId === child.id);
            assert.ok(claim && !claim.effectsStarted);
            if (revoke) assert.ok(await ledger.revokeBeforeEffects(claim.owner));
            assert.ok(beforeWithdrawal);
            await beforeWithdrawal('withdrawn-task');
            assert.equal(await ledger.revokeBeforeEffects(claim.owner), false, 'a withdrawal is no longer a read-only check');
            assert.equal((await row(child.id)).task_key, 'withdrawn-task');
            mutations.push('cancel');
            return 'cancelled_issue_closed';
        });
        await assert.rejects(processDurableIssueDispatch(job, guard), /lost its active claim/);
        assert.deepEqual(mutations, []);
        assert.equal((await row(child.id)).state, 'pending');
        revoke = false;
        await db.raw("CREATE TRIGGER fail_cancel BEFORE UPDATE OF state ON issue_dispatch_jobs WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'terminal failure'); END");
        try {
            await assert.rejects(processDurableIssueDispatch(job, guard), /terminal failure/);
            assert.equal((await row(child.id)).state, 'running', 'do not replay a cancellation after the final write failed');
            assert.equal((await row(child.id)).runtime_started_at, null, 'cancellation did not launch an agent');
            await drainIssueDispatchTerminalReceipts();
            assert.equal((await row(child.id)).state, 'running', 'a failed drain must not invent a successful write');
        } finally { await db.raw('DROP TRIGGER fail_cancel'); }
        await drainIssueDispatchTerminalReceipts();
        assert.equal((await row(child.id)).reason, 'preflight: cancelled_issue_closed');
        assert.equal((await row(child.id)).state, 'failed');
        assert.deepEqual(mutations, ['cancel']);
        await job.remove();
        assert.equal((await recoverDurableIssueDispatches()).settled, 1);
    });

    await t.test('a lost withdrawal response can reconcile the exact task but cannot readmit the child', async () => {
        const accepted = await reserve(48, 108);
        assert.equal(accepted.outcome, 'accepted');
        const parent = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(parent);
        assert.ok(await ledger.completeParent(parent.owner, [{ key: 'agent/model/main', payload: {
            repoOwner: 'Owner', repoName: 'Repo', number: 48, isChildJob: true,
        } }]));
        await core.deliverIssueDispatches(ledger, queue);
        const child = await db('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first('id');
        const job = await queue.getJob(child.id);
        assert.ok(job);
        await db.schema.createTable('tasks', table => {
            table.text('task_id').primary(); table.text('job_id'); table.text('initial_job_data'); table.text('repository');
        });
        await db.schema.createTable('task_history', table => {
            table.increments('history_id'); table.text('task_id'); table.text('state'); table.text('metadata');
        });
        const guard = guardWorkerIntake(() => true, { get: async () => null }, async (_, beforeWithdrawal) => {
            assert.ok(beforeWithdrawal);
            await beforeWithdrawal('cancelled-task');
            await db('tasks').insert({ task_id: 'cancelled-task', job_id: child.id, repository: 'Owner/Repo',
                initial_job_data: JSON.stringify({ durableDispatchId: accepted.identity.dispatch_id }) });
            await db('task_history').insert({ task_id: 'cancelled-task', state: 'cancelled' });
            throw new Error('lost GitHub label response');
        });
        await assert.rejects(processDurableIssueDispatch(job, guard), /lost GitHub label response/);
        const held = await row(child.id);
        assert.equal(held.state, 'running');
        assert.equal(held.last_finished_claim, held.claim_token);
        assert.ok(held.effects_started_at);
        assert.equal((await processDurableIssueDispatch(job, async () => assert.fail('old trigger was readmitted'))).status, 'skipped');
        await recoverDurableIssueDispatches();
        assert.equal((await row(child.id)).state, 'failed');
        assert.equal((await row(child.id)).reason, 'withdrawal_interrupted');
        assert.deepEqual(await db('task_history').pluck('state'), ['cancelled']);
        assert.equal((await recoverDurableIssueDispatches()).settled, 1);
        await job.remove();
    });

    await t.test('a disk wait survives loss of its Redis job with the same deadline, request and attempt budget', async () => {
        process.env.WORKTREE_ADMISSION_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
        const accepted = await reserve(43, 103);
        assert.equal(accepted.outcome, 'accepted');
        await core.deliverIssueDispatches(ledger, queue);
        start();
        await until(async () => (await state(accepted.jobId)) === 'delayed', 'disk deferral');
        await worker!.close();
        worker = undefined;
        const delayed = await queue.getJob(accepted.jobId);
        assert.ok(delayed);
        const stored = await row(accepted.jobId);
        const wait = JSON.parse(stored.runtime_payload);
        assert.equal(stored.state, 'pending');
        assert.equal(wait.diskPressureDeferrals, 1);
        assert.equal(wait.diskPressureRetryAt, stored.hold_until);
        assert.ok(wait.diskPressureRetryAt > Date.now());
        assert.match(wait.diskPressureDetails, /filesystem .*worktrees.*reserve/);
        assert.equal(delayed.attemptsMade, 0);
        await delayed.remove();
        await recoverDurableIssueDispatches();
        const recovered = await queue.getJob(accepted.jobId);
        assert.ok(recovered);
        assert.equal(await recovered.getState(), 'delayed');
        assert.equal(recovered.attemptsMade, 0);
        assert.equal((await row(accepted.jobId)).runtime_payload, stored.runtime_payload);
        assert.equal((await reserve(43, 203)).outcome, 'busy');
        assert.ok(!reachedProcessor.includes(43));
    });

    await t.test('exhausted child disk wait records the measurement and settles only the bound submission, even after restart', async () => {
        process.env.WORKTREE_ADMISSION_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
        for (const id of ['current', 'unrelated']) {
            await db('task_submissions').insert({ id, repository: 'Owner/Repo', issue_number: 44, state: 'queued', dispatch_complete: false });
        }
        const accepted = await reserve(44, 104, {}, 'current');
        assert.equal(accepted.outcome, 'accepted');
        const matrix = await ledger.claimDelivery(accepted.identity, accepted.jobId, 'parent', accepted.jobId);
        assert.ok(matrix);
        assert.equal(await ledger.completeParent(matrix.owner, [{ key: 'agent/model/main', payload: {
            repoOwner: 'Owner', repoName: 'Repo', number: 44, isChildJob: true,
            diskPressureDeferrals: 6, diskPressureSince: Date.now() - 2 * 60 * 60_000,
        } }]), true);
        const child = await db('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first('id');
        assert.ok(child);
        await core.deliverIssueDispatches(ledger, queue);
        start();
        await until(async () => (await state(child.id)) === 'failed', 'terminal disk refusal');
        await worker!.close();
        worker = undefined;
        const failed = await queue.getJob(child.id);
        assert.equal(failed?.attemptsMade, 1);
        assert.equal((await row(child.id)).state, 'refused');
        const posted: string[] = [];
        const transport = {
            hasMarker: async () => false,
            post: async (_target: unknown, body: string) => { posted.push(body); return 'accepted' as const; },
        };
        const report = await core.reconcileIssueDispatchEffects({ database: db, transport });
        assert.equal(report.settled, 1);
        assert.equal(report.settlementErrors, 0);
        assert.equal(report.reports.delivered, 1);
        assert.match(posted[0], /No execution start was recorded/);
        assert.match(posted[0], /filesystem .*worktrees.*reserve/);
        assert.equal((await db('task_submissions').where({ id: 'current' }).first()).state, 'failed');
        assert.equal((await db('task_submissions').where({ id: 'unrelated' }).first()).state, 'queued');
        assert.equal((await core.reconcileIssueDispatchEffects({ database: db, transport })).settled, 0);
        assert.equal(posted.length, 1);
        assert.ok(!reachedProcessor.includes(44));
        // A retained failed BullMQ job used to consume all future retries.
        process.env.WORKTREE_ADMISSION_RESERVE_BYTES = '1';
        const retry = await core.reserveIssueIngress(ledger, {
            issueId: 44, observedGeneration: accepted.identity.generation,
            source: { kind: 'label', timelineEvent: '204' },
            data: { repoOwner: 'Owner', repoName: 'Repo', number: 44 },
        });
        assert.equal(retry.outcome, 'accepted');
        assert.equal(retry.identity.generation, accepted.identity.generation + 1);
        await core.deliverIssueDispatches(ledger, queue);
        start();
        await until(async () => (await state(retry.jobId)) === 'completed', 'new generation runs despite the retained previous refusal');
        assert.equal(await state(child.id), 'failed');
        assert.deepEqual(reachedProcessor.filter(n => n === 44), [44]);
    });

    await t.test('ordinary withdrawal observation cannot bypass blocker proof when the normal parent or child guard does not confirm it', async () => {
        await worker?.close();
        worker = undefined;
        await setPersistedConfig(db, 'repos_to_monitor', [{ id: 'fixture', name: 'Owner/Repo', enabled: true,
            ordinaryIssueQueue: { priorityLabels: [], respectBlockedBy: true } }]);
        const writesBefore = githubWrites.length;
        for (const [n, execution] of [[60, false], [61, true]] as const) {
            githubLabels.add(n);
            transientWithdrawal.add(n);
            const extra = { triggeringLabel: 'AI', durableTriggerEventId: '700', durableTriggerExclusions: [] };
            const accepted = await reserve(n, 700, extra);
            assert.equal(accepted.outcome, 'accepted');
            let jobId = accepted.jobId;
            if (execution) {
                const parent = await ledger.claimDelivery(accepted.identity, jobId, 'parent', jobId);
                assert.ok(parent);
                assert.ok(await ledger.completeParent(parent.owner, [{ key: 'agent/model/main', payload: {
                    repoOwner: 'Owner', repoName: 'Repo', number: n, isChildJob: true, ...extra,
                } }]));
                jobId = (await db('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first('id')).id;
            }
            await core.deliverIssueDispatches(ledger, queue);
            const job = await queue.getJob(jobId);
            assert.ok(job);
            let delayed = false;
            job.token = 'fixture-lock';
            job.moveToDelayed = async () => { delayed = true; };
            await assert.rejects(processDurableIssueDispatch(job, async () => null), error => (error as Error).name === 'DelayedError');
            assert.equal(delayed, true);
            const waiting = await row(jobId);
            assert.equal(waiting.state, 'pending');
            assert.equal(waiting.effects_started_at, null);
            assert.equal(waiting.runtime_started_at, null);
            assert.equal(waiting.task_key, null);
            await job.remove();
        }
        assert.equal(githubWrites.length, writesBefore);
    });
});
