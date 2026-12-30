import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import type { Job } from 'bullmq';
import type { CommentJobData } from '@propr/core';
import { createUltrafixRedis } from './fixtures/ultrafixRedisDouble.js';

const actual = await import('@propr/core');
let currentHead = 'reviewed-head';
let checkoutHead = 'reviewed-head';
await mock.module('@propr/core', { namedExports: {
    ...actual,
    getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { head: { sha: currentHead } } }) }),
    createHooklessGit: () => ({ revparse: async () => checkoutHead }),
    withRetry: async (run: () => Promise<unknown>) => run(),
} });
const { assertBoundStepHead, assertCurrentBoundStep, deferMovedBoundStep } = await import('../src/jobs/ultrafixBoundStepExecution.js');
const { createDefaultState, saveState, loadDeferredContinuation, saveDeferredContinuation } = await import('../src/jobs/ultrafixOrchestrationService.js');
const log = { warn() {}, info() {}, debug() {} } as never;

test('a delayed fix or validation cannot start work on a new API or checkout head', async () => {
    for (const commandMode of ['fix', 'validate'] as const) {
        const job = { data: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, commandMode,
            ultrafixReviewedHead: 'reviewed-head', ultrafixMeta: { mode: 'ultrafix', instructions: '', workEpoch: 0 }, correlationId: 'fixture' } } as Job<CommentJobData>;
        currentHead = checkoutHead = 'reviewed-head';
        await assertCurrentBoundStep(job, log, '/unused-fixture');
        currentHead = 'new-head';
        await assert.rejects(assertCurrentBoundStep(job, log), /reviewed_head_changed/);
        assert.throws(() => assertBoundStepHead(job, 'new-head'), /reviewed_head_changed/);
        currentHead = 'reviewed-head';
        checkoutHead = 'new-head';
        await assert.rejects(assertCurrentBoundStep(job, log, '/unused-fixture'), /reviewed_head_changed/);
        const redis = createUltrafixRedis();
        const identity = { owner: 'acme', repo: 'web', pr: 42 };
        await saveState(redis as never, { ...createDefaultState({ ...identity, goal: 8, maxCycles: 5 }), lastAction: 'review', reviewCount: 1 });
        assert.deepEqual(await deferMovedBoundStep(job, redis as never, log), { stopped: false, deferred: true });
        assert.equal((await loadDeferredContinuation(redis as never, identity.owner, identity.repo, identity.pr))?.nextAction, 'review');
        // A successor already durably recorded wins, even within this epoch.
        await saveDeferredContinuation(redis as never, { ...identity, nextAction: 'validate', reviewedHead: 'new-head', workEpoch: 0, reason: 'successor', savedAt: new Date().toISOString() });
        assert.equal((await deferMovedBoundStep(job, redis as never, log)).deferred, false);
        assert.equal((await loadDeferredContinuation(redis as never, identity.owner, identity.repo, identity.pr))?.reason, 'successor');
    }
});
