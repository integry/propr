import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { AutomaticCiCooldownJob, CommentJobData, UnprocessedComment } from '../packages/core/src/queue/taskQueue.types.js';
import { readAutomaticCiCooldownSchedule, verifyAutomaticCiCooldownWake } from '../packages/core/src/queue/automaticCiCooldownWake.js';
import {
    automaticCiCooldownReceiptKey, createAutomaticCiCooldownIngress, publishAutomaticCiCooldownIngress,
} from '../packages/core/src/webhook/automaticCiCooldownIngress.js';
import { AutomaticCiCooldownSpool } from '../packages/core/src/webhook/automaticCiCooldownSpool.js';
import { classifyAutomaticCiReport } from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';
import { activateAutomaticCiBatch, automaticCiBatchHandle, finishAutomaticCiQueueAttempt, inspectAutomaticCiPrimary } from '../src/jobs/prAutomaticCiBatch.js';
import { automaticCiFixtureRedisPort } from './helpers/automaticCiFixtureRedis.js';

const HEAD = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
const BOT = 'propr-fixture[bot]';

function makeComment(repoOwner: string, id: number) {
    const value = {
        id, user: { login: BOT, id: 33, type: 'Bot' },
        issue_url: `https://api.github.com/repos/${repoOwner}/sample/issues/23`,
        body: ['CI failed: fixtures', '', 'Please investigate and fix this CI failure.', '',
            '<!-- propr:ci-failure-followup key="' + 'e'.repeat(64) + '" -->',
            '<!-- propr:ci-failure-head sha="' + HEAD + '" -->'].join('\n'),
        updated_at: '2026-01-03T03:02:01Z',
    };
    const report = classifyAutomaticCiReport({ owner: repoOwner, repo: 'sample', prNumber: 23 }, value,
        { eventType: 'issue_comment', hasExplicitCommand: false, hasExplicitModel: false }, new Set([BOT]));
    assert.ok(report);
    const comment: UnprocessedComment = { id, author: BOT, type: 'issue', body: value.body, automaticCiReport: report };
    return { report, comment };
}

async function startFixture(t: TestContext, port: number) {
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
    const later = [makeComment(name, 101), makeComment(name, 102)];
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
    const fallback = await queue.add('processPullRequestComment', {
        ...ref, comments: [], automaticCiCooldown: { ...marker, role: 'fallback' },
    }, { jobId: ids.fallbackJobId, delay: 1_800 });
    const primary = await queue.add('processPullRequestComment', {
        ...ref, comments: [first.comment], automaticCiCooldown: { ...marker, role: 'primary' },
    }, { jobId: ids.primaryJobId, delay: 1_300 });
    const wake = await readAutomaticCiCooldownSchedule(queue, scope, ids);
    assert.ok(wake);
    assert.equal(await publishAutomaticCiCooldownIngress(tracked, spool, scope, wake.schedule, wake.proof, HEAD), true);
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
    await Promise.all(later.map(async row => assert.equal(await collect({ route: scope, evidence: row.report }), true)));
    assert.equal(await collect({ route: { ...scope, pullRequestNumber: 24 }, evidence: later[0].report }), false);
    assert.equal(await collect({ route: scope, evidence: later[0].report }), true);
    assert.equal((await primary.getState()), 'delayed');
    assert.equal((await fallback.getState()), 'delayed');
    assert.deepEqual((await queue.getJob(primary.id!))?.data.comments?.map(comment => comment.id), [100]);

    async function run(stopPrimary: boolean, early?: 'global' | 'source' | 'source-then-stop' | 'closed-before-fallback') {
        const executions: number[][] = [];
        if (stopPrimary) await primary.remove();
        if (early) {
            // An accepted overlay entry for the original ID must not re-enter
            // as a sibling after that original was withdrawn or recovered.
            assert.equal(await collect({ route: scope, evidence: first.report }), true);
            usedKeys.add(automaticCiCooldownReceiptKey(first.report));
        }
        worker = new Worker<CommentJobData>(name, async job => {
            const token = `lease-${job.id}`;
            await redis.set(key, token, 'PX', 10_000);
            const handle = automaticCiBatchHandle(job, key, token);
            assert.ok(handle);
            if (job.id === ids.primaryJobId && early) {
                const outcome = { status: 'cancelled', reason: early === 'global' ? 'cancelled_pr_closed' : 'comment_deleted' };
                await assert.rejects(finishAutomaticCiQueueAttempt({ id: job.id, data: job.data, queueQualifiedName: job.queueQualifiedName,
                    token: 'not-the-active-lock' }, outcome, spool), /lease/);
                await finishAutomaticCiQueueAttempt(job, outcome, spool);
                await finishAutomaticCiQueueAttempt(job, outcome, spool); // lost acknowledgement
                return 'retired';
            }
            if (job.id === ids.fallbackJobId && early === 'closed-before-fallback') {
                await finishAutomaticCiQueueAttempt(job, { status: 'cancelled', reason: 'cancelled_pr_closed' }, spool);
                assert.equal((await spool.readHandoff(scope, handle.lease)).status, 'terminal');
                return 'skip';
            }
            const result = await activateAutomaticCiBatch({
                handle, spool,
                readPrimary: handle => inspectAutomaticCiPrimary(handle, id => queue.getJob(id), async id => stopPrimary || early === 'source-then-stop'
                    ? { taskId: id, terminalReason: 'cancelled_by_user', state: 'cancelled', correlationId: ref.correlationId,
                        issueRef: { repoOwner: ref.repoOwner, repoName: ref.repoName, number: ref.pullRequestNumber } }
                    : null),
                checkActive: async () => true,
                verify: async (_scope, row) => {
                    const expected = later.find(comment => comment.report.commentId === row.id);
                    assert.ok(expected);
                    assert.equal(row.revision, expected.report.updatedAt);
                    assert.deepEqual(JSON.parse(row.payload), { evidence: expected.report, headSha: HEAD });
                    return { status: 'current', headSha: HEAD, comment: expected.comment };
                },
            });
            if (result.status === 'ready') {
                executions.push([...(job.data.comments ?? []), ...result.overlay].map(comment => comment.id));
                await spool.settleHandoff(scope, handle.lease);
            } else assert.equal(result.status, 'skip');
            return result.status;
        }, { connection });
        if (!stopPrimary) assert.equal(await primary.waitUntilFinished(events, 5_000), early ? 'retired' : 'ready');
        assert.equal(await fallback.waitUntilFinished(events, 5_000), early === 'source' ? 'ready' : 'skip');
        // Replay after terminal disposition must not cause another normal task.
        assert.equal(await collect({ route: scope, evidence: later[0].report }), true);
        return executions;
    }
    return { run };
}

function testLifecycle(name: string, stopPrimary: boolean, expected: number[][], early?: 'global' | 'source' | 'source-then-stop' | 'closed-before-fallback') {
    test(name, { timeout: 10_000 }, async t => {
        const port = automaticCiFixtureRedisPort();
        if (!port) {
            t.skip('An explicitly isolated Redis port is required for the real BullMQ fixture');
            return;
        }
        const fixture = await startFixture(t, Number(port));
        assert.deepEqual(await fixture.run(stopPrimary, early), expected);
    });
}

testLifecycle('verified arrivals join one original retry without altering its job payload or running fallback', false, [[100, 101, 102]]);
testLifecycle('operator Stop on the delayed primary retires accepted CI arrivals without invoking fallback', true, []);

testLifecycle('a pre-seal PR withdrawal retires every accepted report within one wake', false, [], 'global');
testLifecycle('a withdrawn original leaves only the independent accepted reports to the exact fallback', false, [[101, 102]], 'source');
testLifecycle('a durable Stop after pre-seal source withdrawal wins over fallback', false, [], 'source-then-stop');
testLifecycle('withdrawal at fallback preflight settles its own transferred reports without a run', false, [], 'closed-before-fallback');
