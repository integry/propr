import { parentExecutionMarker, parentScopeFromCommentJob, parentScopeFromIssueBody } from '../packages/core/src/agents/agentRunNesting.js';
/**
 * End-to-end recovery of an Ultrafix loop stranded by a CI failure.
 *
 * Each scenario drives the full lifecycle: a fix completes while CI is red and
 * the review is deferred; a CI-failure follow-up (or developer push) bumps the
 * automatic work epoch, which drops the deferred record; CI turns green and a
 * check_run / check_suite / polling trigger calls `resumeDeferredContinuation`.
 */

import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { worktreeDiskPressureDetails } from '../packages/core/src/storage/diskPressure.js';
import { createUltrafixRedis, withResumeIndex, type UltrafixRedisDouble } from './fixtures/ultrafixRedisDouble.js';

// --- Fake BullMQ queue: retains jobs by ID like BullMQ does ---

interface FakeJob {
    id: string;
    name: string;
    data: Record<string, any>;
    opts: Record<string, any>;
    state: 'waiting' | 'active' | 'delayed' | 'prioritized' | 'completed' | 'failed';
}

const queuedJobs = new Map<string, FakeJob>();

function fakeJobHandle(job: FakeJob) {
    return {
        ...job,
        getState: async () => job.state,
        remove: async () => { queuedJobs.delete(job.id); },
    };
}

async function addToFakeQueue(name: string, data: Record<string, any>, opts: Record<string, any> = {}) {
    const id = String(opts.jobId);
    // BullMQ silently ignores an add whose job ID is already retained.
    if (queuedJobs.has(id)) return fakeJobHandle(queuedJobs.get(id)!);
    const job: FakeJob = { id, name, data, opts, state: opts.delay ? 'delayed' : 'waiting' };
    queuedJobs.set(id, job);
    return fakeJobHandle(job);
}
const mockQueueAdd = mock.fn(addToFakeQueue);
let hideQueueScan = false;
const mockQueueGetJobs = mock.fn(async (states: string[] = []) => hideQueueScan ? [] :
    [...queuedJobs.values()].filter(job => states.includes(job.state)).map(fakeJobHandle));
const mockQueueGetJob = mock.fn(async (jobId: string) => {
    const job = queuedJobs.get(jobId);
    return job ? fakeJobHandle(job) : undefined;
});
const mockGetIssueQueue = mock.fn(async () => ({
    add: mockQueueAdd,
    getJobs: mockQueueGetJobs,
    getJob: mockQueueGetJob,
}));

// --- GitHub: PR labels and CI status ---

let prLabels: string[] = ['ultrafix'];
const mockOctokitRequest = mock.fn(async (route: string) => (
    route.startsWith('GET') ? { data: { labels: prLabels.map(name => ({ name })) } } : { data: {} }
));

type CheckStatus = { count: number; allPassing: boolean; anyPending: boolean; anyFailed: boolean };
const RED: CheckStatus = { count: 2, allPassing: false, anyPending: false, anyFailed: true };
const GREEN: CheckStatus = { count: 2, allPassing: true, anyPending: false, anyFailed: false };
let ciStatus: CheckStatus = RED;
let prHead = 'red-head-sha';
const mockGetCheckRunsStatus = mock.fn(async () => ciStatus);
const mockAreAllChecksPassing = mock.fn(async () => ciStatus.allPassing);
const mockGetCurrentPRHead = mock.fn(async () => prHead);
const mockSafeRemoveLabel = mock.fn(async (_target: unknown, _label: string) => undefined);

// Epic finalization has its own tests (test/epicPrFinalization.test.ts).
await mock.module('../src/jobs/epicPrFinalization.js', { namedExports: { finalizeEpicPullRequest: async () => null } });
await mock.module('@propr/core', {
    namedExports: {
        parentScopeFromIssueBody,
        reevaluatePRAutoMerge: async () => undefined,
        AgentRegistry: {},
        logger: { info: () => {} },
        loadUltrafixEscalationSettings: async () => ({ enabled: false, models: [], patience: 3, maxReasoningLevels: 2 }),
        loadModelReasoningLevel: async () => '',
        DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS: 2 * 60 * 60 * 1000,
        loadUltrafixCiWaitTimeoutMs: async () => 2 * 60 * 60 * 1000,
        loadUltrafixStallLimit: async () => 4,
        resolveAgentModelReasoningLevel: () => undefined,
        resolveRuntimeModelReasoningLevel: () => null,
        resolveLlmLabel: async (model: string) => ({ agentAlias: model.split(':')[0], model: model.split(':')[1] }),
        resolveConfiguredModel: async (model: string) => model,
        findPlanIssueByRepoAndPR: async () => null,
        gateAutoMergeArming: async () => ({ arm: false }),
        recoverCiFailureFollowups: async () => undefined,
        generateCorrelationId: () => 'recovery-correlation-id',
        getAuthenticatedOctokit: async () => ({ request: mockOctokitRequest }),
        getIssueQueue: mockGetIssueQueue,
        isWorktreeDiskPressureError: (error: unknown) => error instanceof Error && error.name === 'WorktreeDiskPressureError',
        worktreeDiskPressureDetails,
        getPendingPrCommentsKey: (owner: string, repo: string, pr: number) => `pending:${owner}:${repo}:${pr}`,
        retryConfigs: { githubApi: {} },
        safeRemoveLabel: mockSafeRemoveLabel,
        withUltrafixLabelTransition: async (_redis: unknown, _identity: unknown, operation: () => Promise<unknown>) => operation(),
        withRetry: async (operation: () => Promise<unknown>) => operation(),
    },
});

await mock.module('../src/github/autoMergeOperations.js', {
    namedExports: { enableAutoMerge: async () => ({ success: true }) },
});

await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: { fetchAllComments: async () => [] },
});

await mock.module('../src/jobs/reviewCommentGatherer.js', {
    namedExports: {
        getPendingReviewState: async () => ({
            latestScore: 5,
            reviewStatus: 'valid_with_blockers',
            hasPendingReview: true,
            unprocessedComments: [],
            isPartial: false,
        }),
    },
});

const {
    continueUltrafixLoop,
    resumeDeferredContinuation,
    setCheckRunDeps,
    sweepUltrafixResumeCandidates,
} = await import('../src/jobs/ultrafixLoopContinuation.js');
const {
    getUltrafixAutomaticWorkEpoch,
    getUltrafixRearmRetryKey,
    invalidateUltrafixAutomaticWork,
    loadDeferredContinuation,
    loadRearmRetry,
    loadState,
    saveDeferredContinuation,
    saveState,
    startLoop,
} = await import('../src/jobs/ultrafixOrchestrationService.js');
const { enqueueNextStep, getUltrafixStepJobId } = await import('../src/jobs/ultrafixLoopContinuationHelpers.js');
const { getUltrafixCiWaitKey, ULTRAFIX_CI_TIMEOUT_REASON } = await import('../src/jobs/ultrafixCiWait.js');
const {
    evaluateStrandedLoopRearm,
    getUltrafixResumeClaimKey,
    hasUltrafixResumeCandidate,
    MAX_FAILED_STEP_RECOVERIES,
    recordFailedStepInState,
} = await import('../src/jobs/ultrafixResumeClaim.js');
const { getUltrafixAutomaticWorkEpochKey } = await import('../src/jobs/ultrafixAutomaticWorkEpoch.js');
const { ULTRAFIX_RESUME_SWEEP_LEASE_KEY } = await import('../src/jobs/ultrafixResumeIndex.js');
const { IN_FLIGHT_STEP_RETRY_DELAY_MS } = await import('../src/jobs/ultrafixStrandedLoopRearm.js');
const { recordFailedUltrafixStep } = await import('../src/jobs/ultrafixFailedStep.js');
const { getUltrafixStepEnqueueKey, ULTRAFIX_STEP_ENQUEUE_GRACE_MS } = await import('../src/jobs/ultrafixStepEnqueueMarker.js');
const { handleExhaustedUltrafixStep } = await import('../src/jobs/ultrafixExhaustedStep.js');
const {
    getDiskPressureWait,
    ULTRAFIX_DISK_PRESSURE_REASON,
    ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS,
} = await import('../src/jobs/ultrafixDiskPressureWait.js');
const { getConsecutiveFailedSteps } = await import('../src/jobs/ultrafixResumeClaim.js');

const createRedis = createUltrafixRedis;
type FakeRedis = UltrafixRedisDouble;

const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };
const OWNER = 'acme';
const REPO = 'web';

function reviewJobs(pr: number) {
    return [...queuedJobs.values()].filter(job => job.data.pullRequestNumber === pr && job.data.commandMode === 'review');
}

/** Mark every queued job as finished, as if the worker had processed it. */
function drainQueue() {
    for (const job of queuedJobs.values()) job.state = 'completed';
}

/**
 * Drive a loop into the stranded state: the automated fix finishes on red CI,
 * the next review is deferred, then a CI-failure follow-up pushes a fix commit,
 * which bumps the automatic work epoch and removes the deferred record.
 */
async function strandLoopAfterCiFailure(
    pr: number,
    stateOverrides: Record<string, unknown> = {},
    startOverrides: { instructions?: string; userId?: string; sourceCommentId?: number } = {},
    { followUpPushed = true }: { followUpPushed?: boolean } = {},
): Promise<FakeRedis> {
    const redis = createRedis();
    const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr, goal: 8, maxCycles: 5, pauseSeconds: 30, ...startOverrides }, false);
    await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 1, cycleCount: 0 });

    // 1. The automated fix completes while CI on its commit is red.
    ciStatus = RED;
    const paused = await continueUltrafixLoop({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: pr,
        completedAction: 'fix',
        ultrafixMeta: { mode: 'ultrafix', goal: 8, maxCycles: 5, pauseSeconds: 30, instructions: startOverrides.instructions ?? '', workEpoch: state.workEpoch },
        redisClient: redis as never,
        correlatedLogger: logger as never,
        correlationId: 'fix-correlation-id',
        currentJobId: 'completed-fix-job',
    });
    assert.equal(paused.deferred, true, 'red CI pauses the loop');
    assert.equal(paused.nextAction, 'review');
    assert.notEqual(await loadDeferredContinuation(redis as never, OWNER, REPO, pr), null);
    assert.equal(reviewJobs(pr).length, 0);

    if (Object.keys(stateOverrides).length > 0) {
        const current = await loadState(redis as never, OWNER, REPO, pr);
        await saveState(redis as never, { ...current!, ...stateOverrides });
    }

    // 2. A CI-failure follow-up pushes a fix commit and fences older automatic work.
    const epochBefore = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, pr);
    await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, pr);
    // Unless told otherwise, the follow-up has already pushed its commit.
    if (followUpPushed) prHead = `follow-up-fix-sha-${pr}`;
    assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, pr), epochBefore + 1);
    assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, pr), null, 'deferred record removed');
    assert.equal((await loadState(redis as never, OWNER, REPO, pr))?.active, true, 'loop is still active');
    return redis;
}

/**
 * Capture the Redis contents right after the re-arm reserves its epoch: what a
 * process terminated before handing the loop to the queue or a deferred record
 * would leave behind.
 */
function captureAfterOwnership(redis: FakeRedis): () => Map<string, string> | undefined {
    let captured: Map<string, string> | undefined;
    const evaluate = redis.eval.bind(redis);
    redis.eval = async (script: string, keyCount: number, ...args: string[]) => {
        const result = await evaluate(script, keyCount, ...args);
        if (script.includes('-- reserve epoch and replace state') && result) captured ??= new Map(redis.store);
        return result;
    };
    return () => captured;
}

/**
 * Capture the Redis contents right after a resume claims (removes) the PR's
 * deferred record: what a process terminated before settling it would leave.
 */
function captureAfterDeferredClaim(redis: FakeRedis, pr: number): () => Map<string, string> | undefined {
    let captured: Map<string, string> | undefined;
    const deferredKey = `ultrafix:deferred:${OWNER}:${REPO}:${pr}`;
    const evaluate = redis.eval.bind(redis);
    redis.eval = async (script: string, keyCount: number, ...args: string[]) => {
        const result = await evaluate(script, keyCount, ...args);
        if (args[0] === deferredKey && script.includes("redis.call('DEL', KEYS[1])") && result) captured ??= new Map(redis.store);
        return result;
    };
    return () => captured;
}

/** A fresh process over the captured Redis contents; the dead holder's claim has expired. */
function restartFrom(captured: Map<string, string>, pr: number): FakeRedis {
    const redis = createRedis();
    for (const [key, value] of captured) {
        if (key !== getUltrafixResumeClaimKey(OWNER, REPO, pr)) redis.store.set(key, value);
    }
    queuedJobs.clear();
    return redis;
}

/** 3. All checks on the new head turn green and a check event wakes the loop. */
function checksTurnGreen(redis: FakeRedis, pr: number) {
    ciStatus = GREEN;
    return resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr }, redis as never, logger as never);
}

describe('Ultrafix recovery after a CI failure', () => {
    beforeEach(() => {
        queuedJobs.clear();
        hideQueueScan = false;
        prLabels = ['ultrafix'];
        ciStatus = RED;
        prHead = 'red-head-sha';
        mockQueueAdd.mock.resetCalls();
        mockQueueGetJobs.mock.restore();
        mockQueueAdd.mock.restore();
        mockGetCheckRunsStatus.mock.restore();
        mockOctokitRequest.mock.restore();
        mockOctokitRequest.mock.resetCalls();
        mockSafeRemoveLabel.mock.resetCalls();
        setCheckRunDeps({
            areAllChecksPassing: mockAreAllChecksPassing,
            getCurrentPRHead: mockGetCurrentPRHead,
            getCheckRunsStatus: mockGetCheckRunsStatus,
        });
    });

    test('recovers a stranded loop once checks turn green', async () => {
        const redis = await strandLoopAfterCiFailure(101);
        const fencedEpoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 101);

        const result = await checksTurnGreen(redis, 101);
        const newEpoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 101);
        assert.equal(newEpoch, fencedEpoch + 1, 'the re-arm reserves its own epoch');

        assert.equal(result.continued, true);
        assert.equal(result.reason, 'stranded_loop_rearmed');
        assert.equal(result.nextAction, 'review');
        const reviews = reviewJobs(101);
        assert.equal(reviews.length, 1, 'exactly one review cycle scheduled');
        assert.equal(reviews[0].data.ultrafixMeta.workEpoch, newEpoch, 'review runs under the new epoch');
        assert.equal(reviews[0].opts.delay, 30_000, 'configured pause applies');
        const state = await loadState(redis as never, OWNER, REPO, 101);
        assert.equal(state?.active, true);
        assert.equal(state?.workEpoch, newEpoch, 'loop ownership moved to the new epoch');
        assert.ok(mockGetCurrentPRHead.mock.callCount() > 0, 'readiness checked the live PR head');
    });

    test('does not resume while the follow-up commit is still red', async () => {
        const redis = await strandLoopAfterCiFailure(102);

        const result = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 102 }, redis as never, logger as never);

        assert.equal(result.continued, false);
        assert.equal(result.deferred, true);
        assert.match(result.reason, /checks_not_passing/);
        assert.equal(reviewJobs(102).length, 0);
        assert.equal((await loadState(redis as never, OWNER, REPO, 102))?.active, true, 'loop stays armed for the next trigger');
        const newEpoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 102);
        assert.equal((await loadDeferredContinuation(redis as never, OWNER, REPO, 102))?.workEpoch, newEpoch,
            'the review waits as an ordinary deferral under the new epoch');

        // The next trigger after CI recovers still resumes the loop.
        const recovered = await checksTurnGreen(redis, 102);
        assert.equal(recovered.reason, 'deferred_resumed');
        assert.equal(reviewJobs(102).length, 1);
        assert.equal(reviewJobs(102)[0].data.ultrafixMeta.workEpoch, newEpoch);
    });

    test('prevents double-firing when several check events arrive together', async () => {
        const redis = await strandLoopAfterCiFailure(103);
        ciStatus = GREEN;

        // check_run, check_suite and the polling reconciler all fire at once.
        const results = await Promise.all([1, 2, 3].map(() =>
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 103 }, redis as never, logger as never)));

        assert.equal(results.filter(result => result.continued).length, 1);
        assert.equal(reviewJobs(103).length, 1, 'only one review job enqueued');

        // A later event while that review is still queued must not add another:
        // the loop's current epoch owns it, so the event has nothing to resume.
        mockQueueGetJobs.mock.resetCalls();
        const late = await checksTurnGreen(redis, 103);
        assert.equal(late.continued, false);
        assert.equal(late.reason, 'no_deferred_continuation');
        assert.equal(mockQueueGetJobs.mock.callCount(), 0);
        assert.equal(reviewJobs(103).length, 1);
    });

    test('does not enqueue a duplicate while an Ultrafix job is active in BullMQ', async () => {
        const redis = await strandLoopAfterCiFailure(104);
        queuedJobs.set('running-ultrafix-review', {
            id: 'running-ultrafix-review',
            name: 'processPullRequestComment',
            data: { repoOwner: OWNER, repoName: REPO, pullRequestNumber: 104, ultrafixMeta: { mode: 'ultrafix' } },
            opts: {},
            state: 'active',
        });

        const result = await checksTurnGreen(redis, 104);

        assert.equal(result.continued, false);
        assert.match(result.reason, /follow_up_jobs_active/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    /**
     * Deferred resume enqueues the review with its pause delay; the sweep then
     * runs before the job starts (a retry obligation makes the loop a
     * candidate) and its queue scan misses the job, as in #3642.
     */
    async function sweepBeforeReviewStarts(pr: number) {
        const redis = await strandLoopAfterCiFailure(pr);
        const resumed = await checksTurnGreen(redis, pr);
        assert.equal(resumed.continued, true);
        const [first] = reviewJobs(pr);
        const epoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, pr);
        assert.equal(first.data.ultrafixMeta.workEpoch, epoch);
        await redis.set(getUltrafixRearmRetryKey(OWNER, REPO, pr), JSON.stringify({
            owner: OWNER, repo: REPO, pr, workEpoch: epoch, reason: 'test', savedAt: new Date().toISOString(),
        }));
        hideQueueScan = true;
        return { redis, first, epoch };
    }

    test('the sweep does not re-arm a loop whose delayed review was just enqueued', async () => {
        const { redis, first, epoch } = await sweepBeforeReviewStarts(105);
        assert.equal(first.state, 'delayed');

        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['rearm_not_ready: step_recently_enqueued']);
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 105), epoch, 'the review is not superseded');
        assert.deepEqual(reviewJobs(105).map(job => job.id), [first.id], 'no second review');
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 105);
        assert.ok(retry?.notBefore && Date.parse(retry.notBefore) > Date.now(), 'the next look is backed off');
        assert.equal((await loadState(redis as never, OWNER, REPO, 105))?.failedStepStreak, undefined, 'nothing counted as failed');

        // The review starts and runs under its own, still current epoch.
        first.state = 'active';
        await redis.del(getUltrafixRearmRetryKey(OWNER, REPO, 105));
        await redis.set(getUltrafixRearmRetryKey(OWNER, REPO, 105), JSON.stringify({
            owner: OWNER, repo: REPO, pr: 105, workEpoch: epoch, reason: 'test', savedAt: new Date().toISOString(),
        }));
        const again = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(again.map(outcome => outcome.result.continued), [false]);
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 105), epoch);
    });

    test('the sweep does not re-arm a loop whose review is waiting for agent capacity', async () => {
        const { redis, first, epoch } = await sweepBeforeReviewStarts(191);
        // The worker picked the review up, the agent was saturated, and the job moved back to delayed.
        first.state = 'delayed';
        first.data.agentCapacityRetryAt = Date.now() + 60_000;
        first.data.agentCapacityDeferrals = 3;

        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['rearm_not_ready: step_recently_enqueued']);
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 191), epoch);

        // A prioritized job is just as live, and the queue scan sees it.
        hideQueueScan = false;
        first.state = 'prioritized';
        await redis.set(getUltrafixStepEnqueueKey(OWNER, REPO, 191), 'unreadable');
        const scanned = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 191 }, redis as never, logger as never);
        assert.match(scanned.reason, /follow_up_jobs_active/);
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 191), epoch);
        assert.equal(reviewJobs(191).length, 1);
    });

    test('a step whose job is gone is re-armed only once the enqueue grace period has passed', async () => {
        const { redis, first, epoch } = await sweepBeforeReviewStarts(192);
        queuedJobs.delete(first.id);
        const held = await checksTurnGreen(redis, 192);
        assert.equal(held.reason, 'rearm_not_ready: step_recently_enqueued');

        const markerKey = getUltrafixStepEnqueueKey(OWNER, REPO, 192);
        const marker = JSON.parse((await redis.get(markerKey))!);
        await redis.set(markerKey, JSON.stringify({ ...marker, enqueuedAt: Date.now() - marker.delayMs - ULTRAFIX_STEP_ENQUEUE_GRACE_MS - 1 }));
        const rearmed = await checksTurnGreen(redis, 192);
        assert.equal(rearmed.reason, 'stranded_loop_rearmed');
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 192), epoch + 1);
    });

    test('enforces the max cycles circuit breaker', async () => {
        const redis = await strandLoopAfterCiFailure(106, { reviewCount: 5, fixCount: 5, cycleCount: 5 });

        const result = await checksTurnGreen(redis, 106);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'cycles_exhausted');
        assert.equal(reviewJobs(106).length, 0, 'no further review');
        const state = await loadState(redis as never, OWNER, REPO, 106);
        assert.equal(state?.active, false);
        assert.equal(state?.completionStatus, 'failed');
    });

    test('enforces the rating goal circuit breaker', async () => {
        // Defensive state: a running loop does not record `finalScore` (a loop
        // that reaches its goal finishes at once), but one that does must not cycle on.
        const redis = await strandLoopAfterCiFailure(107, { finalScore: 9 });

        const result = await checksTurnGreen(redis, 107);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'goal_reached');
        assert.equal(reviewJobs(107).length, 0, 'no further review');
        // A succeeded loop clears its state, like a normal goal-reached finish.
        assert.equal(await loadState(redis as never, OWNER, REPO, 107), null);
    });

    test('respects removal of the ultrafix label while waiting for CI', async () => {
        const redis = await strandLoopAfterCiFailure(108);
        prLabels = [];

        const result = await checksTurnGreen(redis, 108);

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'label_removed');
        assert.equal(result.outcome, 'stopped');
        assert.equal(reviewJobs(108).length, 0);
        assert.equal(await loadState(redis as never, OWNER, REPO, 108), null, 'loop state cleaned up');
        assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, 108), null);
    });

    test('a failed label lookup keeps the loop and leaves a retry instead of clearing it', async () => {
        const redis = await strandLoopAfterCiFailure(132);
        const before = await loadState(redis as never, OWNER, REPO, 132);
        mockOctokitRequest.mock.mockImplementation(async (route: string) => {
            if (route.startsWith('GET')) throw new Error('502 Bad Gateway');
            return { data: {} };
        });

        const result = await checksTurnGreen(redis, 132);

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'rearm_not_ready: label_unverified');
        assert.deepEqual(await loadState(redis as never, OWNER, REPO, 132), before, 'the loop survives the API blip');
        assert.equal(reviewJobs(132).length, 0);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 132), 'the sweep will look again');

        // GitHub answers again: the sweep recovers the loop.
        mockOctokitRequest.mock.restore();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(132).length, 1);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 132), null);
    });

    test('a recovered loop keeps cycling after the resumed review finishes', async () => {
        const redis = await strandLoopAfterCiFailure(109);
        await checksTurnGreen(redis, 109);
        const [review] = reviewJobs(109);
        drainQueue();

        const next = await continueUltrafixLoop({
            owner: OWNER,
            repo: REPO,
            pullRequestNumber: 109,
            completedAction: 'review',
            ultrafixMeta: review.data.ultrafixMeta,
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: 'resumed-review-correlation-id',
            currentJobId: review.id,
            currentReviewCommentIds: [501],
            currentReviewResultCount: 1,
        });

        assert.equal(next.continued, true);
        assert.equal(next.nextAction, 'fix', 'the resumed review is honoured under the new epoch');
    });

    test('a trigger arriving while another holds the claim is re-run, not dropped', async () => {
        const redis = await strandLoopAfterCiFailure(110);
        // Trigger A (CI job A finished) reads check runs while job B is still running.
        ciStatus = { count: 2, allPassing: false, anyPending: true, anyFailed: false };
        let releaseRead!: () => void;
        const readHeld = new Promise<void>(resolve => { releaseRead = resolve; });
        let signalRead!: () => void;
        const reading = new Promise<void>(resolve => { signalRead = resolve; });
        mockGetCheckRunsStatus.mock.mockImplementationOnce(async () => {
            const observed = ciStatus;
            signalRead();
            await readHeld;
            return observed;
        });

        const first = resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 110 }, redis as never, logger as never);
        await reading;
        // Job B finishes inside A's window; its check_run and check_suite events arrive.
        ciStatus = GREEN;
        const second = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 110 }, redis as never, logger as never);
        const third = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 110 }, redis as never, logger as never);
        assert.equal(second.reason, 'resume_in_progress');
        assert.equal(third.reason, 'resume_in_progress');
        assert.equal(reviewJobs(110).length, 0);

        releaseRead();
        const result = await first;

        // A saw pending CI, then honoured the re-check request against green CI.
        assert.equal(result.continued, true);
        assert.equal(reviewJobs(110).length, 1, 'exactly one review once both triggers settle');
        assert.equal(redis.store.get('ultrafix:resume-recheck:acme:web:110'), undefined, 're-check request consumed');
        assert.equal(redis.store.get('ultrafix:resume-claim:acme:web:110'), undefined, 'claim released');
    });

    test('a recovered loop keeps the instructions and user that started it', async () => {
        process.env.SYSTEM_TASK_SECRET = 'recovered-goal-regression-root';
        const instructions = `Keep the public API stable.\n${parentExecutionMarker('b'.repeat(40), { repoOwner: OWNER, repoName: REPO, number: 111, commentId: 901 })}`;
        const redis = await strandLoopAfterCiFailure(111, {}, { instructions, userId: '4242', sourceCommentId: 901 });
        assert.equal((await loadState(redis as never, OWNER, REPO, 111))?.instructions, instructions);

        const result = await checksTurnGreen(redis, 111);

        assert.equal(result.reason, 'stranded_loop_rearmed');
        const [review] = reviewJobs(111);
        // The agent gets the text, not the signed proof retained in loop metadata.
        assert.equal(review.data.commandInstructions, 'Keep the public API stable.');
        assert.equal(review.data.ultrafixMeta.instructions, instructions);
        assert.equal(parentScopeFromCommentJob(review.data, review.data.comments), `goal:${'b'.repeat(40)}`);
        assert.equal(review.data.ultrafixMeta.sourceCommentId, 901);
        assert.equal(review.data.agentAdmissionParent, `goal:${'b'.repeat(40)}`);
        assert.equal(review.data.userId, '4242');

        assert.equal(parentScopeFromCommentJob({ ...review.data, pullRequestNumber: 112 }, review.data.comments), undefined);

        // Later steps inherit the restored metadata from the recovered review.
        drainQueue();
        const next = await continueUltrafixLoop({
            owner: OWNER, repo: REPO, pullRequestNumber: 111, completedAction: 'review',
            userId: review.data.userId, ultrafixMeta: review.data.ultrafixMeta,
            redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'resumed-review', currentJobId: review.id,
            currentReviewCommentIds: [601], currentReviewResultCount: 1,
        });
        assert.equal(next.nextAction, 'fix');
        const fix = [...queuedJobs.values()].find(job => job.data.pullRequestNumber === 111 && job.data.commandMode === 'fix');
        assert.equal(fix?.data.commandInstructions, 'Keep the public API stable.');
        assert.equal(fix?.data.ultrafixMeta.instructions, instructions);
        assert.equal(fix?.data.agentAdmissionParent, `goal:${'b'.repeat(40)}`);
        assert.equal(fix?.data.userId, '4242');
    });

    test('a recovery deferred on red CI keeps the instructions through the deferred resume', async () => {
        const instructions = 'Only touch the parser.';
        const redis = await strandLoopAfterCiFailure(112, {}, { instructions, userId: '77' });

        const red = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 112 }, redis as never, logger as never);
        assert.equal(red.deferred, true);
        const green = await checksTurnGreen(redis, 112);

        assert.equal(green.reason, 'deferred_resumed');
        const [review] = reviewJobs(112);
        assert.equal(review.data.commandInstructions, instructions);
        assert.equal(review.data.userId, '77');
    });

    test('a queue outage during recovery leaves a durable retry that the sweep honours', async () => {
        const redis = await strandLoopAfterCiFailure(113);
        ciStatus = GREEN;
        mockQueueGetJobs.mock.mockImplementation(async () => { throw new Error('queue unavailable'); });

        const failed = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 113 }, redis as never, logger as never);

        assert.match(failed.reason, /rearm_not_ready: .*follow_up_jobs_unknown/);
        assert.equal(reviewJobs(113).length, 0);
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 113);
        assert.ok(retry, 'retry obligation recorded');
        assert.equal(retry.workEpoch, await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 113));

        // The queue recovers; no further check event arrives, only the periodic sweep.
        mockQueueGetJobs.mock.restore();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(113).length, 1);
        assert.equal(redis.store.get(getUltrafixRearmRetryKey(OWNER, REPO, 113)), undefined, 'obligation released');
    });

    test('a failed enqueue after taking ownership is retried by the sweep', async () => {
        const redis = await strandLoopAfterCiFailure(114);
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async () => { throw new Error('queue unavailable'); });

        await assert.rejects(
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 114 }, redis as never, logger as never),
            /queue unavailable/,
        );
        assert.equal(reviewJobs(114).length, 0);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 114), 'retry obligation recorded');

        await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.equal(reviewJobs(114).length, 1);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 114), null);
    });

    test('a retry for a loop that has since ended is dropped without GitHub calls', async () => {
        const redis = await strandLoopAfterCiFailure(115);
        mockQueueGetJobs.mock.mockImplementation(async () => { throw new Error('queue unavailable'); });
        await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 115 }, redis as never, logger as never);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 115));
        const state = await loadState(redis as never, OWNER, REPO, 115);
        await saveState(redis as never, { ...state!, active: false });
        mockOctokitRequest.mock.resetCalls();

        await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 115), null);
        assert.equal(mockOctokitRequest.mock.callCount(), 0);
        assert.equal(reviewJobs(115).length, 0);
    });

    test('red CI on a recovered loop posts one notice and is bounded by the CI wait timeout', async () => {
        const posts = () => mockOctokitRequest.mock.calls.filter(call => String(call.arguments[0]).startsWith('POST'));
        const redis = await strandLoopAfterCiFailure(116);
        // The original deferral noticed the old head; the follow-up pushed a new one.
        assert.equal(posts().length, 1);
        assert.match(String((posts()[0].arguments[1] as { body: string }).body), /`red-hea`/);
        mockOctokitRequest.mock.resetCalls();

        const first = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 116 }, redis as never, logger as never);
        assert.equal(first.deferred, true);
        assert.equal(posts().length, 1, 'one CI deferral notice');
        assert.match(String((posts()[0].arguments[1] as { body: string }).body), /waiting for CI/);
        await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 116 }, redis as never, logger as never);
        assert.equal(posts().length, 1, 'no notice per poll');

        // The wait on this head started longer ago than the timeout.
        const waitKey = getUltrafixCiWaitKey(OWNER, REPO, 116);
        const wait = JSON.parse(redis.store.get(waitKey)!);
        redis.store.set(waitKey, JSON.stringify({ ...wait, since: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() }));

        const timedOut = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 116 }, redis as never, logger as never);

        assert.equal(timedOut.reason, ULTRAFIX_CI_TIMEOUT_REASON);
        assert.equal(timedOut.outcome, 'failed');
        const state = await loadState(redis as never, OWNER, REPO, 116);
        assert.equal(state?.active, false);
        assert.equal(state?.completionReason, ULTRAFIX_CI_TIMEOUT_REASON);
        assert.equal(reviewJobs(116).length, 0);
    });

    test('a re-arm on the head that already has a CI notice does not post another', async () => {
        const posts = () => mockOctokitRequest.mock.calls
            .filter(call => String(call.arguments[0]).startsWith('POST'))
            .filter(call => /waiting for CI/.test(String((call.arguments[1] as { body?: string }).body)));
        // The follow-up is still running: the PR head is the one CI failed on.
        const redis = await strandLoopAfterCiFailure(127, {}, {}, { followUpPushed: false });
        const waitKey = getUltrafixCiWaitKey(OWNER, REPO, 127);
        const original = JSON.parse(redis.store.get(waitKey)!);
        assert.equal(posts().length, 1, 'the original deferral posted its notice');

        // Other jobs on the same head finish and wake the stranded loop.
        const result = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 127 }, redis as never, logger as never);

        assert.match(result.reason, /^rearm_deferred: checks_not_passing/);
        assert.equal(posts().length, 1, 'one notice per head across the epoch handoff');
        const wait = JSON.parse(redis.store.get(waitKey)!);
        assert.equal(wait.workEpoch, result.workEpoch, 'the wait now belongs to the re-armed epoch');
        assert.equal(wait.headSha, original.headSha);
        assert.equal(wait.since, original.since, 'the CI wait timeout still counts from when this head first blocked');
        assert.equal(wait.noticePostedAt, original.noticePostedAt);
    });

    test('a wait left by an earlier loop on the same head does not carry over to a re-arm', async () => {
        const posts = () => mockOctokitRequest.mock.calls
            .filter(call => String(call.arguments[0]).startsWith('POST'))
            .filter(call => /waiting for CI/.test(String((call.arguments[1] as { body?: string }).body)));
        const redis = await strandLoopAfterCiFailure(128, {}, {}, { followUpPushed: false });
        const waitKey = getUltrafixCiWaitKey(OWNER, REPO, 128);
        const state = await loadState(redis as never, OWNER, REPO, 128);
        // The recorded wait predates this loop's current owner.
        const stale = { ...JSON.parse(redis.store.get(waitKey)!), workEpoch: state!.workEpoch - 1, since: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() };
        redis.store.set(waitKey, JSON.stringify(stale));
        mockOctokitRequest.mock.resetCalls();

        const result = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 128 }, redis as never, logger as never);

        assert.match(result.reason, /^rearm_deferred: checks_not_passing/, 'an unrelated old wait does not time the loop out');
        assert.equal(posts().length, 1, 'a fresh notice for this loop');
    });

    test('a continuation whose next step is already queued reports it instead of continuing', async () => {
        const redis = await strandLoopAfterCiFailure(117);
        await checksTurnGreen(redis, 117);
        const [review] = reviewJobs(117);
        review.state = 'active';
        const workEpoch = review.data.ultrafixMeta.workEpoch;
        const fixId = getUltrafixStepJobId(OWNER, REPO, 117, { action: 'fix', workEpoch, stepNumber: 2 });
        queuedJobs.set(fixId, { id: fixId, name: 'processPullRequestComment', data: { pullRequestNumber: 117, commandMode: 'fix' }, opts: {}, state: 'delayed' });

        const next = await continueUltrafixLoop({
            owner: OWNER, repo: REPO, pullRequestNumber: 117, completedAction: 'review',
            ultrafixMeta: review.data.ultrafixMeta, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'resumed-review', currentJobId: review.id,
            currentReviewCommentIds: [701], currentReviewResultCount: 1,
        });

        assert.equal(next.continued, false);
        assert.equal(next.reason, 'next_step_already_queued');
        assert.equal(next.nextAction, 'fix');
    });

    test('a deferred resume whose step is already queued reports it instead of continuing', async () => {
        const redis = await strandLoopAfterCiFailure(118);
        await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 118 }, redis as never, logger as never);
        const deferred = await loadDeferredContinuation(redis as never, OWNER, REPO, 118);
        assert.ok(deferred);
        const reviewId = getUltrafixStepJobId(OWNER, REPO, 118, { action: 'review', workEpoch: deferred.workEpoch!, stepNumber: 2 });
        queuedJobs.set(reviewId, { id: reviewId, name: 'processPullRequestComment', data: {}, opts: {}, state: 'delayed' });

        const result = await checksTurnGreen(redis, 118);

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'next_step_already_queued');
    });
    test('a deferred final fix whose first queue insertion fails is retried, not dropped', async () => {
        // Five reviews and four fixes with maxCycles 5: the fifth fix is still permitted.
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 119, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 5, fixCount: 4, cycleCount: 4 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 119, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'follow_up_jobs_active', workEpoch: state.workEpoch,
        });
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async () => { throw new Error('queue unavailable'); });

        await assert.rejects(
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 119 }, redis as never, logger as never),
            /queue unavailable/,
        );
        const restored = await loadDeferredContinuation(redis as never, OWNER, REPO, 119);
        assert.equal(restored?.nextAction, 'fix', 'the claimed fix is put back');
        assert.equal(restored?.workEpoch, state.workEpoch);

        // The queue recovers; only the periodic sweep runs.
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['deferred_resumed']);
        const fixes = [...queuedJobs.values()].filter(job => job.data.pullRequestNumber === 119 && job.data.commandMode === 'fix');
        assert.equal(fixes.length, 1, 'the permitted fifth fix is scheduled');
        const after = await loadState(redis as never, OWNER, REPO, 119);
        assert.equal(after?.active, true);
        assert.equal(after?.completionStatus ?? null, null, 'the loop is not failed as cycles-exhausted');
    });

    test('a late trigger while the re-armed review is queued backs its retry off', async () => {
        const redis = await strandLoopAfterCiFailure(120);
        await checksTurnGreen(redis, 120);
        assert.equal(reviewJobs(120).length, 1);

        // A late check_suite has nothing to resume: the review's epoch owns the loop.
        mockQueueGetJobs.mock.resetCalls();
        const ignored = await checksTurnGreen(redis, 120);
        assert.equal(ignored.reason, 'no_deferred_continuation');
        assert.equal(mockQueueGetJobs.mock.callCount(), 0);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 120), null, 'no retry churn for a healthy loop');

        // A leftover retry obligation makes it a candidate; the trigger then
        // finds the loop's own current-epoch review outstanding.
        const [review] = reviewJobs(120);
        await redis.set(getUltrafixRearmRetryKey(OWNER, REPO, 120), JSON.stringify({
            owner: OWNER, repo: REPO, pr: 120, workEpoch: review.data.ultrafixMeta.workEpoch, reason: 'test', savedAt: new Date().toISOString(),
        }));
        const late = await checksTurnGreen(redis, 120);
        assert.match(late.reason, /rearm_not_ready: follow_up_jobs_active/);
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 120);
        assert.ok(retry?.notBefore, 'the backstop retry is recorded with a delay');
        assert.ok(Date.parse(retry.notBefore) > Date.now() + IN_FLIGHT_STEP_RETRY_DELAY_MS - 60_000);

        mockQueueGetJobs.mock.resetCalls();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes, [], 'the sweep leaves a loop owned by its in-flight step alone');
        assert.equal(mockQueueGetJobs.mock.callCount(), 0);

        // Once due, the sweep runs it again.
        await redis.set(getUltrafixRearmRetryKey(OWNER, REPO, 120), JSON.stringify({ ...retry, notBefore: new Date(Date.now() - 1000).toISOString() }));
        const due = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.equal(due.length, 1);
    });

    test('an outstanding step from a fenced epoch still leaves an immediate retry', async () => {
        const redis = await strandLoopAfterCiFailure(121);
        // A review queued before the follow-up fenced its epoch: it will stop as superseded.
        const staleId = getUltrafixStepJobId(OWNER, REPO, 121, { action: 'review', workEpoch: 0, stepNumber: 2 });
        queuedJobs.set(staleId, {
            id: staleId, name: 'processPullRequestComment', opts: {}, state: 'delayed',
            data: { repoOwner: OWNER, repoName: REPO, pullRequestNumber: 121, commandMode: 'review', ultrafixMeta: { mode: 'ultrafix', workEpoch: 0 } },
        });

        const result = await checksTurnGreen(redis, 121);

        assert.match(result.reason, /rearm_not_ready: follow_up_jobs_active/);
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 121);
        assert.ok(retry);
        assert.equal(retry.notBefore, undefined);
    });

    test('a claim lost with no new holder still records a retry', async () => {
        const redis = await strandLoopAfterCiFailure(122);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => {
            // The claim expires mid-readiness and nobody re-acquires it.
            redis.store.delete(getUltrafixResumeClaimKey(OWNER, REPO, 122));
            return GREEN;
        });

        const result = await checksTurnGreen(redis, 122);

        assert.equal(result.reason, 'resume_claim_lost');
        assert.equal(reviewJobs(122).length, 0);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 122), 'the sweep can find the loop');

        mockGetCheckRunsStatus.mock.restore();
        await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.equal(reviewJobs(122).length, 1);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 122), null);
    });

    test('a process lost after a ready re-arm takes ownership leaves a retry the sweep honours', async () => {
        const redis = await strandLoopAfterCiFailure(124);
        const captured = captureAfterOwnership(redis);

        await checksTurnGreen(redis, 124);
        const atHandoff = captured();
        assert.ok(atHandoff, 'the re-arm took ownership');

        // The process dies before the review reaches the queue.
        const restarted = restartFrom(atHandoff, 124);
        assert.equal((await loadState(restarted as never, OWNER, REPO, 124))?.active, true);
        assert.equal(await loadDeferredContinuation(restarted as never, OWNER, REPO, 124), null);
        assert.ok(await loadRearmRetry(restarted as never, OWNER, REPO, 124), 'the obligation was persisted before ownership moved');

        const outcomes = await sweepUltrafixResumeCandidates(restarted as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(124).length, 1);
        assert.equal(await loadRearmRetry(restarted as never, OWNER, REPO, 124), null, 'released once the review is queued');
    });

    test('a process lost after a CI-deferred re-arm takes ownership leaves a retry the sweep honours', async () => {
        const redis = await strandLoopAfterCiFailure(125);
        const captured = captureAfterOwnership(redis);

        // CI on the follow-up head is still red: the re-arm turns into a deferral.
        await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 125 }, redis as never, logger as never);
        const atHandoff = captured();
        assert.ok(atHandoff, 'the re-arm took ownership');

        // The process dies before the deferred record is saved.
        const restarted = restartFrom(atHandoff, 125);
        assert.equal(await loadDeferredContinuation(restarted as never, OWNER, REPO, 125), null);
        assert.ok(await loadRearmRetry(restarted as never, OWNER, REPO, 125), 'the obligation was persisted before ownership moved');

        const outcomes = await sweepUltrafixResumeCandidates(restarted as never, () => logger as never);

        assert.match(outcomes[0]?.result.reason ?? '', /^rearm_deferred: checks_not_passing/);
        const epoch = await getUltrafixAutomaticWorkEpoch(restarted as never, OWNER, REPO, 125);
        assert.equal((await loadDeferredContinuation(restarted as never, OWNER, REPO, 125))?.workEpoch, epoch);
        assert.equal(await loadRearmRetry(restarted as never, OWNER, REPO, 125), null, 'released once the deferral is durable');
    });

    test('a trigger between startup\'s state commit and its initial enqueue does not fence the startup', async () => {
        const redis = createRedis();
        // `/ultrafix` committed its state under its reserved epoch; the initial job is not queued yet.
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 129, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        const epoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 129);
        ciStatus = GREEN;
        mockOctokitRequest.mock.resetCalls();

        const result = await checksTurnGreen(redis, 129);

        assert.equal(result.reason, 'no_deferred_continuation');
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 129), epoch, 'the startup epoch is untouched');
        assert.equal((await loadState(redis as never, OWNER, REPO, 129))?.workEpoch, state.workEpoch);
        assert.equal(reviewJobs(129).length, 0, 'no re-armed review replaces the initial step');
        assert.equal(mockOctokitRequest.mock.callCount(), 0, 'a healthy loop costs no GitHub calls');
    });

    test('a process lost right after claiming a deferred record leaves a retry the sweep honours', async () => {
        const redis = await strandLoopAfterCiFailure(130);
        // CI on the follow-up head is red: the recovery becomes a deferral under its own epoch.
        await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 130 }, redis as never, logger as never);
        const deferred = await loadDeferredContinuation(redis as never, OWNER, REPO, 130);
        assert.equal(deferred?.workEpoch, await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 130));
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 130), null);

        // Checks turn green; the process dies right after the claim removed the record.
        const atClaim = captureAfterDeferredClaim(redis, 130);
        await checksTurnGreen(redis, 130);
        assert.ok(atClaim(), 'the deferred record was claimed');

        const restarted = restartFrom(atClaim()!, 130);
        assert.equal(await loadDeferredContinuation(restarted as never, OWNER, REPO, 130), null);
        const retry = await loadRearmRetry(restarted as never, OWNER, REPO, 130);
        assert.ok(retry, 'the obligation was persisted before the claim');
        assert.equal(retry.claimedStep?.deferred.nextAction, 'review', 'it names the claimed step');

        const outcomes = await sweepUltrafixResumeCandidates(restarted as never, () => logger as never);

        // The claimed step itself resumes under its own epoch; no new epoch is reserved.
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['deferred_resumed']);
        assert.equal(reviewJobs(130).length, 1);
        assert.equal(reviewJobs(130)[0].data.ultrafixMeta.workEpoch, deferred?.workEpoch);
        assert.equal(await getUltrafixAutomaticWorkEpoch(restarted as never, OWNER, REPO, 130), deferred?.workEpoch);
        assert.equal(await loadRearmRetry(restarted as never, OWNER, REPO, 130), null, 'released once the review is queued');
    });

    test('a process lost right after claiming a permitted final fix resumes that fix after restart', async () => {
        // Five reviews and four fixes with maxCycles 5: the fifth fix is still permitted.
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 140, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 5, fixCount: 4, cycleCount: 4 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 140, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'follow_up_jobs_active', workEpoch: state.workEpoch,
        });
        const atClaim = captureAfterDeferredClaim(redis, 140);
        await checksTurnGreen(redis, 140);
        assert.ok(atClaim(), 'the deferred fix was claimed');

        const restarted = restartFrom(atClaim()!, 140);
        assert.equal(await loadDeferredContinuation(restarted as never, OWNER, REPO, 140), null);

        const outcomes = await sweepUltrafixResumeCandidates(restarted as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['deferred_resumed']);
        const fixes = [...queuedJobs.values()].filter(job => job.data.pullRequestNumber === 140 && job.data.commandMode === 'fix');
        assert.equal(fixes.length, 1, 'the permitted fifth fix is scheduled');
        const after = await loadState(restarted as never, OWNER, REPO, 140);
        assert.equal(after?.active, true);
        assert.equal(after?.completionStatus ?? null, null, 'the loop is not failed as cycles-exhausted');
        assert.equal(await loadRearmRetry(restarted as never, OWNER, REPO, 140), null);
    });

    test('a claimed step superseded before the restart is not restored', async () => {
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 141, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 2, fixCount: 1, cycleCount: 1 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 141, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'follow_up_jobs_active', workEpoch: state.workEpoch,
        });
        const atClaim = captureAfterDeferredClaim(redis, 141);
        await checksTurnGreen(redis, 141);
        const restarted = restartFrom(atClaim()!, 141);
        // A manual command fenced the loop's automatic work meanwhile.
        await invalidateUltrafixAutomaticWork(restarted as never, OWNER, REPO, 141);

        const outcomes = await sweepUltrafixResumeCandidates(restarted as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal([...queuedJobs.values()].filter(job => job.data.pullRequestNumber === 141 && job.data.commandMode === 'fix').length, 0);
        assert.equal(reviewJobs(141).length, 1);
    });

    test('a trigger whose negative read is stale does not erase an obligation recorded meanwhile', async () => {
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 142, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 1, cycleCount: 0 });
        ciStatus = GREEN;
        const retryKey = getUltrafixRearmRetryKey(OWNER, REPO, 142);
        const get = redis.get.bind(redis);
        let delayed = false;
        redis.get = async (key: string) => {
            if (key !== retryKey || delayed) return get(key);
            // Trigger A observed no retry; its response is delayed while B runs.
            delayed = true;
            await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 142);
            mockQueueAdd.mock.mockImplementationOnce(async () => { throw new Error('queue unavailable'); });
            await assert.rejects(
                resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 142 }, redis as never, logger as never),
                /queue unavailable/,
            );
            return null;
        };

        const a = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 142 }, redis as never, logger as never);

        assert.ok(delayed);
        assert.equal(a.continued, false);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 142), "B's obligation survives A's stale cleanup");
        assert.equal(reviewJobs(142).length, 0);

        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(142).length, 1);
    });

    test('a manual job still running on the PR holds the re-arm until it finishes', async () => {
        const redis = await strandLoopAfterCiFailure(143, {}, {}, { followUpPushed: false });
        // The manual /fix that fenced the loop is still running and has not pushed.
        queuedJobs.set('manual-fix-143', {
            id: 'manual-fix-143', name: 'processPullRequestComment', opts: {}, state: 'active',
            data: { repoOwner: OWNER, repoName: REPO, pullRequestNumber: 143, commandMode: 'fix' },
        });

        const held = await checksTurnGreen(redis, 143);

        assert.match(held.reason, /^rearm_not_ready: pr_jobs_active/);
        assert.equal(reviewJobs(143).length, 0);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 143), 'the sweep retries once the job is done');

        queuedJobs.get('manual-fix-143')!.state = 'completed';
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(143).length, 1);
    });

    test('a step job that fails for good leaves a retry the sweep re-arms', async () => {
        const redis = await strandLoopAfterCiFailure(144);
        await checksTurnGreen(redis, 144);
        const [review] = reviewJobs(144);
        // Its attempts are exhausted: no continuation will run for it.
        review.state = 'failed';
        assert.equal(await sweepUltrafixResumeCandidates(redis as never, () => logger as never).then(o => o.length), 0, 'nothing names the loop yet');

        assert.equal(await recordFailedUltrafixStep(redis as never, review.data), true);
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(144).filter(job => job.state !== 'failed').length, 1);
    });

    test('a failed step that a newer epoch already replaced leaves no retry', async () => {
        const redis = await strandLoopAfterCiFailure(145);
        await checksTurnGreen(redis, 145);
        const [review] = reviewJobs(145);
        await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 145);

        assert.equal(await recordFailedUltrafixStep(redis as never, review.data), false);
        assert.equal(await recordFailedUltrafixStep(redis as never, { ...review.data, ultrafixMeta: undefined }), false);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 145), null);
    });

    test('the sweep reads the resume index instead of scanning, and prunes settled entries', async () => {
        const redis = withResumeIndex(createRedis());
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 146, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'fix', reviewCount: 1, fixCount: 1, cycleCount: 1 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 146, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: state.workEpoch,
        });
        assert.ok(redis.index.has(JSON.stringify([OWNER, REPO, 146])), 'the deferral indexed its PR');
        redis.index.add(JSON.stringify([OWNER, REPO, 147]));
        ciStatus = GREEN;

        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never, { fullScan: false });

        assert.deepEqual(outcomes.map(outcome => [outcome.prId.pr, outcome.result.reason]), [[146, 'deferred_resumed']]);
        assert.equal(redis.scans.count, 0, 'no keyspace walk');
        assert.equal(redis.index.has(JSON.stringify([OWNER, REPO, 147])), false, 'an entry with no records is pruned');
        assert.equal(reviewJobs(146).length, 1);
    });

    test('a record the index missed is found and indexed by the periodic full scan', async () => {
        const redis = withResumeIndex(createRedis());
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 148, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        // Written by a process lost before it indexed the record (or by an older release).
        redis.store.set(`ultrafix:deferred:${OWNER}:${REPO}:148`, JSON.stringify({
            owner: OWNER, repo: REPO, pr: 148, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: state.workEpoch,
        }));
        ciStatus = GREEN;

        assert.deepEqual(await sweepUltrafixResumeCandidates(redis as never, () => logger as never, { fullScan: false }), []);
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never, { fullScan: true });

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['deferred_resumed']);
        assert.ok(redis.scans.count > 0);
        assert.equal(reviewJobs(148).length, 1);
    });

    test('a deferred resume that settles releases the obligation it recorded before the claim', async () => {
        const redis = await strandLoopAfterCiFailure(131);
        await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 131 }, redis as never, logger as never);

        const stillRed = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 131 }, redis as never, logger as never);
        assert.match(stillRed.reason, /^still_deferred/);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 131), null, 'a re-saved deferral needs no retry');

        const resumed = await checksTurnGreen(redis, 131);
        assert.equal(resumed.reason, 'deferred_resumed');
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 131), null);
    });

    test('repositories whose names join to the same text keep separate step jobs', async () => {
        const step = { action: 'review' as const, workEpoch: 2, stepNumber: 2 };
        assert.notEqual(
            getUltrafixStepJobId('acme-tools', 'web', 42, step),
            getUltrafixStepJobId('acme', 'tools-web', 42, step),
        );

        const redis = createRedis();
        const enqueue = (owner: string, repo: string) => enqueueNextStep({
            owner, repo, pullRequestNumber: 42, completedAction: 'fix',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, maxCycles: 5, pauseSeconds: 30, instructions: '', workEpoch: 2 },
            redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'collision',
        }, 'review', 30_000, 2);

        assert.equal(await enqueue('acme-tools', 'web'), true);
        assert.equal(await enqueue('acme', 'tools-web'), true, 'the other repository is not reported as a duplicate');
        assert.deepEqual(
            [...queuedJobs.values()].map(job => `${job.data.repoOwner}/${job.data.repoName}`).sort(),
            ['acme-tools/web', 'acme/tools-web'],
        );
        assert.equal(await enqueue('acme', 'tools-web'), false, 'the same step of the same PR is still deduplicated');
    });

    test('a claim taken over by another trigger leaves the retry to that trigger', async () => {
        const redis = await strandLoopAfterCiFailure(123);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => {
            redis.store.set(getUltrafixResumeClaimKey(OWNER, REPO, 123), 'trigger-b');
            return GREEN;
        });

        const result = await checksTurnGreen(redis, 123);

        assert.equal(result.reason, 'resume_claim_lost');
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 123), null);
    });

    test('a late enqueue acknowledgment after a takeover keeps the successor\'s retry', async () => {
        const redis = await strandLoopAfterCiFailure(126);
        ciStatus = GREEN;
        let adds = 0;
        mockQueueAdd.mock.mockImplementation(async (name: string, data: Record<string, any>, opts: Record<string, any> = {}) => {
            adds++;
            if (adds === 1) {
                // Trigger A's claim lapses while its insertion is outstanding. Trigger B
                // takes over, reserves a newer epoch, fails to enqueue and records a retry.
                redis.store.delete(getUltrafixResumeClaimKey(OWNER, REPO, 126));
                await assert.rejects(
                    resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 126 }, redis as never, logger as never),
                    /queue unavailable/,
                );
            } else if (adds === 2) {
                throw new Error('queue unavailable');
            }
            // A's insertion lands after all.
            return addToFakeQueue(name, data, opts);
        });

        const late = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 126 }, redis as never, logger as never);

        assert.equal(late.continued, true, 'A reports its stale-epoch review as scheduled');
        const currentEpoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 126);
        assert.ok(reviewJobs(126).every(job => job.data.ultrafixMeta.workEpoch < currentEpoch), 'only a fenced review is queued');
        assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, 126), null);
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 126);
        assert.ok(retry, 'the successor\'s retry obligation survives');
        assert.equal(retry.workEpoch, currentEpoch);

        // The fenced review stops as superseded; the sweep then recovers the loop.
        mockQueueAdd.mock.restore();
        drainQueue();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        const recovered = reviewJobs(126).filter(job => job.state !== 'completed');
        assert.equal(recovered.length, 1);
        assert.ok(recovered[0].data.ultrafixMeta.workEpoch > currentEpoch);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 126), null);
    });

    test('a manual invalidation during the re-arm enqueue acknowledgment keeps the retry', async () => {
        const redis = await strandLoopAfterCiFailure(131);
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async (name: string, data: Record<string, any>, opts: Record<string, any> = {}) => {
            const handle = await addToFakeQueue(name, data, opts);
            // An authorized manual /review fences automatic work while the insertion
            // is outstanding; this trigger still holds its resume claim.
            await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 131);
            return handle;
        });

        const result = await checksTurnGreen(redis, 131);

        assert.equal(result.continued, false, 'the fenced review does not count as continuing the loop');
        assert.equal(result.reason, 'ultrafix_superseded');
        const currentEpoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 131);
        assert.ok(reviewJobs(131).every(job => job.data.ultrafixMeta.workEpoch < currentEpoch), 'only a fenced review is queued');
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 131);
        assert.ok(retry, 'the retry obligation survives the superseded handoff');
        assert.equal(retry.workEpoch, currentEpoch);

        // The fenced review and the manual review finish without continuing the loop.
        mockQueueAdd.mock.restore();
        drainQueue();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        const recovered = reviewJobs(131).filter(job => job.state !== 'completed');
        assert.equal(recovered.length, 1);
        assert.ok(recovered[0].data.ultrafixMeta.workEpoch > currentEpoch);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 131), null);
    });

    test('a manual invalidation during a deferred resume enqueue acknowledgment keeps a retry', async () => {
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 132, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'fix', reviewCount: 1, fixCount: 1, cycleCount: 1 });
        const ultrafixMeta = { mode: 'ultrafix' as const, goal: 8, maxCycles: 5, pauseSeconds: 30, instructions: '', workEpoch: state.workEpoch };
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 132, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', ultrafixMeta, workEpoch: state.workEpoch,
        });
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async (name: string, data: Record<string, any>, opts: Record<string, any> = {}) => {
            const handle = await addToFakeQueue(name, data, opts);
            await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 132);
            return handle;
        });

        const result = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 132 }, redis as never, logger as never);

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'ultrafix_superseded');
        assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, 132), null);
        const currentEpoch = await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 132);
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 132);
        assert.ok(retry, 'a retry obligation is recorded for the sweep');
        assert.equal(retry.workEpoch, currentEpoch);

        mockQueueAdd.mock.restore();
        drainQueue();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 132), null);
    });

    test('a resumed fix that completes before its enqueue error surfaces is not restored over its successor', async () => {
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 127, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 2, fixCount: 1, cycleCount: 1 });
        const ultrafixMeta = { mode: 'ultrafix' as const, goal: 8, maxCycles: 5, pauseSeconds: 30, instructions: '', workEpoch: state.workEpoch };
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 127, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', ultrafixMeta, workEpoch: state.workEpoch,
        });
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async (name: string, data: Record<string, any>, opts: Record<string, any> = {}) => {
            // The fix reaches the queue but its acknowledgment is lost. A worker runs
            // it meanwhile: CI on the fix's commit is red, so the next review is deferred.
            const handle = await addToFakeQueue(name, data, opts);
            ciStatus = RED;
            const continuation = await continueUltrafixLoop({
                owner: OWNER, repo: REPO, pullRequestNumber: 127, completedAction: 'fix',
                ultrafixMeta: data.ultrafixMeta, redisClient: redis as never, correlatedLogger: logger as never,
                correlationId: 'resumed-fix', currentJobId: handle.id,
            });
            assert.equal(continuation.deferred, true);
            queuedJobs.get(handle.id)!.state = 'completed';
            throw new Error('connection reset');
        });

        await assert.rejects(
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 127 }, redis as never, logger as never),
            /connection reset/,
        );

        const deferred = await loadDeferredContinuation(redis as never, OWNER, REPO, 127);
        assert.equal(deferred?.nextAction, 'review', 'the fix\'s deferred review is not overwritten');
        assert.equal((await loadState(redis as never, OWNER, REPO, 127))?.fixCount, 2);

        ciStatus = GREEN;
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.deepEqual(outcomes.map(outcome => outcome.result.nextAction), ['review']);
        const fixes = [...queuedJobs.values()].filter(job => job.data.pullRequestNumber === 127 && job.data.commandMode === 'fix');
        assert.equal(fixes.length, 1, 'the completed fix is not scheduled again');
        assert.equal(reviewJobs(127).length, 1, 'the review follows the fix');
    });

    /** Five reviews and four fixes with maxCycles 5: the fifth fix is deferred and still permitted. */
    async function deferPermittedFinalFix(redis: FakeRedis, pr: number) {
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'review', reviewCount: 5, fixCount: 4, cycleCount: 4 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'follow_up_jobs_active', workEpoch: state.workEpoch,
        });
        ciStatus = GREEN;
    }

    function fixJobs(pr: number) {
        return [...queuedJobs.values()].filter(job => job.data.pullRequestNumber === pr && job.data.commandMode === 'fix');
    }

    /** The sweep resumes the claimed permitted fix itself, not stranded-loop recovery. */
    async function assertPermittedFixResumedBySweep(redis: FakeRedis, pr: number) {
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['deferred_resumed']);
        assert.equal(fixJobs(pr).length, 1, 'the permitted fifth fix is scheduled');
        const after = await loadState(redis as never, OWNER, REPO, pr);
        assert.equal(after?.active, true);
        assert.equal(after?.completionStatus ?? null, null, 'the loop is not failed as cycles-exhausted');
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, pr), null);
    }

    test('a transient error right after claiming a permitted final fix keeps that fix for the sweep', async () => {
        const redis = createRedis();
        await deferPermittedFinalFix(redis, 150);
        const epochKey = getUltrafixAutomaticWorkEpochKey(OWNER, REPO, 150);
        const deferredKey = `ultrafix:deferred:${OWNER}:${REPO}:150`;
        const get = redis.get.bind(redis);
        let failed = false;
        redis.get = async (key: string) => {
            // The epoch re-check after the claim removed the record hits a Redis blip,
            // before the attempt reaches its put-back guard. Redis recovers at once.
            if (key === epochKey && !failed && !redis.store.has(deferredKey)) {
                failed = true;
                throw new Error('LOADING Redis is loading the dataset in memory');
            }
            return get(key);
        };

        await assert.rejects(
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 150 }, redis as never, logger as never),
            /LOADING/,
        );

        assert.ok(failed);
        assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, 150), null, 'the claimed fix was not put back');
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 150);
        assert.match(retry?.reason ?? '', /^resume_failed/);
        assert.equal(retry?.claimedStep?.deferred.nextAction, 'fix', 'the failure record still carries the claimed fix');
        await assertPermittedFixResumedBySweep(redis, 150);
    });

    test('a failed put-back of a claimed permitted final fix keeps that fix for the sweep', async () => {
        const redis = createRedis();
        await deferPermittedFinalFix(redis, 151);
        mockQueueAdd.mock.mockImplementationOnce(async () => { throw new Error('queue unavailable'); });
        const evaluate = redis.eval.bind(redis);
        let restoreFailed = false;
        redis.eval = async (script: string, keyCount: number, ...args: string[]) => {
            if (script.includes('-- restore deferred if loop unchanged') && !restoreFailed) {
                restoreFailed = true;
                throw new Error('connection reset');
            }
            return evaluate(script, keyCount, ...args);
        };

        await assert.rejects(
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 151 }, redis as never, logger as never),
            /queue unavailable/,
        );

        assert.ok(restoreFailed);
        assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, 151), null);
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 151);
        assert.equal(retry?.claimedStep?.deferred.nextAction, 'fix', 'the retry write keeps the claimed fix');
        await assertPermittedFixResumedBySweep(redis, 151);
    });

    test('a claimed step that was put back is not carried on the failure record', async () => {
        const redis = createRedis();
        await deferPermittedFinalFix(redis, 157);
        mockQueueAdd.mock.mockImplementationOnce(async () => { throw new Error('queue unavailable'); });

        await assert.rejects(
            resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 157 }, redis as never, logger as never),
            /queue unavailable/,
        );

        assert.equal((await loadDeferredContinuation(redis as never, OWNER, REPO, 157))?.nextAction, 'fix');
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 157);
        assert.match(retry?.reason ?? '', /^resume_failed/);
        assert.equal(retry?.claimedStep, undefined, 'the deferred record is the copy again');
    });

    test('a re-armed review that fails for good before its enqueue is acknowledged keeps a retry', async () => {
        const redis = await strandLoopAfterCiFailure(152);
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async (name: string, data: Record<string, any>, opts: Record<string, any> = {}) => {
            const handle = await addToFakeQueue(name, data, opts);
            // A worker runs the job and exhausts its attempts before the acknowledgement returns.
            queuedJobs.get(handle.id)!.state = 'failed';
            assert.equal(await recordFailedUltrafixStep(redis as never, data), true);
            return handle;
        });

        const result = await checksTurnGreen(redis, 152);

        assert.equal(result.reason, 'stranded_loop_rearmed');
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 152);
        assert.equal(retry?.reason, 'step_job_failed', 'settling the handoff does not erase the failure');
        assert.equal(await hasUltrafixResumeCandidate(redis as never, { owner: OWNER, repo: REPO, pr: 152 }), true);

        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(152).filter(job => job.state !== 'failed').length, 1);
    });

    test('a resumed deferred step that fails for good before its enqueue is acknowledged keeps a retry', async () => {
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 153, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'fix', reviewCount: 1, fixCount: 1, cycleCount: 1 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 153, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: state.workEpoch,
        });
        ciStatus = GREEN;
        mockQueueAdd.mock.mockImplementationOnce(async (name: string, data: Record<string, any>, opts: Record<string, any> = {}) => {
            const handle = await addToFakeQueue(name, data, opts);
            queuedJobs.get(handle.id)!.state = 'failed';
            assert.equal(await recordFailedUltrafixStep(redis as never, data), true);
            return handle;
        });

        const result = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 153 }, redis as never, logger as never);

        assert.equal(result.reason, 'deferred_resumed');
        const retry = await loadRearmRetry(redis as never, OWNER, REPO, 153);
        assert.equal(retry?.reason, 'step_job_failed');
        assert.equal(retry?.claimedStep?.deferred.nextAction, 'review', 'the failure record keeps the claimed-step payload');

        // The failed step changed the loop, so it is not restored: the loop is re-armed.
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(reviewJobs(153).filter(job => job.state !== 'failed').length, 1);
    });

    test('a step that keeps failing for good is recovered a bounded number of times, then the loop stops', async () => {
        const redis = await strandLoopAfterCiFailure(154);
        await checksTurnGreen(redis, 154);
        const failPendingReview = async () => {
            const pending = reviewJobs(154).filter(job => job.state !== 'failed');
            assert.equal(pending.length, 1);
            pending[0].state = 'failed';
            assert.equal(await recordFailedUltrafixStep(redis as never, pending[0].data), true);
        };

        for (let recovery = 1; recovery <= MAX_FAILED_STEP_RECOVERIES; recovery++) {
            await failPendingReview();
            const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);
            assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed'], `recovery ${recovery}`);
        }
        await failPendingReview();
        const outcomes = await sweepUltrafixResumeCandidates(redis as never, () => logger as never);

        assert.equal(outcomes.length, 1);
        assert.equal(outcomes[0].result.continued, false);
        assert.equal(reviewJobs(154).filter(job => job.state !== 'failed').length, 0, 'no further review');
        const state = await loadState(redis as never, OWNER, REPO, 154);
        assert.equal(state?.active, false);
        assert.equal(state?.completionStatus, 'failed');
        assert.match(state?.completionReason ?? '', /failed 3 times in a row/);
        const notices = mockOctokitRequest.mock.calls
            .map(call => (call.arguments as unknown as [string, { body?: string }?])[1]?.body)
            .filter((body): body is string => typeof body === 'string' && body.includes('Ultrafix stopped before reaching its goal'));
        assert.equal(notices.length, 1, 'the stop notice is posted');
        assert.match(notices[0], /failed 3 times in a row/);
        assert.doesNotMatch(notices[0], /Max cycles/);
        assert.deepEqual(mockSafeRemoveLabel.mock.calls.map(call => call.arguments[1]), ['ultrafix'], 'the label is removed');
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 154), null);
        assert.deepEqual(await sweepUltrafixResumeCandidates(redis as never, () => logger as never), []);
    });

    test('a completed step resets the failed-step recovery budget', () => {
        const base = { owner: OWNER, repo: REPO, pr: 1, goal: 8, maxCycles: 5, pauseSeconds: 30, reviewModel: '', cycleCount: 1,
            reviewCount: 2, fixCount: 1, lastAction: 'review' as const, lastActionTimestamp: null, active: true, workEpoch: 3,
            completionStatus: null, completionReason: null, finalScore: null, completedAt: null };
        let state = base;
        for (let i = 0; i <= MAX_FAILED_STEP_RECOVERIES; i++) state = recordFailedStepInState(state);
        assert.equal(evaluateStrandedLoopRearm(state).action, 'complete', 'persistent failures trip the breaker');
        // The epoch moving on (a re-arm) does not reset it; progress does.
        assert.equal(evaluateStrandedLoopRearm({ ...state, workEpoch: 9 }).action, 'complete');
        const progressed = { ...state, lastAction: 'fix' as const, fixCount: 2, cycleCount: 2 };
        assert.equal(evaluateStrandedLoopRearm(progressed).action, 'rearm');
        assert.equal(recordFailedStepInState(progressed).failedStepStreak?.count, 1);
    });

    test('a /ultrafix restart drops the retry obligation the previous loop left', async () => {
        const redis = await strandLoopAfterCiFailure(155, {}, {}, { followUpPushed: false });
        queuedJobs.set('manual-fix-155', {
            id: 'manual-fix-155', name: 'processPullRequestComment', opts: {}, state: 'active',
            data: { repoOwner: OWNER, repoName: REPO, pullRequestNumber: 155, commandMode: 'fix' },
        });
        assert.match((await checksTurnGreen(redis, 155)).reason, /^rearm_not_ready/);
        assert.ok(await loadRearmRetry(redis as never, OWNER, REPO, 155));

        // The user re-issues /ultrafix: startup reserves an epoch and commits its loop.
        const workEpoch = await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 155);
        await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 155, goal: 8, maxCycles: 5, pauseSeconds: 30, workEpoch }, false);

        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 155), null, 'the stale obligation is gone');
        assert.equal(await hasUltrafixResumeCandidate(redis as never, { owner: OWNER, repo: REPO, pr: 155 }), false);
        // A trigger before the startup's initial enqueue leaves the new loop to it.
        queuedJobs.get('manual-fix-155')!.state = 'completed';
        const result = await resumeDeferredContinuation({ owner: OWNER, repo: REPO, pr: 155 }, redis as never, logger as never);
        assert.equal(result.reason, 'no_deferred_continuation');
        assert.equal(reviewJobs(155).length, 0);
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, OWNER, REPO, 155), workEpoch);
    });

    test('periodic sweeps sharing one Redis run once per lease period', async () => {
        const redis = createRedis();
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr: 156, goal: 8, maxCycles: 5, pauseSeconds: 30 }, false);
        await saveState(redis as never, { ...state, lastAction: 'fix', reviewCount: 1, fixCount: 1, cycleCount: 1 });
        await saveDeferredContinuation(redis as never, {
            owner: OWNER, repo: REPO, pr: 156, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: state.workEpoch,
        });
        ciStatus = RED;
        const sweep = () => sweepUltrafixResumeCandidates(redis as never, () => logger as never, { fullScan: true, leaseMs: 60_000 });

        assert.equal((await sweep()).length, 1, 'the API server sweeps');
        assert.ok(redis.store.has(ULTRAFIX_RESUME_SWEEP_LEASE_KEY));
        assert.deepEqual(await sweep(), [], 'the daemon skips the period already swept');

        // The lease lapses: the next period is swept again.
        redis.store.delete(ULTRAFIX_RESUME_SWEEP_LEASE_KEY);
        assert.equal((await sweep()).length, 1);
        // A caller without a lease (an event-driven run) is never held back by it.
        assert.equal((await sweepUltrafixResumeCandidates(redis as never, () => logger as never, { fullScan: true })).length, 1);
    });
});

const DISK_PRESSURE_DETAILS = 'filesystem /tmp/git-processor: free 6.2 GiB < required 7.0 GiB = reserve 2.0 GiB + 4 other claims × 1.0 GiB + this job 1.0 GiB';

/** What worktree admission throws when the disk holding working copies is nearly full (as it arrives after a queue round-trip). */
function diskPressureError(): Error {
    return Object.assign(new Error(`Worktree disk pressure: admission reserve unavailable; data retained (${DISK_PRESSURE_DETAILS})`), { name: 'WorktreeDiskPressureError' });
}

describe('Ultrafix steps refused at admission for disk pressure', () => {
    const WAIT_NOTICE = 'Ultrafix is waiting for free disk space on the worker';
    const STOP_NOTICE = 'Ultrafix stopped before reaching its goal';

    beforeEach(() => {
        queuedJobs.clear();
        hideQueueScan = false;
        prLabels = ['ultrafix'];
        ciStatus = RED;
        prHead = 'red-head-sha';
        mockOctokitRequest.mock.restore();
        mockOctokitRequest.mock.resetCalls();
        // GitHub accepts every comment with an id, as it does in production.
        mockOctokitRequest.mock.mockImplementation(async (route: string) => (
            route.startsWith('GET') ? { data: { labels: prLabels.map(name => ({ name })) } } : { data: { id: 9001 } }
        ));
        mockSafeRemoveLabel.mock.resetCalls();
        setCheckRunDeps({
            areAllChecksPassing: mockAreAllChecksPassing,
            getCurrentPRHead: mockGetCurrentPRHead,
            getCheckRunsStatus: mockGetCheckRunsStatus,
        });
        mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-17T03:58:00Z') });
    });

    afterEach(() => mock.timers.reset());

    function postedBodies(): string[] {
        return mockOctokitRequest.mock.calls
            .filter(call => String(call.arguments[0]).startsWith('POST'))
            .map(call => (call.arguments as unknown as [string, { body?: string }])[1].body ?? '');
    }

    function pendingSteps(pr: number, commandMode: 'review' | 'fix') {
        return [...queuedJobs.values()].filter(job => job.data.pullRequestNumber === pr
            && job.data.commandMode === commandMode && job.state !== 'failed' && job.state !== 'completed');
    }

    /** The worker refuses the one pending step of the loop at admission; its attempts are exhausted. */
    async function refusePendingStep(redis: FakeRedis, pr: number, commandMode: 'review' | 'fix') {
        const pending = pendingSteps(pr, commandMode);
        assert.equal(pending.length, 1, `one pending ${commandMode} to refuse`);
        pending[0].state = 'failed';
        return handleExhaustedUltrafixStep(redis as never, pending[0].data, diskPressureError(), { correlatedLogger: logger as never });
    }

    const sweep = (redis: FakeRedis) => sweepUltrafixResumeCandidates(redis as never, () => logger as never);

    test('two consecutive refusals followed by a successful admission continue the loop', async () => {
        const redis = await strandLoopAfterCiFailure(170);
        assert.equal((await checksTurnGreen(redis, 170)).reason, 'stranded_loop_rearmed');

        // 1st refusal: one notice, no refusal counted toward the failed-step breaker.
        assert.deepEqual(await refusePendingStep(redis, 170, 'review'), { reportedOnPullRequest: true });
        const waitingLog = logger.info.mock.calls.map(call => call.arguments as unknown[])
            .find(([, message]) => String(message).startsWith('Ultrafix step refused for disk pressure: waiting for free disk space'));
        assert.equal(waitingLog?.[1], `Ultrafix step refused for disk pressure: waiting for free disk space (${DISK_PRESSURE_DETAILS})`);
        assert.equal((waitingLog?.[0] as { diskPressureDetails?: string }).diskPressureDetails, DISK_PRESSURE_DETAILS);
        let state = await loadState(redis as never, OWNER, REPO, 170);
        assert.equal(getConsecutiveFailedSteps(state!), 0);
        assert.equal(getDiskPressureWait(state!)?.refusals, 1);
        assert.equal(Date.parse((await loadRearmRetry(redis as never, OWNER, REPO, 170))!.notBefore!), Date.now() + ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[0]);

        // Neither the sweep nor a check event retries it before the backoff has passed.
        assert.deepEqual(await sweep(redis), []);
        assert.equal((await checksTurnGreen(redis, 170)).reason, 'rearm_not_ready: disk_pressure_wait');
        assert.equal(pendingSteps(170, 'review').length, 0);

        // 2 minutes later the same step is retried, and refused again: no second notice.
        mock.timers.tick(ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[0]);
        assert.deepEqual((await sweep(redis)).map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.deepEqual(await refusePendingStep(redis, 170, 'review'), { reportedOnPullRequest: true });
        state = await loadState(redis as never, OWNER, REPO, 170);
        assert.equal(getDiskPressureWait(state!)?.refusals, 2);
        assert.equal(getConsecutiveFailedSteps(state!), 0, 'refusals never count as failed steps');

        // Space is back after the 5-minute wait: the review is admitted and completes.
        mock.timers.tick(ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[1]);
        assert.deepEqual((await sweep(redis)).map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        const [review] = pendingSteps(170, 'review');
        review.state = 'completed';
        const result = await continueUltrafixLoop({
            owner: OWNER, repo: REPO, pullRequestNumber: 170, completedAction: 'review',
            ultrafixMeta: review.data.ultrafixMeta, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: review.data.correlationId, currentJobId: review.id,
        });

        assert.equal(result.continued, true);
        assert.equal(result.nextAction, 'fix');
        assert.equal(pendingSteps(170, 'fix').length, 1, 'the loop goes on to its fix');
        state = await loadState(redis as never, OWNER, REPO, 170);
        assert.equal(state?.active, true);
        assert.equal(getDiskPressureWait(state!), null, 'the completed step ends the wait');
        assert.equal(state?.lastScore, 5);
        const bodies = postedBodies();
        assert.equal(bodies.filter(body => body.includes(WAIT_NOTICE)).length, 1, 'one waiting notice for both refusals');
        assert.equal(bodies.filter(body => body.includes('could not start on')).length, 0, 'no refusal comment per attempt');
        assert.equal(bodies.filter(body => body.includes(STOP_NOTICE)).length, 0);
        assert.equal(mockSafeRemoveLabel.mock.calls.length, 0);
    });

    test('persistent refusals end the loop with the real reason, score and cycle, and remove the label', async () => {
        const redis = await strandLoopAfterCiFailure(171);
        await checksTurnGreen(redis, 171);
        // The review runs (score 5/10) and schedules the fix of cycle 2.
        const [review] = pendingSteps(171, 'review');
        review.state = 'completed';
        await continueUltrafixLoop({
            owner: OWNER, repo: REPO, pullRequestNumber: 171, completedAction: 'review',
            ultrafixMeta: review.data.ultrafixMeta, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: review.data.correlationId, currentJobId: review.id,
        });

        // Every retry of that same fix is refused, on the whole backoff schedule.
        for (const delayMs of ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS) {
            assert.deepEqual(await refusePendingStep(redis, 171, 'fix'), { reportedOnPullRequest: true });
            assert.equal(pendingSteps(171, 'review').length, 0, 'the refused fix is retried, not replaced by a review');
            mock.timers.tick(delayMs);
            assert.deepEqual((await sweep(redis)).map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        }
        assert.deepEqual(await refusePendingStep(redis, 171, 'fix'), { reportedOnPullRequest: true });
        const outcomes = await sweep(redis);

        assert.equal(outcomes.length, 1);
        assert.equal(outcomes[0].result.continued, false);
        assert.equal(pendingSteps(171, 'fix').length + pendingSteps(171, 'review').length, 0, 'nothing else is scheduled');
        const state = await loadState(redis as never, OWNER, REPO, 171);
        assert.equal(state?.active, false);
        assert.equal(state?.completionStatus, 'failed');
        assert.equal(state?.completionReason, ULTRAFIX_DISK_PRESSURE_REASON);
        assert.equal(state?.finalScore, 5);
        const bodies = postedBodies();
        assert.equal(bodies.filter(body => body.includes(WAIT_NOTICE)).length, 1, 'one waiting notice for all refusals');
        const stops = bodies.filter(body => body.includes(STOP_NOTICE));
        assert.equal(stops.length, 1, 'the stop notice is posted');
        assert.match(stops[0], /Last score: 5\/10\./);
        assert.match(stops[0], /no free disk space/);
        assert.match(stops[0], /Stopped in cycle 2 of 5\./);
        assert.equal(stops[0].match(/cycle \d+ of \d+/g)?.length, 1, 'the notice names one cycle');
        assert.match(stops[0], /refused 6 times/);
        assert.ok(stops[0].includes(`Measured at the last refusal:\n\n\`\`\`\n${DISK_PRESSURE_DETAILS}\n\`\`\``), 'the stop notice states what was measured');
        const [notice] = bodies.filter(body => body.includes(WAIT_NOTICE));
        assert.ok(notice.includes(`Measured at the refusal:\n\n\`\`\`\n${DISK_PRESSURE_DETAILS}\n\`\`\``), 'the waiting notice states what was measured');
        assert.doesNotMatch(stops[0], /unknown|Max cycles|failed \d+ times in a row/);
        assert.deepEqual(mockSafeRemoveLabel.mock.calls.map(call => call.arguments[1]), ['ultrafix'], 'the label is removed');
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, 171), null);
    });

    test('a waiting notice GitHub rejected is published on the next refusal, exactly once', async () => {
        const redis = await strandLoopAfterCiFailure(173);
        await checksTurnGreen(redis, 173);
        const failingPost = mock.fn(async () => null);
        const okPost = mock.fn(async () => 4242);

        // 1st refusal: GitHub rejects the notice. The refusal stays reported, the notice stays pending.
        let pending = pendingSteps(173, 'review');
        pending[0].state = 'failed';
        assert.deepEqual(
            await handleExhaustedUltrafixStep(redis as never, pending[0].data, diskPressureError(), { correlatedLogger: logger as never, post: failingPost }),
            { reportedOnPullRequest: true },
        );
        assert.equal(failingPost.mock.callCount(), 1);
        let wait = getDiskPressureWait((await loadState(redis as never, OWNER, REPO, 173))!);
        assert.equal(wait?.refusals, 1);
        assert.notEqual(wait?.noticePosted, true, 'a rejected notice is not recorded as given');

        // 2nd refusal: the notice is published now and recorded.
        mock.timers.tick(ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[0]);
        assert.deepEqual((await sweep(redis)).map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        pending = pendingSteps(173, 'review');
        pending[0].state = 'failed';
        await handleExhaustedUltrafixStep(redis as never, pending[0].data, diskPressureError(), { correlatedLogger: logger as never, post: okPost });
        assert.equal(okPost.mock.callCount(), 1);
        assert.match((okPost.mock.calls[0].arguments as unknown as [{ body: string }])[0].body, new RegExp(WAIT_NOTICE));
        wait = getDiskPressureWait((await loadState(redis as never, OWNER, REPO, 173))!);
        assert.equal(wait?.refusals, 2);
        assert.equal(wait?.noticePosted, true);

        // 3rd refusal: stays quiet.
        mock.timers.tick(ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[1]);
        assert.deepEqual((await sweep(redis)).map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        pending = pendingSteps(173, 'review');
        pending[0].state = 'failed';
        await handleExhaustedUltrafixStep(redis as never, pending[0].data, diskPressureError(), { correlatedLogger: logger as never, post: okPost });
        assert.equal(okPost.mock.callCount(), 1, 'the published notice is not repeated');
        assert.equal(failingPost.mock.callCount(), 1);
        assert.equal(getDiskPressureWait((await loadState(redis as never, OWNER, REPO, 173))!)?.refusals, 3);
    });

    /** Run the loop's pending review to completion (score 5/10 with findings: the next step is a fix). */
    async function completePendingReview(redis: FakeRedis, pr: number) {
        const [review] = pendingSteps(pr, 'review');
        review.state = 'completed';
        return continueUltrafixLoop({
            owner: OWNER, repo: REPO, pullRequestNumber: pr, completedAction: 'review',
            ultrafixMeta: review.data.ultrafixMeta, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: review.data.correlationId, currentJobId: review.id,
        });
    }

    test('a refused final permitted fix is retried at the cycle boundary, not stopped as cycles exhausted', async () => {
        const redis = await strandLoopAfterCiFailure(174);
        await checksTurnGreen(redis, 174);
        // The pending review is the loop's fifth and last; four fixes ran, so the fifth fix is still permitted.
        const current = await loadState(redis as never, OWNER, REPO, 174);
        await saveState(redis as never, { ...current!, reviewCount: 4, fixCount: 4, cycleCount: 4 });
        const continued = await completePendingReview(redis, 174);
        assert.equal(continued.nextAction, 'fix', 'the normal continuation authorizes the final fix');

        assert.deepEqual(await refusePendingStep(redis, 174, 'fix'), { reportedOnPullRequest: true });
        mock.timers.tick(ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[0]);
        const outcomes = await sweep(redis);

        assert.deepEqual(outcomes.map(outcome => outcome.result.reason), ['stranded_loop_rearmed']);
        assert.equal(outcomes[0].result.nextAction, 'fix');
        const [fix] = pendingSteps(174, 'fix');
        assert.ok(fix, 'the refused final fix is retried');
        let state = await loadState(redis as never, OWNER, REPO, 174);
        assert.equal(state?.active, true);
        assert.equal(state?.completionStatus ?? null, null, 'the loop is not failed as cycles-exhausted');
        assert.equal(getDiskPressureWait(state!)?.workEpoch, fix.data.ultrafixMeta.workEpoch, 'the wait moves with its retry');
        assert.doesNotMatch(postedBodies().join('\n'), /Max cycles were exhausted/, 'no cycles-exhausted stop before the final fix');

        // Space is back: the retried fix is admitted and completes the loop's fix budget.
        fix.state = 'completed';
        await continueUltrafixLoop({
            owner: OWNER, repo: REPO, pullRequestNumber: 174, completedAction: 'fix',
            ultrafixMeta: fix.data.ultrafixMeta, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: fix.data.correlationId, currentJobId: fix.id,
        });
        state = await loadState(redis as never, OWNER, REPO, 174);
        assert.equal(state?.fixCount, 5, 'the final permitted fix completed');
        assert.equal(getDiskPressureWait(state!), null, 'the completed step ends the wait');
    });

    test('a manual follow-up push after a refused fix retires the wait: recovery reviews the new head', async () => {
        const redis = await strandLoopAfterCiFailure(175);
        await checksTurnGreen(redis, 175);
        await completePendingReview(redis, 175);
        assert.deepEqual(await refusePendingStep(redis, 175, 'fix'), { reportedOnPullRequest: true });
        const refused = await loadState(redis as never, OWNER, REPO, 175);
        assert.equal(getDiskPressureWait(refused!)?.action, 'fix');

        // A manual follow-up runs and pushes a new head: it fences automatic work but is no Ultrafix step.
        await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 175);
        prHead = 'manual-follow-up-sha-175';
        ciStatus = RED;
        mock.timers.tick(ULTRAFIX_DISK_PRESSURE_RETRY_DELAYS_MS[0]);
        const deferred = await sweep(redis);

        // The superseded fix is not retried; the new head waits for CI and then gets its review.
        assert.equal(pendingSteps(175, 'fix').length, 0, 'the superseded fix is not retried');
        assert.equal(deferred[0]?.result.nextAction, 'review');
        assert.equal((await loadDeferredContinuation(redis as never, OWNER, REPO, 175))?.nextAction, 'review');
        let state = await loadState(redis as never, OWNER, REPO, 175);
        assert.equal(state?.diskPressureWait, undefined, 'the superseded wait is retired');

        const resumed = await checksTurnGreen(redis, 175);
        assert.equal(resumed.continued, true);
        assert.equal(resumed.nextAction, 'review');
        assert.equal(pendingSteps(175, 'review').length, 1, 'the new head is reviewed');
        assert.equal(pendingSteps(175, 'fix').length, 0);
        state = await loadState(redis as never, OWNER, REPO, 175);
        assert.equal(state?.active, true);
    });

    test('the exhausted automatic recovery clone cannot mutate a consumed step or post a stale disk or generic failure notice', async () => {
        const redis = createRedis(), pr = 176;
        const { state } = await startLoop(redis as never, { owner: OWNER, repo: REPO, pr, goal: 8 }, false);
        const stepId = (action: 'review' | 'fix') => getUltrafixStepJobId(OWNER, REPO, pr, { action, workEpoch: state.workEpoch, stepNumber: 1 });
        const initial = stepId('review');
        const startup = { receipt: { repository: `${OWNER}/${REPO}`, repositoryId: 21, pr, prId: 476, head: 'a'.repeat(40), headRef: 'feature', baseRef: 'main', base: 'b'.repeat(40), source: 'webhook' as const, actor: 'fixture', action: 'opened' as const, deliveryId: 'original' }, jobId: initial, phase: 'admitted' as const, deadline: Date.now() + 1000 };
        await saveState(redis as never, { ...state, autoOpenStartup: startup, reviewCount: 1, lastAction: 'review' });
        const before = await loadState(redis as never, OWNER, REPO, pr);
        const stale = { repoOwner: OWNER, repoName: REPO, pullRequestNumber: pr, commandMode: 'review', ultrafixMeta: { workEpoch: state.workEpoch, autoOpenReceiptId: initial, autoOpenStepId: initial } };
        const post = mock.fn(async () => 99);
        assert.equal(await recordFailedUltrafixStep(redis as never, stale), false);
        assert.deepEqual(await handleExhaustedUltrafixStep(redis as never, stale, diskPressureError(), { correlatedLogger: logger as never, post }), { reportedOnPullRequest: true });
        assert.deepEqual(await handleExhaustedUltrafixStep(redis as never, stale, new Error('ordinary failure'), { correlatedLogger: logger as never, post }), { reportedOnPullRequest: true });
        assert.equal(post.mock.callCount(), 0);
        assert.deepEqual(await loadState(redis as never, OWNER, REPO, pr), before);
        assert.equal(await loadRearmRetry(redis as never, OWNER, REPO, pr), null);
        const next = { ...stale, commandMode: 'fix', ultrafixMeta: { ...stale.ultrafixMeta, autoOpenStepId: stepId('fix') } };
        assert.equal(await recordFailedUltrafixStep(redis as never, next), true);
        assert.equal((await loadRearmRetry(redis as never, OWNER, REPO, pr))?.reason, 'step_job_failed');
        assert.deepEqual(await handleExhaustedUltrafixStep(redis as never, next, diskPressureError(), { correlatedLogger: logger as never, post }), { reportedOnPullRequest: true });
        assert.equal(post.mock.callCount(), 1, 'a current step still gets its ordinary disk warning');
        const progressed = await loadState(redis as never, OWNER, REPO, pr); assert.ok(progressed);
        await saveState(redis as never, { ...progressed, autoOpenStartup: undefined });
        const manual = await loadState(redis as never, OWNER, REPO, pr);
        assert.equal(await recordFailedUltrafixStep(redis as never, next), false, 'a marked clone cannot mutate a manual replacement');
        assert.deepEqual(await loadState(redis as never, OWNER, REPO, pr), manual);
    });

    test('automatic CI timeout cannot stop a successor when the waiting review advances before the exact commit', async () => {
        const { stopUltrafixLoopForCiTimeout } = await import('../src/jobs/ultrafixCiWait.js');
        const redis = createRedis(), pr = 179, id = { owner: OWNER, repo: REPO, pr };
        const { state } = await startLoop(redis as never, { ...id, goal: 8 }, false);
        const stepId = (action: 'review' | 'fix') => getUltrafixStepJobId(OWNER, REPO, pr, { action, workEpoch: state.workEpoch, stepNumber: 1 });
        const initial = stepId('review');
        const startup = { receipt: { repository: `${OWNER}/${REPO}`, repositoryId: 21, pr, prId: 479, head: 'a'.repeat(40), headRef: 'feature', baseRef: 'main', base: 'b'.repeat(40), source: 'webhook' as const, actor: 'fixture', action: 'opened' as const, deliveryId: 'original' }, jobId: initial, phase: 'admitted' as const, deadline: Date.now() + 1000 };
        const before = { ...state, autoOpenStartup: startup };
        await saveState(redis as never, before);
        const meta = { mode: 'ultrafix' as const, instructions: '', workEpoch: state.workEpoch, autoOpenReceiptId: initial, autoOpenStepId: initial };
        const awaiting = { ...id, nextAction: 'review' as const, savedAt: new Date().toISOString(), reason: 'ci', workEpoch: state.workEpoch, ultrafixMeta: meta };
        assert.equal(await saveDeferredContinuation(redis as never, awaiting), true);
        const advanced = { ...before, reviewCount: 1, lastAction: 'review' as const };
        const successor = { ...awaiting, nextAction: 'fix' as const, ultrafixMeta: { ...meta, autoOpenStepId: stepId('fix') } };
        const originalEval = redis.eval.bind(redis); let raced = false;
        redis.eval = async (script, keys, ...args) => {
            if (!raced && script.includes('-- complete loop at exact deferred state')) {
                raced = true;
                await saveState(redis as never, advanced);
                await redis.del(`ultrafix:deferred:${OWNER}:${REPO}:${pr}`);
                assert.equal(await saveDeferredContinuation(redis as never, successor), true);
            }
            return originalEval(script, keys, ...args);
        };
        const input = { redis: redis as never, ...id, workEpoch: state.workEpoch, autoOpenMeta: meta, waitedMs: 10000, blockingChecks: ['CI'], correlatedLogger: logger as never };
        assert.equal(await stopUltrafixLoopForCiTimeout(input), false);
        assert.ok(raced);
        assert.equal((await loadState(redis as never, OWNER, REPO, pr))?.active, true);
        assert.deepEqual(await loadDeferredContinuation(redis as never, OWNER, REPO, pr), successor);
        assert.equal(await stopUltrafixLoopForCiTimeout(input), false, 'the stale timeout later finds no matching deferred review');
        assert.equal(postedBodies().filter(body => body.includes('CI did not settle')).length, 0);
        await redis.del(`ultrafix:deferred:${OWNER}:${REPO}:${pr}`);
        await saveState(redis as never, before);
        assert.equal(await saveDeferredContinuation(redis as never, awaiting), true);
        assert.equal(await stopUltrafixLoopForCiTimeout(input), true, 'the exact current wait can still terminate');
        assert.equal((await loadState(redis as never, OWNER, REPO, pr))?.active, false);
        assert.equal(await loadDeferredContinuation(redis as never, OWNER, REPO, pr), null);
    });

    test('a refusal of a job that is not a current Ultrafix step is left to the ordinary refusal comment', async () => {
        const redis = await strandLoopAfterCiFailure(172);
        await checksTurnGreen(redis, 172);
        const [review] = pendingSteps(172, 'review');
        await invalidateUltrafixAutomaticWork(redis as never, OWNER, REPO, 172);
        assert.deepEqual(
            await handleExhaustedUltrafixStep(redis as never, review.data, diskPressureError(), { correlatedLogger: logger as never }),
            { reportedOnPullRequest: false },
        );
        assert.deepEqual(
            await handleExhaustedUltrafixStep(redis as never, { repoOwner: OWNER, repoName: REPO, pullRequestNumber: 172, commandMode: 'review' },
                diskPressureError(), { correlatedLogger: logger as never }),
            { reportedOnPullRequest: false },
        );
        assert.equal(postedBodies().filter(body => body.includes(WAIT_NOTICE)).length, 0);
    });
});
