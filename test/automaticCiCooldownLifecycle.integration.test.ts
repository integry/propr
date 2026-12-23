import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, mock, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { GitHubRateLimitError, MAX_AUTOMATIC_CI_COOLDOWN_MS, AUTOMATIC_CI_WAKE_SLACK_MS, closeConnection } from '@propr/core';
import { Redis } from 'ioredis';
import knex from 'knex';
import { up as createFollowupHandoffs } from '../packages/core/src/db/migrations/20261017000000_add_pr_followup_handoffs.js';
import { up as addHandoffRuntime } from '../packages/core/src/db/migrations/20261208000000_add_pr_followup_handoff_agent_runtime.js';
import type { AutomaticCiCooldownJob, CommentJobData, UnprocessedComment } from '../packages/core/src/queue/taskQueue.types.js';
import { readAutomaticCiCooldownSchedule, verifyAutomaticCiCooldownWake } from '../packages/core/src/queue/automaticCiCooldownWake.js';
import {
    automaticCiCooldownReceiptKey, createAutomaticCiCooldownIngress, publishAutomaticCiCooldownIngress,
} from '../packages/core/src/webhook/automaticCiCooldownIngress.js';
import { AutomaticCiCooldownSpool } from '../packages/core/src/webhook/automaticCiCooldownSpool.js';
import { classifyAutomaticCiReport } from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';
import { activateAutomaticCiBatch, automaticCiBatchHandle, finishAutomaticCiQueueAttempt, inspectAutomaticCiPrimary } from '../src/jobs/prAutomaticCiBatch.js';
import { automaticCiDiscussionCohort, separateAutomaticCiDiscussion } from '../src/jobs/prAutomaticCiPrompt.js';
import { guardWorkerIntake } from '../src/workerIntakeReadiness.js';
import { automaticCiFixtureRedisPort } from './helpers/automaticCiFixtureRedis.js';

const HEAD = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
const BOT = 'propr-fixture[bot]';
const handoffDb = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await createFollowupHandoffs(handoffDb);
await addHandoffRuntime(handoffDb);
const core = await import('@propr/core');
await mock.module('@propr/core', { namedExports: { ...core, db: handoffDb } });
const { gatePredecessorHandoff } = await import('../src/jobs/prCommentHandoffIntegration.js');
const { recordCancelledClaims, handoffRepositoryKey } = await import('../src/jobs/followupHandoffStore.js');
after(async () => { await handoffDb.destroy(); await closeConnection(); });
// Leave time to publish and collect before the primary is due.
const PRIMARY_DELAY_MS = 800;
const FALLBACK_DELAY_MS = PRIMARY_DELAY_MS + 200;
type EarlyExit = 'global' | 'source' | 'source-edit' | 'source-edit-no-newer' | 'recovered' | 'source-then-stop' | 'closed-before-fallback' | 'missing-source';

function makeComment(repoOwner: string, id: number, newer = false) {
    const value = {
        id, user: { login: BOT, id: 33, type: 'Bot' },
        issue_url: `https://api.github.com/repos/${repoOwner}/sample/issues/23`,
        body: ['CI failed: fixtures', '', 'Please investigate and fix this CI failure.', '',
            '<!-- propr:ci-failure-followup key="' + 'e'.repeat(64) + '" -->',
            '<!-- propr:ci-failure-head sha="' + HEAD + '" -->'].join('\n'),
        updated_at: newer ? '2026-01-03T03:02:02Z' : '2026-01-03T03:02:01Z',
    };
    const report = classifyAutomaticCiReport({ owner: repoOwner, repo: 'sample', prNumber: 23 }, value,
        { eventType: 'issue_comment', hasExplicitCommand: false, hasExplicitModel: false }, new Set([BOT]));
    assert.ok(report);
    const comment: UnprocessedComment = { id, author: BOT, type: 'issue', body: value.body, automaticCiReport: report };
    return { report, comment };
}

type SourceFixtureOptions = { originalOnlySibling?: boolean; fullCollector?: boolean; newerSibling?: boolean; tombstonedSibling?: boolean; emptyCollector?: boolean; missingCollector?: boolean; failedRegistration?: boolean; fallbackAckDelayMs?: number };
async function startFixture(t: TestContext, port: number, multiSource = false, options: SourceFixtureOptions = {}) {
    const name = `test-auto-ci-lifecycle-${randomUUID()}`;
    const connection = { host: '127.0.0.1', port, maxRetriesPerRequest: null };
    const redis = new Redis(connection);
    const queue = new Queue<CommentJobData>(name, { connection });
    const events = new QueueEvents(name, { connection });
    const scope = {
        repoOwner: name, repoName: 'sample', pullRequestNumber: 23, branchName: 'fixture',
        llm: 'codex-fixture', reasoningLevel: 'high' as const, generation: 'generation-1',
    };
    const ids = { primaryJobId: 'original-1', fallbackJobId: 'fallback-1', expectedHeadSha: HEAD };
    const first = makeComment(name, 100);
    const sibling = makeComment(name, 101);
    const later = [options.newerSibling ? makeComment(name, 101, true) : sibling, makeComment(name, 102)];
    if (options.fullCollector) for (let id = 103; id <= 133; id++) later.push(makeComment(name, id));
    const rawSibling = options.originalOnlySibling ? {
        ...sibling.comment, body: 'not an authoritative prompt',
        automaticCiReport: { ...sibling.report, body: 'not approved evidence' },
    } : sibling.comment;
    const collected = options.emptyCollector ? [] : options.originalOnlySibling ? later.slice(1) : later;
    const ref = { repoOwner: scope.repoOwner, repoName: scope.repoName, pullRequestNumber: scope.pullRequestNumber,
        branchName: scope.branchName, llm: scope.llm, reasoningLevel: scope.reasoningLevel, correlationId: 'fixture-correlation' };
    const key = `lock:pr:${ref.repoOwner}:${ref.repoName}:${ref.pullRequestNumber}`;
    const spool = new AutomaticCiCooldownSpool(redis, `${name}:spool:`);
    const usedKeys = new Set([key, ...later.map(row => automaticCiCooldownReceiptKey(row.report))]);
    const tracked = {
        get: (name: string) => { usedKeys.add(name); return redis.get(name); },
        eval: (script: string, count: number, ...args: Array<string | number>) => {
            if (typeof args[0] === 'string') usedKeys.add(args[0]);
            return redis.eval(script, count, ...args);
        },
    };
    let worker: Worker<CommentJobData> | undefined;
    t.after(async () => {
        await worker?.close();
        await events.close();
        await queue.obliterate({ force: true });
        await queue.close();
        const keys = await redis.keys(`${name}:spool:*`);
        if (keys.length || usedKeys.size) await redis.del(...keys, ...usedKeys);
        redis.disconnect();
    });
    await events.waitUntilReady();
    const marker: Omit<AutomaticCiCooldownJob, 'role'> = {
        ...ids, generation: scope.generation,
        route: { branchName: scope.branchName, llm: scope.llm, reasoningLevel: scope.reasoningLevel },
    };
    // Enqueue the fallback first, but anchor both deadlines to the same instant.
    const timestamp = Date.now();
    const fallback = await queue.add('processPullRequestComment', {
        ...ref, comments: [], automaticCiCooldown: { ...marker, role: 'fallback' },
    }, { jobId: ids.fallbackJobId, timestamp, delay: FALLBACK_DELAY_MS });
    if (options.fallbackAckDelayMs) await delay(options.fallbackAckDelayMs);
    const primary = await queue.add('processPullRequestComment', {
        ...ref, comments: [first.comment, ...(multiSource ? [rawSibling] : [])], automaticCiCooldown: { ...marker, role: 'primary' },
    }, { jobId: ids.primaryJobId, timestamp, delay: PRIMARY_DELAY_MS });
    const wake = await readAutomaticCiCooldownSchedule(queue, scope, ids);
    assert.ok(wake);
    const proof = options.failedRegistration ? { ...wake.proof, fallbackScore: String(Number(wake.proof.fallbackScore) + 1) } : wake.proof;
    assert.equal(await publishAutomaticCiCooldownIngress(tracked, spool, scope, wake.schedule, proof, HEAD), !options.failedRegistration);
    if (options.failedRegistration) {
        const key = spool.generationKey(scope);
        assert.equal(await redis.exists(key), 1, 'a failed delayed-score CAS leaves only a provisional ledger');
        assert.equal(await redis.hget(key, 'publishedHead'), null);
    }
    const getGithub = async () => ({ request: async (route: string) => {
        assert.equal(route, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
        return { data: { id: 777, number: scope.pullRequestNumber, state: 'open',
            head: { sha: HEAD, ref: scope.branchName, repo: { id: 33 } },
            base: { sha: BASE, ref: 'main', repo: { id: 33, full_name: scope.repoOwner + '/sample' } } } };
    } });
    const collect = createAutomaticCiCooldownIngress({
        redis: tracked, spool, getGithub,
        verifyWake: (scope, schedule) => verifyAutomaticCiCooldownWake(queue, scope, schedule),
    });
    await Promise.all(collected.map(async row => assert.equal(await collect({ route: scope, evidence: row.report }), true)));
    if (options.fullCollector) assert.equal(await collect({ route: scope, evidence: makeComment(name, 134).report }), false);
    if (options.tombstonedSibling) assert.deepEqual(await spool.withdraw(scope, sibling.report.commentId, sibling.report.updatedAt), { status: 'withdrawn' });
    assert.equal(await collect({ route: { ...scope, pullRequestNumber: 24 }, evidence: later[0].report }), false);
    if (!options.originalOnlySibling) assert.equal(await collect({ route: scope, evidence: later[0].report }), true);
    assert.equal((await primary.getState()), 'delayed');
    assert.equal((await fallback.getState()), 'delayed');
    assert.deepEqual((await queue.getJob(primary.id!))?.data.comments?.map(comment => comment.id), multiSource ? [100, 101] : [100]);

    async function run(stopPrimary: boolean, early?: EarlyExit, githubBudgetPause = false, cancelledClaims?: number[]) {
        const executions: number[][] = [];
        if (options.missingCollector) {
            const keys = await redis.keys(`${name}:spool:*`);
            assert.equal(keys.length, 1);
            await redis.del(...keys);
        }
        const revised = makeComment(name, 100, true);
        if (cancelledClaims) {
            await recordCancelledClaims({ Database: handoffDb, database: handoffDb }, {
                repository: handoffRepositoryKey(ref.repoOwner, ref.repoName), pull_request: ref.pullRequestNumber,
                task_id: 'cancelled-predecessor',
            }, cancelledClaims);
        }
        let budgetReadCount = 0;
        let retryAt = 0;
        if (stopPrimary) await primary.remove();
        if (early && !options.originalOnlySibling) {
            // Enqueue the original report again as an accepted overlay. The
            // edit fixture also admits its genuinely newer, reverified revision.
            assert.equal(await collect({ route: scope, evidence: first.report }), true);
            usedKeys.add(automaticCiCooldownReceiptKey(first.report));
            if (early === 'source-edit') {
                assert.equal(await collect({ route: scope, evidence: revised.report }), true);
                usedKeys.add(automaticCiCooldownReceiptKey(revised.report));
            }
        }
        worker = new Worker<CommentJobData>(name, async job => {
            const token = `lease-${job.id}`;
            await redis.set(key, token, 'PX', 10_000);
            const handle = automaticCiBatchHandle(job, key, token);
            assert.ok(handle);
            if (job.id === ids.primaryJobId && early) {
                const guard = guardWorkerIntake(() => true, redis, async () => early === 'global' ? 'cancelled_pr_closed' : null);
                if (early !== 'global' && early !== 'recovered') {
                    const abortKey = 'worker:abort:' + job.id;
                    usedKeys.add(abortKey);
                    const reason = early === 'source-edit' || early === 'source-edit-no-newer' ? 'comment_edited' : 'comment_deleted';
                    await redis.set(abortKey, JSON.stringify({ reason, ...(early !== 'missing-source' ? { commentId: 100 } : {}) }), 'EX', 15);
                }
                const outcome = early === 'recovered'
                    ? { status: 'complete', automaticCiRecoveredPublication: true }
                    : await guard(job);
                assert.ok(outcome);
                if (!options.missingCollector) {
                    await assert.rejects(finishAutomaticCiQueueAttempt({ id: job.id, data: job.data, queueQualifiedName: job.queueQualifiedName,
                        token: 'not-the-active-lock' }, outcome, spool), /lease/);
                }
                await finishAutomaticCiQueueAttempt(job, outcome, spool);
                await finishAutomaticCiQueueAttempt(job, outcome, spool); // lost acknowledgement
                return 'retired';
            }
            if (job.id === ids.fallbackJobId && githubBudgetPause) {
                const guard = guardWorkerIntake(() => true, redis, async () => {
                    assert.equal(job.id, ids.fallbackJobId);
                    if (++budgetReadCount === 1) {
                        retryAt = Date.now() + 1_200;
                        throw new GitHubRateLimitError(retryAt);
                    }
                    assert.ok(Date.now() >= retryAt);
                    assert.equal(job.attemptsMade, 0, 'same-ID delays must not consume the delivery attempt');
                    return null;
                });
                assert.equal(await guard(job), null);
            }
            if (job.id === ids.fallbackJobId && early === 'closed-before-fallback') {
                await finishAutomaticCiQueueAttempt(job, { status: 'cancelled', reason: 'cancelled_pr_closed' }, spool);
                assert.equal((await spool.readHandoff(scope, handle.lease)).status, 'terminal');
                return 'skip';
            }
            const releasedCancelledClaims = new Set<number>();
            const ordinary = [...(job.data.comments ?? [])];
            if (cancelledClaims) {
                const stopped = await gatePredecessorHandoff({
                    job, ref, taskId: job.id!, stateManager: { getTaskState: async () => null } as never,
                    redisClient: redis, lockKey: key, lockToken: token, correlatedLogger: core.logger,
                    executionSignal: new AbortController().signal, pickedUpComments: [], commentsToProcess: ordinary, releasedCancelledClaims,
                });
                assert.equal(stopped, undefined);
                assert.deepEqual([...releasedCancelledClaims].sort(), [...cancelledClaims].sort());
            }
            const result = await activateAutomaticCiBatch({
                handle, spool, releasedCancelledClaims,
                readPrimary: handle => inspectAutomaticCiPrimary(handle, id => queue.getJob(id), async id => stopPrimary || early === 'source-then-stop'
                    ? { taskId: id, terminalReason: 'cancelled_by_user', state: 'cancelled', correlationId: ref.correlationId,
                        issueRef: { repoOwner: ref.repoOwner, repoName: ref.repoName, number: ref.pullRequestNumber } }
                    : null),
                checkActive: async () => true,
                verify: async (_scope, row) => {
                    assert.ok(!cancelledClaims?.includes(row.id), 'never query blocked inputs for authorization');
                    const expected = [...later, ...(early === 'source-edit' ? [revised] : [])].find(comment => comment.report.commentId === row.id);
                    assert.ok(expected);
                    assert.equal(row.revision, expected.report.updatedAt);
                    assert.deepEqual(JSON.parse(row.payload), { evidence: expected.report, headSha: HEAD });
                    return { status: 'current', headSha: HEAD, comment: expected.comment };
                },
            });
            if (result.status === 'ready') {
                const cohort = automaticCiDiscussionCohort((job.data.comments ?? []).map(comment => comment.id),
                    releasedCancelledClaims, result.cohortIds);
                const human = { id: 401, body: 'human: preserve this' };
                const history = [first, ...later].map(({ comment }) => ({ id: comment.id, body: comment.body }));
                const discussion = separateAutomaticCiDiscussion([...history, human], result.overlay, cohort);
                for (const id of cancelledClaims ?? []) {
                    assert.ok(!discussion.some(comment => comment.id === id), 'a cancelled row must not reappear in the history');
                }
                assert.ok(discussion.includes(human), 'unrelated manual discussion remains visible');
                executions.push([...new Set([...ordinary, ...result.overlay].map(comment => comment.id))]);
                await spool.settleHandoff(scope, handle.lease);
            } else assert.equal(result.status, 'skip');
            return result.status;
        }, { connection });
        if (!stopPrimary) assert.equal(await primary.waitUntilFinished(events, 5_000), early ? 'retired' : 'ready');
        assert.equal(await fallback.waitUntilFinished(events, 5_000),
            early && ['source', 'source-edit', 'source-edit-no-newer', 'recovered'].includes(early)
                && !options.missingCollector && !options.failedRegistration && !(cancelledClaims?.includes(101) && cancelledClaims.includes(102)) ? 'ready' : 'skip');
        if (githubBudgetPause) {
            assert.equal(budgetReadCount, 2);
            assert.equal((await queue.getJob(ids.fallbackJobId))?.attemptsMade, 1);
        }
        // Replay after terminal disposition must not cause another normal task.
        if (collected[0]) assert.equal(await collect({ route: scope, evidence: collected[0].report }), true);
        if (options.failedRegistration || options.missingCollector) {
            assert.equal(await redis.get(automaticCiCooldownReceiptKey(sibling.report)), null);
            assert.equal(await collect({ route: scope, evidence: sibling.report }), false, 'no pre-publication receipt can consume redelivery');
        } else if (options.originalOnlySibling && !options.tombstonedSibling) {
            const receipt = automaticCiCooldownReceiptKey(sibling.report);
            usedKeys.add(receipt);
            assert.ok(await redis.get(receipt), 'the accepted original has a receipt even after fallback settles');
            assert.equal(await collect({ route: scope, evidence: sibling.report }), true, 'redelivery cannot start an ordinary task');
        }
        return executions;
    }
    return { run };
}

function testLifecycle(name: string, stopPrimary: boolean, expected: number[][], early?: EarlyExit, options?: { multiSource?: boolean; githubBudgetPause?: boolean; cancelledClaims?: number[] } & SourceFixtureOptions) {
    test(name, { timeout: 10_000 }, async t => {
        const port = automaticCiFixtureRedisPort();
        if (!port) {
            t.skip('An explicitly isolated Redis port is required for the real BullMQ fixture');
            return;
        }
        const fixture = await startFixture(t, Number(port), options?.multiSource, options);
        assert.deepEqual(await fixture.run(stopPrimary, early, options?.githubBudgetPause, options?.cancelledClaims), expected);
    });
}

testLifecycle('verified arrivals join one original retry without altering its job payload or running fallback', false, [[100, 101, 102]]);
testLifecycle('a fallback enqueue acknowledgement slower than the wake gap preserves primary-first execution',
    false, [[100, 101, 102]], undefined, { fallbackAckDelayMs: 275 });
testLifecycle('operator Stop on the delayed primary retires accepted CI arrivals without invoking fallback', true, []);

testLifecycle('a pre-seal PR withdrawal retires every accepted report within one wake', false, [], 'global');
testLifecycle('a withdrawn original leaves only the independent accepted reports to the exact fallback', false, [[101, 102]], 'source');
testLifecycle('a durable Stop after pre-seal source withdrawal wins over fallback', false, [], 'source-then-stop');
testLifecycle('withdrawal at fallback preflight settles its own transferred reports without a run', false, [], 'closed-before-fallback');


testLifecycle('withdrawing one source keeps the independently accepted original sibling and later report', false, [[101, 102]], 'source', { multiSource: true });
testLifecycle('an edit withdraws the queued revision but a newer verified revision can remain in the one fallback', false, [[100, 101, 102]], 'source-edit', { multiSource: true });
testLifecycle('an edit with no newer accepted revision leaves only independent reports', false, [[101, 102]], 'source-edit-no-newer', { multiSource: true });
testLifecycle('a recovered prior publication never re-runs any original reports', false, [[102]], 'recovered', { multiSource: true });
testLifecycle('an abort without a matching source never authorizes a fallback', false, [], 'missing-source', { multiSource: true });
testLifecycle('GitHub pause at fallback preflight retains the exact wake and the accepted reports', false, [[101, 102]], 'source', { multiSource: true, githubBudgetPause: true });

test('fallback preflight deferral never extends beyond the maximum collector lifetime or applies to ordinary PR work', async () => {
    const now = Date.now();
    const error = new GitHubRateLimitError(now + MAX_AUTOMATIC_CI_COOLDOWN_MS + AUTOMATIC_CI_WAKE_SLACK_MS + 1);
    const guard = guardWorkerIntake(() => true, { get: async () => null }, async () => { throw error; });
    const data = {
        repoOwner: 'test', repoName: 'sample', pullRequestNumber: 23, branchName: 'fixture', comments: [],
        automaticCiCooldown: { primaryJobId: 'original-1', fallbackJobId: 'fallback-1', role: 'fallback', generation: 'gen', expectedHeadSha: HEAD, route: { branchName: 'fixture' } },
    };
    const job = { id: 'fallback-1', name: 'processPullRequestComment', token: 'lock', timestamp: now, data,
        moveToDelayed: async () => { throw new Error('an out-of-scope fallback must not be delayed'); } };
    await assert.rejects(guard(job), error);
    const brief = new GitHubRateLimitError(now + 3_000);
    const ordinary = guardWorkerIntake(() => true, { get: async () => null }, async () => { throw brief; });
    await assert.rejects(ordinary({ ...job, data: { ...data, automaticCiCooldown: undefined } }), brief);
});

testLifecycle('released cancellation fences an accepted report before the primary joins it to its original inputs',
    false, [[100, 102]], undefined, { multiSource: true, cancelledClaims: [101] });
testLifecycle('released cancellation fences an accepted report even when fallback joins after the predecessor gate',
    false, [[102]], 'source', { multiSource: true, cancelledClaims: [101] });
testLifecycle('fallback settles without execution when every accepted report was a released cancelled claim',
    false, [], 'source', { multiSource: true, cancelledClaims: [101, 102] });

testLifecycle('a durable cancelled source stays out of fallback history after the edit removes its only accepted row',
    false, [[101, 102]], 'source-edit-no-newer', { multiSource: true, cancelledClaims: [100] });

test('only automatic batch history uses the cancellation fence, even without a collector', () => {
    const cancelled = { id: 100, body: 'canceled instruction' };
    const manual = { id: 401, body: 'independent human discussion' };
    assert.deepEqual(separateAutomaticCiDiscussion([cancelled, manual], [], automaticCiDiscussionCohort([], new Set([100]))), [manual]);
    assert.deepEqual(separateAutomaticCiDiscussion([cancelled, manual], []), [cancelled, manual]);
});

testLifecycle('source-only withdrawal carries a surviving original never offered to the collector',
    false, [[101, 102]], 'source', { multiSource: true, originalOnlySibling: true });
testLifecycle('a full collector does not crowd out a surviving original never offered to ingress',
    false, [Array.from({ length: 33 }, (_, i) => 101 + i)], 'source', { multiSource: true, originalOnlySibling: true, fullCollector: true });
testLifecycle('a newer accepted sibling revision wins over the older primary payload',
    false, [[101, 102]], 'source', { multiSource: true, newerSibling: true });
testLifecycle('durable Stop after handoff prevents execution of an original-only sibling',
    false, [], 'source-then-stop', { multiSource: true, originalOnlySibling: true });

testLifecycle('a primary-only original cannot revive an equal or newer collector withdrawal',
    false, [[102]], 'source', { multiSource: true, originalOnlySibling: true, tombstonedSibling: true });

testLifecycle('a registered but empty collector can carry an exact original sibling after source edit',
    false, [[101]], 'source-edit-no-newer', { multiSource: true, originalOnlySibling: true, emptyCollector: true });

testLifecycle('source withdrawal cannot grant fallback authority after the collector ledger is lost',
    false, [], 'source', { multiSource: true, originalOnlySibling: true, emptyCollector: true, missingCollector: true });

testLifecycle('failed delayed-set CAS leaves provisional state unable to seed fallback originals or receipts',
    false, [], 'source', { multiSource: true, originalOnlySibling: true, emptyCollector: true, failedRegistration: true });
