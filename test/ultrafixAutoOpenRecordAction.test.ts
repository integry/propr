import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createUltrafixRedis } from './fixtures/ultrafixRedisDouble.js';
import type { UltrafixContinuationParams } from '../src/jobs/ultrafixLoopContinuation.js';
import type { UltrafixAction, UltrafixLoopState } from '../src/jobs/ultrafixOrchestrationService.js';
import { getUltrafixStepJobId } from '../src/jobs/ultrafixStepIdentity.js';

// Exercise the real continuation preflight, completion state persistence and
// successor decision, replacing only external GitHub and queue-facing calls.
const enqueueNextStep = mock.fn(async (..._args: unknown[]) => true);
mock.module('@propr/core', { namedExports: {
    getAuthenticatedOctokit: async () => ({}),
    withRetry: async (run: () => Promise<unknown>) => run(), retryConfigs: { githubApi: {} },
    loadUltrafixStallLimit: async () => 4,
} });
mock.module('../src/jobs/ultrafixLoopContinuationHelpers.js', { namedExports: {
    enqueueNextStep,
    hasUltrafixLabel: async () => true,
    evaluateReadiness: async () => ({ ready: true, reasons: [] }),
    finishUltrafixLoop: async () => { throw new Error('unexpected finish'); },
} });
mock.module('../src/jobs/ultrafixEscalation.js', { namedExports: { recordUltrafixEscalationReview: async () => { throw new Error('unexpected escalation'); } } });
mock.module('../src/jobs/prCommentJobUtils.js', { namedExports: { fetchAllComments: async () => [] } });
mock.module('../src/jobs/reviewCommentGatherer.js', { namedExports: { getPendingReviewState: async () => ({ reviewStatus: 'invalid', latestScore: null, isPartial: false }) } });
mock.module('../src/jobs/ultrafixCiWait.js', { namedExports: { applyUltrafixCiDeferral: async () => { throw new Error('unexpected deferral'); } } });
mock.module('../src/jobs/ultrafixDeferredResume.js', { namedExports: {
    DEFERRED_CLAIM_RETRY_REASON: 'deferred', NEXT_STEP_ALREADY_QUEUED_REASON: 'duplicate',
    resumeDeferredContinuation: async () => { throw new Error('unexpected resume'); }, sweepUltrafixResumeCandidates: async () => [],
} });
const { createDefaultState, getUltrafixStateKey, loadState, recordAction, saveState } = await import('../src/jobs/ultrafixOrchestrationService.js');
const { loadCurrentContinuationState } = await import('../src/jobs/ultrafixContinuationState.js');
const { continueUltrafixLoop } = await import('../src/jobs/ultrafixLoopContinuation.js');

const identity = { owner: 'fixture', repo: 'repo', pr: 42 };
const epoch = 1;
const key = getUltrafixStateKey(identity.owner, identity.repo, identity.pr);
const epochKey = 'ultrafix:automatic-work-epoch:fixture:repo:42';
const logicalId = (action: UltrafixAction, stepNumber: number) => getUltrafixStepJobId(identity.owner, identity.repo, identity.pr, { action, workEpoch: epoch, stepNumber });
const receiptId = logicalId('review', 1);
const meta = (action: UltrafixAction, ordinal: number) => ({ mode: 'ultrafix' as const, instructions: '', workEpoch: epoch, autoOpenReceiptId: receiptId, autoOpenStepId: logicalId(action, ordinal) });
const logger = { info: () => undefined, debug: () => undefined, warn: () => undefined, error: () => undefined };

async function fixture(overrides: Partial<UltrafixLoopState> = {}) {
    const redis = createUltrafixRedis();
    await redis.set(epochKey, String(epoch));
    await saveState(redis as never, { ...createDefaultState({ ...identity, workEpoch: epoch }), lastAction: 'review',
        autoOpenStartup: { receipt: { repository: 'fixture/repo', repositoryId: 7, pr: 42, prId: 11, head: 'a'.repeat(40), headRef: 'feature', baseRef: 'main', base: 'b'.repeat(40), source: 'webhook', actor: 'fixture', action: 'opened', deliveryId: 'original' }, jobId: receiptId, phase: 'admitted', deadline: 1700000000000 }, ...overrides,
    });
    return redis;
}
function continuation(redis: ReturnType<typeof createUltrafixRedis>, action: UltrafixAction, ordinal: number): UltrafixContinuationParams {
    return { owner: identity.owner, repo: identity.repo, pullRequestNumber: identity.pr, completedAction: action, ultrafixMeta: meta(action, ordinal), redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'synthetic' };
}
function recordParams(action: UltrafixAction, ordinal: number) {
    return { ...identity, action, workEpoch: epoch, stepMeta: meta(action, ordinal) };
}

test('two callbacks which both pass preflight can consume the logical review only once', async () => {
    const redis = await fixture();
    const params = continuation(redis, 'review', 1);
    const first = await loadCurrentContinuationState(params, epoch);
    const second = await loadCurrentContinuationState(params, epoch);
    assert.ok('state' in first && 'state' in second);
    assert.ok(await recordAction(redis as never, recordParams('review', 1)));
    const after = await redis.get(key);
    assert.equal(await recordAction(redis as never, recordParams('review', 1)), null);
    assert.equal(await redis.get(key), after, 'stale callback changed the committed state');
});

test('concurrent actual successful callbacks commit once and offer only one successor', async () => {
    const redis = await fixture();
    enqueueNextStep.mock.resetCalls();
    const originalGet = redis.get.bind(redis);
    // Both entrypoints capture an identical preflight state, then both capture
    // an identical state for recordAction before any callback can write.
    let stateReads = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const preflight = new Promise<void>(resolve => { releaseFirst = resolve; });
    const mutation = new Promise<void>(resolve => { releaseSecond = resolve; });
    mock.method(redis, 'get', async (requested: string) => {
        const raw = await originalGet(requested);
        if (requested === key) {
            stateReads++;
            if (stateReads <= 2) { if (stateReads === 2) releaseFirst(); await preflight; }
            else if (stateReads <= 4) { if (stateReads === 4) releaseSecond(); await mutation; }
        }
        return raw;
    });
    const results = await Promise.all([continueUltrafixLoop(continuation(redis, 'review', 1)), continueUltrafixLoop(continuation(redis, 'review', 1))]);
    assert.equal(results.filter(result => result.continued).length, 1);
    assert.equal(results.filter(result => result.reason === 'ultrafix_superseded').length, 1);
    assert.equal(enqueueNextStep.mock.callCount(), 1);
    assert.equal((await loadState(redis as never, identity.owner, identity.repo, identity.pr))?.reviewCount, 1);
});

test('CAS contention preserves unrelated same-epoch changes and retries only the still-current step', async () => {
    const redis = await fixture();
    const originalEval = redis.eval.bind(redis);
    let raced = false;
    mock.method(redis, 'eval', async (script: string, keyCount: number, ...args: string[]) => {
        if (!raced && script.includes('local current_state')) {
            raced = true;
            const state = JSON.parse((await redis.get(key))!) as UltrafixLoopState;
            await redis.set(key, JSON.stringify({ ...state, originalScope: 'new concurrent observation' }));
        }
        return originalEval(script, keyCount, ...args);
    });
    const result = await recordAction(redis as never, recordParams('review', 1));
    assert.ok(raced, 'completion did not compare the exact raw state');
    assert.equal(result?.reviewCount, 1);
    assert.equal(result?.originalScope, 'new concurrent observation');
});

test('takeover between snapshot and commit cannot change the newer loop', async () => {
    const redis = await fixture();
    const originalEval = redis.eval.bind(redis);
    let raced = false;
    const newer = createDefaultState({ ...identity, workEpoch: 2, goal: 9 });
    mock.method(redis, 'eval', async (script: string, keyCount: number, ...args: string[]) => {
        if (!raced) { raced = true; await redis.set(epochKey, '2'); await redis.set(key, JSON.stringify(newer)); }
        return originalEval(script, keyCount, ...args);
    });
    assert.equal(await recordAction(redis as never, recordParams('review', 1)), null);
    assert.deepEqual(await loadState(redis as never, identity.owner, identity.repo, identity.pr), newer);
});

test('automatic completion fails closed for wrong lineage, missing identity, inactive or non-admitted state', async () => {
    const redis = await fixture();
    const before = await redis.get(key);
    for (const stepMeta of [undefined, { ...meta('review', 1), autoOpenReceiptId: 'wrong' }, meta('review', 2)]) {
        assert.equal(await recordAction(redis as never, { ...recordParams('review', 1), stepMeta }), null);
    }
    assert.equal(await redis.get(key), before);
    await redis.set(key, JSON.stringify({ ...JSON.parse(before!), active: false }));
    const inactive = await redis.get(key);
    assert.equal(await recordAction(redis as never, recordParams('review', 1)), null);
    assert.equal(await redis.get(key), inactive);
    const state = JSON.parse(before!) as UltrafixLoopState;
    state.autoOpenStartup!.phase = 'enqueue-uncertain';
    await redis.set(key, JSON.stringify(state));
    assert.equal(await recordAction(redis as never, recordParams('review', 1)), null);
});

test('manual loop retains ordinary completion behavior and rejects stray automatic metadata', async () => {
    const redis = await fixture({ autoOpenStartup: undefined });
    assert.equal(await recordAction(redis as never, recordParams('review', 1)), null);
    for (const expected of [1, 2]) {
        assert.equal((await recordAction(redis as never, { ...identity, action: 'review', workEpoch: epoch }))?.reviewCount, expected);
    }
});

for (const action of ['fix', 'validate'] as const) {
    test(`duplicate successful ${action} callbacks consume only their logical step`, async () => {
        const redis = await fixture({ reviewCount: 1, lastAction: 'review' });
        const params = recordParams(action, 1);
        const completed = await Promise.all([recordAction(redis as never, params), recordAction(redis as never, params)]);
        assert.equal(completed.filter(Boolean).length, 1);
        const state = await loadState(redis as never, identity.owner, identity.repo, identity.pr);
        assert.equal(state?.lastAction, action);
        assert.equal(state?.reviewCount, 1);
        assert.equal(state?.fixCount, action === 'fix' ? 1 : 0);
        if (action === 'validate') assert.deepEqual(state?.lastValidation, { remaining: null, declined: 0, failed: true });
    });
}
