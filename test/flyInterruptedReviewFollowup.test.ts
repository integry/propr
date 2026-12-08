import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { CommentJobData, UnprocessedComment } from '@propr/core';

// The control plane dies mid-/review on Fly Machines and a /use follow-up arrives right after it restarts
// (integry/propr-fly-fixture#164): the review resumes as a review, the follow-up runs only its own
// comment, and the review's orphaned agent Machine is destroyed without any job inspecting it.

const owner = 'integry';
const repo = 'propr-fly-fixture';
const pr = 164;
const pendingKey = `pending-pr-comments:${owner}:${repo}:${pr}`;

type QueuedJob = { id: string; name: string; data: CommentJobData; stalledCounter?: number; attemptsMade?: number };
const queue = { active: [] as QueuedJob[], waiting: [] as QueuedJob[], delayed: [] as QueuedJob[] };
const drains: string[] = [];
await mock.module('@propr/core', {
    namedExports: {
        getPendingPrCommentsKey: (o: string, r: string, n: number) => `pending-pr-comments:${o}:${r}:${n}`,
        issueQueue: { getActive: async () => queue.active, getWaiting: async () => queue.waiting, getDelayed: async () => queue.delayed },
        pendingCommentsRetainedUntil: async () => Date.now() + 3_600_000,
        // As in production: with only the active review job, a drain job is queued to claim the list.
        ensurePendingCommentDrain: async () => {
            if (queue.waiting.length > 0) return { state: 'pickup_queued' };
            const id = `pr-comments-batch-${owner}-${repo}-${pr}-drain`;
            drains.push(id);
            queue.waiting.push({ id, name: 'processPullRequestComment', data: { pullRequestNumber: pr, repoOwner: owner, repoName: repo, comments: [], llm: 'claude-sonnet55' } as CommentJobData });
            return { state: 'drain_queued', jobId: id };
        },
    },
});
const { claimPRCommentBatch } = await import('../src/jobs/prCommentCommandOwnership.ts');
const { FlyMachinesRuntime } = await import('../packages/core/src/agents/runtime/flyMachinesRuntime.ts');
const { ORPHANED_MACHINE_IDLE_MS } = await import('../packages/core/src/agents/runtime/fly/orphans.ts');
const { closeConnection } = await import('../packages/core/src/db/connection.ts');
const { localFlyEnv } = await import('./fixtures/flyLocalMachines.ts');
const { flyCrashRunSpec } = await import('./fixtures/flyCrashRunSpec.ts');
const { killWorkerMidRun, machinesRoot, waitFor } = await import('./fixtures/flyCrashHarness.ts');

after(closeConnection);

/** The pending-comment list in Redis (the list operations PR comment pickup uses without EVAL). */
function pendingRedis() {
    const lists = new Map<string, string[]>();
    const list = (key: string) => lists.get(key) ?? (lists.set(key, []), lists.get(key)!);
    return {
        lists,
        lrange: async (key: string) => [...list(key)],
        del: async (key: string) => { lists.delete(key); return 1; },
        rpush: async (key: string, ...values: string[]) => list(key).push(...values),
        lpush: async (key: string, ...values: string[]) => list(key).unshift(...values.reverse()),
        lrem: async (key: string, _count: number, value: string) => { lists.set(key, list(key).filter(entry => entry !== value)); return 1; },
        expire: async () => 1,
        pending: (key: string) => list(key).map(entry => (JSON.parse(entry) as UnprocessedComment).id),
    };
}

const logger = { info() {}, warn() {}, debug() {}, error() {} } as never;

test('a worker killed mid-/review, then a /use follow-up: the review resumes on its own, the follow-up takes only its comment, and the orphan is destroyed within about a minute', { timeout: 180_000 }, async t => {
    const { root, api } = machinesRoot(t);
    const taskId = 'pr-comments-batch-review';
    const reviewComment: UnprocessedComment = { id: 7518982503, createdAt: '2026-12-08T13:48:03Z', body: '', author: 'integry', type: 'issue',
        commandMode: 'review', requestedModels: ['claude-sonnet55'] };
    const reviewJob: QueuedJob = { id: taskId, name: 'processPullRequestComment', data: {
        pullRequestNumber: pr, repoOwner: owner, repoName: repo, llm: 'claude-sonnet55', comments: [reviewComment],
        commandMode: 'review', requestedModels: ['claude-sonnet55'], commandCommentId: reviewComment.id, commandCommentCreatedAt: reviewComment.createdAt, commandCommentType: 'issue',
    } as CommentJobData };
    queue.active.push(reviewJob);

    // The review's agent runs on its Machine when the control plane is SIGKILLed; it finishes afterwards.
    const { id } = await killWorkerMidRun(t, root, api, taskId);
    fs.writeFileSync(path.join(root, 'finish'), '');
    await waitFor(() => api.status(id) === 'exited 0', 'the review agent exits');
    assert.equal(fs.existsSync(path.join(api.runDir(id), 'workspace', 'result.bundle')), false, 'a review keeps no workspace result');

    // The control plane restarts. Its first Machines listing fails, as the API can right after a restart.
    api.failLists = 1;
    const restartedAt = Date.now();
    const runtime = new FlyMachinesRuntime(api, localFlyEnv(), async () => []);
    t.after(() => runtime.close());
    await runtime.initialize();
    assert.equal(api.gone_(id), false);

    // The /use follow-up arrives while BullMQ still lists the interrupted review job as active: it is stored for batching.
    const redis = pendingRedis();
    const useComment: UnprocessedComment = { id: 7518990001, createdAt: '2026-12-08T13:49:24Z', body: 'Tighten the error message', author: 'integry', type: 'issue',
        commandMode: 'use', requestedModels: ['antigravity-hydrogen'], llmOverride: 'antigravity-hydrogen' };
    await redis.rpush(pendingKey, JSON.stringify(useComment));
    // An older recovery path had also put the review's own comment back on the list.
    await redis.rpush(pendingKey, JSON.stringify(reviewComment));

    // BullMQ retries the stalled review job. It runs as the same /review, with only its own comment.
    const retried = { ...reviewJob, data: structuredClone(reviewJob.data), stalledCounter: 1, attemptsMade: 0 };
    const review = await claimPRCommentBatch(retried as never, [...retried.data.comments!], { redisClient: redis as never, correlatedLogger: logger });
    assert.deepEqual(review.commentsToProcess.map(comment => comment.id), [reviewComment.id]);
    assert.equal(retried.data.commandMode, 'review');
    assert.equal(retried.data.llm, 'claude-sonnet55');
    assert.deepEqual(retried.data.requestedModels, ['claude-sonnet55']);
    assert.equal(retried.data.commandCommentId, reviewComment.id);
    // The /use comment went back to the list with a job behind it.
    assert.deepEqual(redis.pending(pendingKey), [useComment.id]);
    assert.equal(drains.length, 1);

    // The drain job claims the list while the review runs: it processes the /use comment alone.
    queue.active.splice(0, queue.active.length, retried);
    await redis.rpush(pendingKey, JSON.stringify(reviewComment));
    const drainJob = queue.waiting.shift()!;
    const followup = await claimPRCommentBatch(drainJob as never, [], { redisClient: redis as never, correlatedLogger: logger });
    assert.deepEqual(followup.commentsToProcess.map(comment => comment.id), [useComment.id], 'the /review comment is left to its own job');
    assert.equal(drainJob.data.commandMode, 'use');
    assert.equal(drainJob.data.llm, 'antigravity-hydrogen');
    assert.deepEqual(redis.pending(pendingKey), []);

    // Nothing inspects the review's task or launches a Machine: the worker's own sweeps destroy the orphan.
    await waitFor(() => api.gone_(id), 'the orphaned review Machine is destroyed', 120_000);
    const goneAfterMs = Date.now() - restartedAt;
    assert.ok(goneAfterMs <= ORPHANED_MACHINE_IDLE_MS + 15_000, `destroyed ${goneAfterMs} ms after the restart`);
    assert.ok(fs.existsSync(path.join(api.dir(id), 'destroyed')), 'the worker destroyed it; the guest did not wait out its retrieval window');

    // The review's retry runs on a new Machine and removes it.
    const retry = runtime.start(flyCrashRunSpec(), { taskId, timeout: 600_000 });
    assert.equal((await retry.wait()).exitCode, 0);
    await retry.release!();
    assert.ok(api.machines().every(machine => api.gone_(machine.id)), 'no agent Machine is left');
});
