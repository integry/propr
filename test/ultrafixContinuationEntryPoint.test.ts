import * as admissionNesting from '../packages/core/src/agents/agentRunNesting.js';
import { beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createUltrafixRedis } from './fixtures/ultrafixRedisDouble.js';

const mockQueueAdd = mock.fn(async () => ({}));
const mockQueueGetJobs = mock.fn(async () => [] as unknown[]);
const mockQueueGetJob = mock.fn(async (_jobId: string) => undefined as unknown);
const mockGetIssueQueue = mock.fn(async () => ({
    add: mockQueueAdd,
    getJobs: mockQueueGetJobs,
    getJob: mockQueueGetJob,
}));
const defaultOctokitRequest = async (_route: string, _args?: Record<string, unknown>): Promise<{ data: unknown }> => ({
    data: { labels: [{ name: 'ultrafix' }] },
});
const mockOctokitRequest = mock.fn(defaultOctokitRequest);
const mockFetchAllComments = mock.fn(async () => []);
const mockGetCurrentPRHead = mock.fn(async () => 'red-head-sha');
const mockGetCheckRunsStatus = mock.fn(async () => ({
    count: 1,
    allPassing: false,
    anyPending: false,
    anyFailed: true,
}));
const mockAreAllChecksPassing = mock.fn(async () => false);
const mockFindPlanIssueByRepoAndPR = mock.fn(async () => null as { issue_number: number } | null);
const mockEnableAutoMerge = mock.fn(async () => ({ success: true }));
const mockGetPendingReviewState = mock.fn(async () => ({
    latestScore: 5,
    reviewStatus: 'valid_with_blockers' as const,
    hasPendingReview: true,
    unprocessedComments: [],
    isPartial: false,
}));
let labelTransitionActive = false;
const evaluatedPullRequest = { headSha: 'evaluated-head', baseRef: 'main' };
const mockGateAutoMergeArming = mock.fn(async (_input: Record<string, unknown>) => ({
    arm: true, reason: 'armed', mergeMethod: 'SQUASH', pullRequest: evaluatedPullRequest,
}));
let escalationEnabled = false;
let stallLimit = 4;

// Epic finalization has its own tests (test/epicPrFinalization.test.ts); here only that every loop end reaches it.
const mockFinalizeEpicPullRequest = mock.fn(async (..._args: unknown[]) => null);
await mock.module('../src/jobs/epicPrFinalization.js', { namedExports: { finalizeEpicPullRequest: mockFinalizeEpicPullRequest } });
const lastEpicFinalization = () => mockFinalizeEpicPullRequest.mock.calls.at(-1)?.arguments[0] as Record<string, unknown> | undefined;
await mock.module('@propr/core', {
    namedExports: {
        ...admissionNesting,
        reevaluatePRAutoMerge: async () => undefined,
        AgentRegistry: {},
        logger: { info: () => {} },
        loadUltrafixEscalationSettings: async () => ({ enabled: escalationEnabled, models: [], patience: 3, maxReasoningLevels: 2 }),
        loadModelReasoningLevel: async () => '',
        DEFAULT_ULTRAFIX_CI_WAIT_TIMEOUT_MS: 2 * 60 * 60 * 1000,
        loadUltrafixCiWaitTimeoutMs: async () => 2 * 60 * 60 * 1000,
        loadUltrafixStallLimit: async () => stallLimit,
        loadReviewStatusCheckEnabled: async () => true,
        getModelName: (model: string) => model,
        resolveAgentModelReasoningLevel: () => undefined,
        resolveRuntimeModelReasoningLevel: () => null,
        resolveLlmLabel: async (model: string) => ({ agentAlias: model.split(':')[0], model: model.split(':')[1] }),
    resolveConfiguredModel: async (model: string) => model,
        findPlanIssueByRepoAndPR: mockFindPlanIssueByRepoAndPR,
        gateAutoMergeArming: mockGateAutoMergeArming,
        recoverCiFailureFollowups: async () => undefined,
        generateCorrelationId: mock.fn(() => 'next-correlation-id'),
        getAuthenticatedOctokit: mock.fn(async () => ({ request: mockOctokitRequest })),
        getIssueQueue: mockGetIssueQueue,
        getPendingPrCommentsKey: (owner: string, repo: string, pr: number) => `pending:${owner}:${repo}:${pr}`,
        retryConfigs: { githubApi: {} },
        safeRemoveLabel: mock.fn(async () => undefined),
        withUltrafixLabelTransition: async (_redis: unknown, _identity: unknown, operation: () => Promise<unknown>) => {
            labelTransitionActive = true;
            try {
                return await operation();
            } finally {
                labelTransitionActive = false;
            }
        },
        withRetry: async (operation: () => Promise<unknown>) => operation(),
        recoverCiFailureFollowups: async () => undefined,
    },
});

await mock.module('../src/github/autoMergeOperations.js', {
    namedExports: {
        enableAutoMerge: mockEnableAutoMerge,
    },
});

await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: {
        fetchAllComments: mockFetchAllComments,
    },
});

await mock.module('../src/jobs/reviewCommentGatherer.js', {
    namedExports: {
        getPendingReviewState: mockGetPendingReviewState,
    },
});

const {
    continueUltrafixLoop,
    resumeDeferredContinuation,
    setCheckRunDeps,
} = await import('../src/jobs/ultrafixLoopContinuation.js');
const { publishReviewOutcomeStatus } = await import('../src/jobs/proprReviewVerdict.js');
const { acquireResumeClaim } = await import('../src/jobs/ultrafixResumeClaim.js');
const { getUltrafixStepJobId } = await import('../src/jobs/ultrafixLoopContinuationHelpers.js');
const {
    createDefaultState,
    getUltrafixAutomaticWorkEpoch,
    invalidateUltrafixAutomaticWork,
    loadDeferredContinuation,
    loadRearmRetry,
    saveDeferredContinuation,
    saveState,
    loadState,
    startLoop,
} = await import('../src/jobs/ultrafixOrchestrationService.js');

function createMockRedis() {
    const store = new Map<string, string>();
    return {
        async get(key: string) { return store.get(key) ?? null; },
        async set(key: string, value: string) { store.set(key, value); return 'OK'; },
        async del(key: string) { return store.delete(key) ? 1 : 0; },
        async eval(_script: string, _keyCount: number, ...args: string[]) {
            const [epochKey, deferredKey, expectedEpoch, serializedDeferred] = args;
            if ((store.get(epochKey) ?? '0') !== expectedEpoch) return 0;
            store.set(deferredKey, serializedDeferred);
            return 1;
        },
        async llen(_key: string) { return 0; },
    };
}

const logger = {
    info: mock.fn(),
    warn: mock.fn(),
    error: mock.fn(),
    debug: mock.fn(),
};

describe('Ultrafix continuation entry point', () => {
    beforeEach(() => {
        mockQueueAdd.mock.resetCalls();
        mockQueueGetJobs.mock.resetCalls();
        mockGetIssueQueue.mock.resetCalls();
        mockFetchAllComments.mock.resetCalls();
        mockFetchAllComments.mock.mockImplementation(async () => []);
        mockOctokitRequest.mock.resetCalls();
        mockOctokitRequest.mock.mockImplementation(defaultOctokitRequest);
        mockGetCurrentPRHead.mock.resetCalls();
        mockGetCheckRunsStatus.mock.resetCalls();
        mockAreAllChecksPassing.mock.resetCalls();
        mockFindPlanIssueByRepoAndPR.mock.resetCalls();
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => null);
        mockEnableAutoMerge.mock.resetCalls();
        mockEnableAutoMerge.mock.mockImplementation(async () => ({ success: true }));
        mockGetPendingReviewState.mock.resetCalls();
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 5,
            reviewStatus: 'valid_with_blockers',
            hasPendingReview: true,
            unprocessedComments: [],
            isPartial: false,
        }));
        labelTransitionActive = false;
        setCheckRunDeps({
            areAllChecksPassing: mockAreAllChecksPassing,
            getCurrentPRHead: mockGetCurrentPRHead,
            getCheckRunsStatus: mockGetCheckRunsStatus,
        });
    });

    test('an initial validation cannot discard the pending instruction fix or pass a hidden proof as work', async () => {
        const redis = createUltrafixRedis();
        const instructions = '1. fix A\n2. fix B\n<!-- propr-mcp:receipt; head:abc -->';
        const start = await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 91, goal: 8, instructions, validation: 'static' }, true,
            [{ id: 22, actionableFindings: [{ id: 'F1', evidence: 'static trace' }] }]);
        assert.equal(start.initialAction, 'validate');
        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 91, completedAction: 'validate',
            validationResult: { remaining: 0, declined: 1 }, ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions },
            redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'instructions',
        });
        assert.equal(result.nextAction, 'fix');
        const data = mockQueueAdd.mock.calls[0].arguments[1] as unknown as Record<string, unknown>;
        assert.equal(data.ultrafixInstructionFix, true);
        assert.equal(data.commandInstructions, '1. fix A\n2. fix B');
    });

    test('a completed review enqueues the concrete fix action without consulting red CI', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);

        const result = await continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber: 42,
            completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: 'review-correlation-id',
            currentJobId: 'completed-review-job',
            currentReviewCommentIds: [101],
            currentReviewResultCount: 1,
        });

        assert.equal(result.continued, true);
        assert.equal(result.nextAction, 'fix');
        assert.equal(mockGetCurrentPRHead.mock.callCount(), 0);
        assert.equal(mockGetCheckRunsStatus.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.ok(mockGetIssueQueue.mock.callCount() >= 2, 'readiness and enqueue both resolve the lazy queue');
        assert.equal(mockQueueAdd.mock.calls[0].arguments[1].commandMode, 'fix');
        assert.equal(await loadDeferredContinuation(redis as never, 'acme', 'web', 42), null);
    });

    test('a review on a superseded head retries the panel without consuming its findings', async () => {
        const redis = createUltrafixRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
        mockOctokitRequest.mock.mockImplementation(async () => ({
            data: { labels: [{ name: 'ultrafix' }], head: { sha: 'new-head' } },
        }));
        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, reviewPanelSize: 2 },
            redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'stale-panel',
            reviewedHead: 'old-head', currentReviewCommentIds: [101, 102], currentReviewResultCount: 2,
        });
        assert.equal(result.nextAction, 'review');
        assert.equal(result.score, null);
        assert.equal(result.deferred, true);
        assert.equal((await loadDeferredContinuation(redis as never, 'acme', 'web', 42))?.nextAction, 'review');
    });

    test('a two-reviewer cycle with one clean nine cannot finish even if the fetched review is clean', async () => {
        const redis = createUltrafixRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'reviewed-head' } } }));
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9, reviewStatus: 'valid_clean' as never, hasPendingReview: false, unprocessedComments: [], isPartial: false,
        }));
        mockGetCheckRunsStatus.mock.mockImplementationOnce(async () => ({ count: 1, allPassing: true, anyPending: false, anyFailed: false }));
        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review', reviewedHead: 'reviewed-head',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, reviewPanelSize: 2 },
            redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'incomplete-panel',
            currentReviewCommentIds: [101], currentReviewResultCount: 2, currentReviewPanelComplete: false,
        });
        assert.equal(result.nextAction, 'review');
        assert.equal(result.score, null);
        assert.equal((await loadState(redis as never, 'acme', 'web', 42))?.active, true);
        assert.equal(mockEnableAutoMerge.mock.callCount(), 0);
    });

    for (const phase of ['fetching comments', 'terminal transition'] as const) {
        test(`a head move during ${phase} cannot settle or hand off the previous clean score`, async () => {
            const redis = createUltrafixRedis();
            await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
            let head = 'reviewed-head';
            mockOctokitRequest.mock.mockImplementation(async () => ({
                data: { labels: [{ name: 'ultrafix' }], head: { sha: phase === 'terminal transition' && labelTransitionActive ? 'moved-head' : head } },
            }));
            mockFetchAllComments.mock.mockImplementation(async () => {
                if (phase === 'fetching comments') head = 'moved-head';
                return [];
            });
            mockGetPendingReviewState.mock.mockImplementation(async () => ({
                latestScore: 9, reviewStatus: 'valid_clean' as never, hasPendingReview: false, unprocessedComments: [], isPartial: false,
            }));
            const result = await continueUltrafixLoop({
                owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review', reviewedHead: 'reviewed-head',
                ultrafixMeta: { mode: 'ultrafix', goal: 8, reviewPanelSize: 2 },
                redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'moved',
                currentReviewCommentIds: [101, 102], currentReviewResultCount: 2, currentReviewPanelComplete: true,
            });
            assert.equal(result.nextAction, 'review');
            assert.notEqual(result.outcome, 'goal_reached');
            assert.equal((await loadState(redis as never, 'acme', 'web', 42))?.active, true);
            assert.equal(mockEnableAutoMerge.mock.callCount(), 0);
            assert.equal(lastEpicFinalization(), undefined);
        });
    }

    for (const phase of ['claim', 'terminal write'] as const) {
        test(`a head move during Redis ${phase} rolls back only its own terminal state`, async () => {
            const redis = createUltrafixRedis();
            await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
            let head = 'reviewed-head';
            const evaluate = redis.eval.bind(redis);
            redis.eval = async (script, count, ...args) => {
                const result = await evaluate(script, count, ...args);
                if (script.includes('local current_state') && script.includes("redis.call('SET', KEYS[2], ARGV[3])") && args.length === 5 && result === 1) {
                    const state = JSON.parse(args[4]);
                    if ((phase === 'claim' && state.reviewCompletionClaim) || (phase === 'terminal write' && state.completionStatus === 'succeeded')) head = 'new-head';
                }
                return result;
            };
            mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: head } } }));
            mockGetPendingReviewState.mock.mockImplementation(async () => ({
                latestScore: 9, reviewStatus: 'valid_clean' as never, hasPendingReview: false, unprocessedComments: [], isPartial: false,
            }));
            const beforeEpic = mockFinalizeEpicPullRequest.mock.callCount();
            const result = await continueUltrafixLoop({
                owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review', reviewedHead: 'reviewed-head',
                ultrafixMeta: { mode: 'ultrafix', goal: 8, reviewPanelSize: 2 },
                redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'stale-terminal',
                currentReviewCommentIds: [101, 102], currentReviewResultCount: 2, currentReviewPanelComplete: true,
            });
            assert.equal(result.nextAction, 'review');
            assert.notEqual(result.outcome, 'goal_reached');
            const state = await loadState(redis as never, 'acme', 'web', 42);
            assert.equal(state?.active, true);
            assert.equal(state?.completionStatus, null);
            assert.equal(state?.reviewCompletionClaim, undefined);
            assert.equal(mockEnableAutoMerge.mock.callCount(), 0);
            assert.equal(mockFinalizeEpicPullRequest.mock.callCount(), beforeEpic);
        });
    }

    test('a stale review retry cannot erase a same-epoch successor that appeared during its CAS', async () => {
        const redis = createUltrafixRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
        const evaluate = redis.eval.bind(redis);
        redis.eval = async (script, count, ...args) => {
            if (script.includes('-- restore deferred if loop unchanged') && count === 3) {
                redis.store.set(args[2], JSON.stringify({ owner: 'acme', repo: 'web', pr: 42, nextAction: 'validate',
                    reviewedHead: 'new-head', workEpoch: 0, reason: 'successor' }));
            }
            return evaluate(script, count, ...args);
        };
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'new-head' } } }));
        await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review', reviewedHead: 'old-head',
            ultrafixMeta: { mode: 'ultrafix', goal: 8 }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'stale-retry', currentReviewCommentIds: [101], currentReviewResultCount: 1, currentReviewPanelComplete: true,
        });
        assert.equal((await loadDeferredContinuation(redis as never, 'acme', 'web', 42))?.reason, 'successor');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a successful reviewed-head completion is retained for downstream eligibility', async () => {
        const redis = createUltrafixRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'reviewed-head' } } }));
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9, reviewStatus: 'valid_clean' as never, hasPendingReview: false, unprocessedComments: [], isPartial: false,
        }));
        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review', reviewedHead: 'reviewed-head',
            ultrafixMeta: { mode: 'ultrafix', goal: 8 }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'bound-success', currentReviewCommentIds: [101], currentReviewResultCount: 1, currentReviewPanelComplete: true,
        });
        assert.equal(result.outcome, 'goal_reached');
        const state = await loadState(redis as never, 'acme', 'web', 42);
        assert.equal(state?.active, false);
        assert.equal(state?.completedHeadSha, 'reviewed-head');
        assert.equal(state?.completionStatus, 'succeeded');
        assert.equal(state?.reviewCompletionClaim, undefined);
        assert.equal(lastEpicFinalization()?.expectedHeadSha, 'reviewed-head');
    });

    test('queued fix carries the exact reviewed head into its delayed worker payload', async () => {
        const redis = createUltrafixRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 42, goal: 8 }, false);
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'reviewed-head' } } }));
        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 42, completedAction: 'review', reviewedHead: 'reviewed-head',
            ultrafixMeta: { mode: 'ultrafix', goal: 8 }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'bound-fix', currentReviewCommentIds: [101], currentReviewResultCount: 1, currentReviewPanelComplete: true,
        });
        assert.equal(result.nextAction, 'fix');
        assert.equal(mockQueueAdd.mock.calls[0].arguments[1].ultrafixReviewedHead, 'reviewed-head');
    });

    test('a published final fix gets one verifying review, with the pinned model and no further fix', async () => {
        const redis = createUltrafixRedis();
        const identity = { owner: 'acme', repo: 'web', pr: 86 };
        const meta = { mode: 'ultrafix' as const, goal: 9, maxCycles: 1, instructions: '' };
        await saveState(redis as never, { ...createDefaultState({ ...identity, ...meta, reviewModel: 'pinned-reviewer' }), lastAction: 'review', reviewCount: 1 });
        mockGetCheckRunsStatus.mock.mockImplementationOnce(async () => ({ count: 1, allPassing: true, anyPending: false, anyFailed: false }));
        const params = { owner: 'acme', repo: 'web', pullRequestNumber: 86, redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'final', ultrafixMeta: meta };
        const afterFix = await continueUltrafixLoop({ ...params, completedAction: 'fix', publishedFixCommit: 'published-sha' });
        assert.equal(afterFix.nextAction, 'review');
        assert.equal(afterFix.continued, true);
        assert.deepEqual((mockQueueAdd.mock.calls.at(-1)?.arguments as unknown as [string, { requestedModels: string[] }])[1].requestedModels, ['pinned-reviewer']);
        assert.equal((await loadState(redis as never, 'acme', 'web', 86))?.terminalReviewCommit, 'published-sha');

        const afterReview = await continueUltrafixLoop({ ...params, completedAction: 'review', currentReviewCommentIds: [862], currentReviewResultCount: 1 });
        assert.equal(afterReview.outcome, 'cycles_exhausted');
        assert.equal(afterReview.score, 5);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('a clean final review publishes success on the newly reviewed head', async context => {
        const redis = createUltrafixRedis();
        const identity = { owner: 'acme', repo: 'web', pr: 88 };
        const head = 'a'.repeat(40);
        const meta = { mode: 'ultrafix' as const, goal: 9, maxCycles: 1, instructions: '' };
        const started = createDefaultState({ ...identity, ...meta, reviewModel: 'pinned-reviewer' });
        await saveState(redis as never, { ...started, lastAction: 'review', reviewCount: 1 });
        mockGetCurrentPRHead.mock.mockImplementationOnce(async () => head);
        mockGetCheckRunsStatus.mock.mockImplementationOnce(async () => ({ count: 1, allPassing: true, anyPending: false, anyFailed: false }));
        const params = {
            owner: identity.owner, repo: identity.repo, pullRequestNumber: identity.pr,
            redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'final-clean', ultrafixMeta: meta,
        };
        const afterFix = await continueUltrafixLoop({ ...params, completedAction: 'fix', publishedFixCommit: head });
        assert.equal(afterFix.nextAction, 'review');

        const checkRequests = context.mock.fn(async (route: string, _args?: Record<string, unknown>) => ({
            data: route.startsWith('POST') ? { id: 8801 } : { check_runs: [], labels: [{ name: 'ultrafix' }] },
        }));
        mockOctokitRequest.mock.mockImplementation(checkRequests);
        try {
            const response = [
                '## Overall Evaluation', 'The published fix is correct.',
                '## Actionable Findings', 'No actionable findings.',
                '## Suggestions and Follow-ups', 'No suggestions.',
                '## Score', 'Score: 9/10',
            ].join('\n');
            const receipt = await publishReviewOutcomeStatus({
                ...identity, pullRequestNumber: identity.pr, redis: redis as never,
                results: [{ analysisResult: { success: true, response }, commentId: 881 }],
                context: {
                    repository: 'acme/web', pullRequestNumber: identity.pr, taskId: 'final-review',
                    headSha: head, ultrafix: { ultrafixGoal: meta.goal, ultrafixCycle: 1 },
                },
            }, { github: { request: checkRequests } });
            assert.equal(receipt, 'check_run');
            mockGetPendingReviewState.mock.mockImplementationOnce(async () => ({
                latestScore: 9,
                reviewStatus: 'valid_clean',
                hasPendingReview: false,
                unprocessedComments: [],
                isPartial: false,
            }));
            const afterReview = await continueUltrafixLoop({
                ...params, completedAction: 'review', currentReviewCommentIds: [881], currentReviewResultCount: 1,
            });

            assert.equal(afterReview.outcome, 'goal_reached');
            assert.equal(mockQueueAdd.mock.callCount(), 1);
            const writes = checkRequests.mock.calls.map(call => call.arguments).filter(([route]) => route.includes('/check-runs') && /^(POST|PATCH) /.test(route));
            assert.deepEqual(writes.map(([, body]) => [body?.head_sha, body?.check_run_id, body?.status, body?.conclusion]), [
                [head, undefined, 'in_progress', undefined],
                [undefined, 8801, 'completed', 'success'],
            ]);
        } finally {
            mockOctokitRequest.mock.mockImplementation(defaultOctokitRequest);
        }
    });

    test('a completed fix defers the concrete review action while CI is red', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 43, goal: 8 }, false);

        const result = await continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber: 43,
            completedAction: 'fix',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: 'fix-correlation-id',
            currentJobId: 'completed-fix-job',
        });

        assert.equal(result.continued, false);
        assert.equal(result.deferred, true);
        assert.equal(result.nextAction, 'review');
        assert.match(result.reason, /checks_not_passing/);
        assert.equal(mockGetCurrentPRHead.mock.callCount(), 1);
        assert.equal(mockGetCheckRunsStatus.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(
            (await loadDeferredContinuation(redis as never, 'acme', 'web', 43))?.nextAction,
            'review',
        );
    });

    test('a blocked fix step stops the loop instead of counting as a completed fix', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 49, goal: 8 }, false);
        const before = await loadState(redis as never, 'acme', 'web', 49);

        const result = await continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber: 49,
            completedAction: 'fix',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: 'blocked-fix-correlation-id',
            currentJobId: 'blocked-fix-job',
            blockedStep: true,
        });

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'fix_step_blocked');
        assert.equal(result.outcome, 'stopped');
        assert.equal(mockQueueAdd.mock.callCount(), 0, 'no further step is queued');
        assert.equal(mockGetCheckRunsStatus.mock.callCount(), 0);
        const after = await loadState(redis as never, 'acme', 'web', 49);
        assert.equal(after?.active, false);
        assert.equal(after?.completionStatus, 'failed');
        assert.equal(after?.completionReason, 'fix_step_blocked');
        assert.equal(after?.fixCount, before?.fixCount, 'the blocked step is not recorded as a completed fix');
        assert.equal(after?.cycleCount, before?.cycleCount);
        const stopComment = mockOctokitRequest.mock.calls
            .map(call => (call.arguments as unknown as [string, { body?: string }])[1]?.body)
            .find(body => typeof body === 'string' && body.includes('Ultrafix stopped'));
        assert.match(String(stopComment), /fix step stopped on a blocker/);
    });

    test('successful terminal auto-merge remains inside epoch transition ownership', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 44, goal: 8 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 8,
            reviewStatus: 'valid_clean',
            hasPendingReview: false,
            unprocessedComments: [],
            isPartial: false,
        }));
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => ({ issue_number: 99 }));
        mockOctokitRequest.mock.mockImplementation(async (_route: string, options: Record<string, unknown>) => ({
            data: { labels: [{ name: options.issue_number === 99 ? 'auto-merge' : 'ultrafix' }] },
        }));
        mockEnableAutoMerge.mock.mockImplementation(async () => {
            assert.equal(labelTransitionActive, true);
            return { success: true };
        });

        const result = await continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber: 44,
            completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: 'terminal-review-correlation-id',
            currentJobId: 'completed-clean-review-job',
            currentReviewCommentIds: [202],
            currentReviewResultCount: 1,
        });

        assert.equal(result.continued, false);
        assert.equal(mockEnableAutoMerge.mock.callCount(), 1);
        assert.equal(labelTransitionActive, false);
        const gateInput = mockGateAutoMergeArming.mock.calls.at(-1)?.arguments[0];
        assert.equal(gateInput?.opportunity, 'ultrafix_goal');
        assert.equal(gateInput?.prNumber, 44);
        // Auto-merge is armed only for the head and base the policy evaluated.
        const enableInput = (mockEnableAutoMerge.mock.calls.at(-1)?.arguments as unknown as [Record<string, unknown>])[0];
        assert.deepEqual(enableInput.expectedHead, evaluatedPullRequest);
    });

    test('a goal-reaching Ultrafix does not arm auto-merge when the repository policy skips it', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 46, goal: 8 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9, reviewStatus: 'valid_clean', hasPendingReview: false, unprocessedComments: [], isPartial: false,
        }));
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => ({ issue_number: 99 }));
        mockOctokitRequest.mock.mockImplementation(async (_route: string, options: Record<string, unknown>) => ({
            data: { labels: [{ name: options.issue_number === 99 ? 'auto-merge' : 'ultrafix' }] },
        }));
        mockGateAutoMergeArming.mock.mockImplementationOnce(async () => ({ arm: false, reason: 'skipped_protected_path' }) as never);
        const enableCalls = mockEnableAutoMerge.mock.callCount();

        await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 46, completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'policy-skip-correlation-id', currentJobId: 'completed-policy-skip-review-job',
            currentReviewCommentIds: [204], currentReviewResultCount: 1,
        });

        assert.equal(mockGateAutoMergeArming.mock.calls.at(-1)?.arguments[0]?.prNumber, 46);
        assert.equal(mockEnableAutoMerge.mock.callCount(), enableCalls);
    });

    test('a partial epic review that meets the goal ends the run with epic_incomplete, not as a success', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 47, goal: 8 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9, reviewStatus: 'valid_clean', hasPendingReview: false, unprocessedComments: [], isPartial: false,
        }));
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => ({ issue_number: 99 }));
        mockOctokitRequest.mock.mockImplementation(async (_route: string, options: Record<string, unknown>) => ({
            data: { labels: [{ name: options.issue_number === 99 ? 'auto-merge' : 'ultrafix' }] },
        }));
        const enableCalls = mockEnableAutoMerge.mock.callCount();

        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 47, completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'epic-partial-correlation-id', currentJobId: 'completed-epic-partial-review-job',
            currentReviewCommentIds: [205], currentReviewResultCount: 1,
            epicIncomplete: { mergedCount: 3, totalCount: 5 },
        });

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'epic_incomplete');
        assert.match(result.reason, /3 of 5 plan issues merged/);
        const state = await loadState(redis as never, 'acme', 'web', 47);
        assert.notEqual(state?.completionStatus, 'succeeded');
        assert.equal(state?.completionStatus, 'failed');
        assert.equal(mockEnableAutoMerge.mock.callCount(), enableCalls, 'a partial epic review never arms auto-merge');
        assert.deepEqual({ pr: lastEpicFinalization()?.pullRequestNumber, outcome: lastEpicFinalization()?.outcome, score: lastEpicFinalization()?.score },
            { pr: 47, outcome: 'epic_incomplete', score: 9 }, 'the epic finalization learns the loop did not succeed');
    });

    test('a continuation without the review\'s epic flag is held to the partial epic progress the loop retained', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 51, goal: 8 }, false);
        const started = await loadState(redis as never, 'acme', 'web', 51);
        await saveState(redis as never, { ...started!, originalScope: 'Epic objective', originalScopeCaptured: true, originalScopeIsEpic: true,
            originalScopeEpicPlan: 'Plan', originalScopeEpicReview: { epicProgress: { partial: true, mergedCount: 2, totalCount: 4, mergedIssues: [1, 2] } } });
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9, reviewStatus: 'valid_clean', hasPendingReview: false, unprocessedComments: [], isPartial: false,
        }));
        const enableCalls = mockEnableAutoMerge.mock.callCount();

        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 51, completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'epic-retained-correlation-id', currentJobId: 'completed-epic-retained-review-job',
            currentReviewCommentIds: [207], currentReviewResultCount: 1,
        });

        assert.equal(result.outcome, 'epic_incomplete');
        assert.match(result.reason, /2 of 4 plan issues merged/);
        assert.equal((await loadState(redis as never, 'acme', 'web', 51))?.completionStatus, 'failed');
        assert.equal(mockEnableAutoMerge.mock.callCount(), enableCalls);
    });

    test('a complete epic whose omitted files have passing sub-PR reviews ends succeeded at the goal', async () => {
        const redis = createUltrafixRedis();
        const writes = mock.method(redis, 'eval');
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 48, goal: 8 }, false);
        const { assessOmissions } = await import('../src/jobs/epicCoverageOmissions.js');
        const { isPartial } = assessOmissions({ prDiffTruncated: true, budgetOmittedFiles: ['reviewed.ts'],
            ioGuardOmittedFiles: [], missingPatchFiles: [] }, new Map([['reviewed.ts', [{ pr: 11, head: 'a'.repeat(40), task: 'review-11' }]]]));
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9, reviewStatus: 'valid_clean', hasPendingReview: false, unprocessedComments: [], isPartial,
        }));
        const result = await continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 48, completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' }, redisClient: redis as never, correlatedLogger: logger as never,
            correlationId: 'epic-complete-correlation-id', currentJobId: 'completed-epic-complete-review-job',
            currentReviewCommentIds: [206], currentReviewResultCount: 1,
        });
        assert.equal(result.outcome, 'goal_reached');
        // The successful handoff clears its loop state. Observe the actual epoch-fenced
        // write before that clear, not a stale record that happened to be left behind.
        assert.ok(writes.mock.calls.some(call => call.arguments.some(arg => typeof arg === 'string'
            && arg.includes('"completionStatus":"succeeded"'))));
        // The epic's finalization policy decides the merge or the notification from here.
        assert.deepEqual({ pr: lastEpicFinalization()?.pullRequestNumber, outcome: lastEpicFinalization()?.outcome, score: lastEpicFinalization()?.score,
            goal: lastEpicFinalization()?.goal, currentJobId: lastEpicFinalization()?.currentJobId },
        { pr: 48, outcome: 'goal_reached', score: 9, goal: 8, currentJobId: 'completed-epic-complete-review-job' });
    });

    test('a partial clean review cannot complete Ultrafix or re-enable auto-merge', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 45, goal: 8 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => ({
            latestScore: 9,
            reviewStatus: 'valid_clean',
            hasPendingReview: false,
            unprocessedComments: [],
            isPartial: true,
        }));
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => ({ issue_number: 100 }));

        const result = await continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber: 45,
            completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: 'partial-review-correlation-id',
            currentJobId: 'completed-partial-review-job',
            currentReviewCommentIds: [203],
            currentReviewResultCount: 1,
        });

        assert.equal(result.continued, false);
        assert.match(result.reason, /partial diff coverage/i);
        assert.equal(mockEnableAutoMerge.mock.callCount(), 0);
    });
    const reviewWithBlockers = (commentId: number, categories: string[]) => ({
        latestScore: 6,
        reviewStatus: 'valid_with_blockers' as const,
        hasPendingReview: true,
        isPartial: false,
        unprocessedComments: [{
            id: commentId, body: '', author: 'propr-bot', created_at: new Date().toISOString(), suggestions: [],
            score: 6, reviewStatus: 'valid_with_blockers' as const, isPartial: false,
            actionableFindings: categories.map((category, index) => ({
                id: `F${index + 1}`, title: `Blocker ${index + 1}`, category, violatedRequirement: 'Rule', evidence: 'src/a.ts:1',
                introducedByPR: true as const, introducedByPRExplanation: 'Added here', requiredForMerge: true as const,
                minimumCorrection: 'Fix it',
            })),
        }],
    });

    const completeReview = (redis: ReturnType<typeof createMockRedis>, pullRequestNumber: number, commentId: number) =>
        continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber,
            completedAction: 'review',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: `style-review-${pullRequestNumber}`,
            currentJobId: `completed-style-review-${pullRequestNumber}`,
            currentReviewCommentIds: [commentId],
            currentReviewResultCount: 1,
        });

    test('a review whose remaining blockers are all stylistic stops without scheduling a fix', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 46, goal: 8 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithBlockers(301, ['style', 'style']));

        const result = await completeReview(redis, 46, 301);

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'Only stylistic findings remain; no further fix was scheduled');
        assert.equal(result.outcome, 'style_findings_only');
        // Score rules are unchanged: blockers keep the score below the goal, so this is not a success.
        assert.equal(result.score, 6);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(mockEnableAutoMerge.mock.callCount(), 0);
        const state = await loadState(redis as never, 'acme', 'web', 46);
        assert.equal(state?.active, false);
        assert.equal(state?.completionStatus, 'failed');
        const stopComment = mockOctokitRequest.mock.calls
            .map(call => (call.arguments as unknown[])[1] as { body?: string } | undefined)
            .find(request => request?.body?.includes('Ultrafix stopped before reaching its goal'));
        assert.match(stopComment?.body ?? '', /Only stylistic findings remain, so no further fix was scheduled/);
    });

    test('a stylistic blocker beside any other category still schedules a fix', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 47, goal: 8 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithBlockers(302, ['style', 'complexity']));

        const result = await completeReview(redis, 47, 302);

        assert.equal(result.continued, true);
        assert.equal(result.nextAction, 'fix');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    const completeFix = (redis: ReturnType<typeof createMockRedis>, pullRequestNumber: number, blockedStep = false) =>
        continueUltrafixLoop({
            owner: 'acme',
            repo: 'web',
            pullRequestNumber,
            completedAction: 'fix',
            ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
            redisClient: redis as never,
            correlatedLogger: logger as never,
            correlationId: `fix-${pullRequestNumber}`,
            currentJobId: `completed-fix-${pullRequestNumber}`,
            ...(blockedStep ? { blockedStep } : {}),
        });

    const stopNotice = (): string => mockOctokitRequest.mock.calls
        .map(call => (call.arguments as unknown[])[1] as { body?: string } | undefined)
        .find(request => request?.body?.includes('Ultrafix stopped before reaching its goal'))?.body ?? '';

    test('a loop that stops after its final fix reports the score of its last review, not "unknown"', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 48, goal: 8, maxCycles: 2 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithBlockers(311, ['correctness']));
        await completeReview(redis, 48, 311);
        await completeFix(redis, 48);
        await completeReview(redis, 48, 312);

        const result = await completeFix(redis, 48);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'cycles_exhausted');
        assert.equal(result.score, 6);
        assert.match(stopNotice(), /Requested goal: 8\/10\. Last score: 6\/10\. Stopped in cycle 2 of 2\./);
        const state = await loadState(redis as never, 'acme', 'web', 48);
        assert.equal(state?.finalScore, 6);
        assert.equal(state?.finalCycle, 2);
    });

    test('the stop notice names the cycle the status line showed while the loop ran', async () => {
        const { ultrafixActiveCycle } = await import('@propr/shared');
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 49, goal: 8, maxCycles: 10 }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithBlockers(321, ['correctness']));
        await completeReview(redis, 49, 321);
        await completeFix(redis, 49);
        const running = await loadState(redis as never, 'acme', 'web', 49);
        // The status line while the second review runs: "Ultrafix cycle 2 of 10".
        assert.equal(ultrafixActiveCycle(running!.cycleCount, running!.maxCycles), 2);

        // That review stops the loop before its fix (the #3588 case, which then said "after 1 cycle").
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithBlockers(322, ['style']));
        await completeReview(redis, 49, 322);

        assert.match(stopNotice(), /Last score: 6\/10\. Stopped in cycle 2 of 10\./);
        const stopped = await loadState(redis as never, 'acme', 'web', 49);
        assert.equal(stopped?.finalCycle, 2);
    });

    test('a loop that ends before any review scored still reports "unknown"', async () => {
        const redis = createMockRedis();
        // Pending reviews: the loop starts with a fix, which stops on a blocker.
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 50, goal: 8, maxCycles: 10 }, true);

        const result = await completeFix(redis, 50, true);

        assert.equal(result.outcome, 'stopped');
        assert.match(stopNotice(), /Last score: unknown\. Stopped in cycle 1 of 10\./);
    });

    /** Run reviews with these scores, completing a fix after every review that schedules one. */
    async function runReviews(redis: ReturnType<typeof createMockRedis>, pullRequestNumber: number, scores: number[]) {
        const results: Awaited<ReturnType<typeof continueUltrafixLoop>>[] = [];
        let fixes = 0;
        for (const [index, score] of scores.entries()) {
            const commentId = pullRequestNumber * 100 + index;
            mockGetPendingReviewState.mock.mockImplementation(async () => ({
                ...reviewWithBlockers(commentId, ['correctness', 'tests']), latestScore: score,
            }));
            const result = await completeReview(redis, pullRequestNumber, commentId);
            results.push(result);
            if (!result.continued || result.nextAction !== 'fix') break;
            if (index < scores.length - 1) {
                await completeFix(redis, pullRequestNumber);
                fixes++;
            }
        }
        return { results, last: results[results.length - 1], fixes };
    }

    test('a loop whose score stops improving ends as stalled after the stall limit, before another fix', async () => {
        const { setUltrafixJournalWriter } = await import('../src/jobs/ultrafixJournal.js');
        const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
        setUltrafixJournalWriter(async event => { events.push(event); });
        try {
            stallLimit = 4;
            const redis = createMockRedis();
            await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 60, goal: 9, maxCycles: 10 }, false);

            const { results, last, fixes } = await runReviews(redis, 60, [4, 5, 6, 5, 6, 6, 6]);

            assert.equal(results.length, 7);
            assert.ok(results.slice(0, 6).every(result => result.continued && result.nextAction === 'fix'));
            assert.equal(fixes, 6);
            assert.equal(last.continued, false);
            assert.equal(last.outcome, 'stalled');
            assert.match(last.reason, /^Review score stopped improving: no improvement for 4 reviews since the best score of 6\/10 \(stall limit 4\)/);
            // The seventh fix was never queued: six fixes after the first six reviews, nothing after the seventh.
            assert.equal(mockQueueAdd.mock.calls.filter(call => call.arguments[1].commandMode === 'fix').length, 6);
            assert.equal(mockEnableAutoMerge.mock.callCount(), 0);

            const state = await loadState(redis as never, 'acme', 'web', 60);
            assert.equal(state?.active, false);
            assert.equal(state?.completionStatus, 'failed');
            assert.equal(state?.stalledReviews, 4);
            assert.deepEqual(state?.scoreHistory?.map(entry => [entry.cycle, entry.score, entry.blockers]),
                [[1, 4, 2], [2, 5, 2], [3, 6, 2], [4, 5, 2], [5, 6, 2], [6, 6, 2], [7, 6, 2]]);

            const notice = stopNotice();
            assert.match(notice, /\| Cycle \| Score \| Blockers \|/);
            assert.match(notice, /\| 3 \| 6\/10 \| 2 \|/);
            assert.match(notice, /\| 7 \| 6\/10 \| 2 \|/);
            assert.match(notice, /has not improved for 4 reviews/);
            assert.match(notice, /converging/);
            assert.match(notice, /`\/scope`/);
            assert.match(notice, /`\/ultrafix`/);

            const ended = events.find(event => event.type === 'ultrafix_ended');
            assert.equal(ended?.payload.outcome, 'stalled');
        } finally {
            setUltrafixJournalWriter();
        }
    });

    test('a loop whose score keeps improving is not stopped by the stall limit', async () => {
        stallLimit = 1;
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 61, goal: 9, maxCycles: 10 }, false);

        const { results, last } = await runReviews(redis, 61, [3, 4, 5, 6, 7, 8]);

        assert.equal(results.length, 6);
        assert.equal(last.continued, true);
        assert.equal(last.nextAction, 'fix');
        const state = await loadState(redis as never, 'acme', 'web', 61);
        assert.equal(state?.stalledReviews, 0);
        assert.equal(state?.scoreHistory?.length, 6);
        stallLimit = 4;
    });

    test('a stall limit of 0 lets a non-improving loop run on as before', async () => {
        stallLimit = 0;
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 62, goal: 9, maxCycles: 10 }, false);

        const { results, last } = await runReviews(redis, 62, [4, 5, 6, 5, 6, 6, 6, 6]);

        assert.equal(results.length, 8);
        assert.equal(last.continued, true);
        assert.equal(last.nextAction, 'fix');
        stallLimit = 4;
    });

    test('a loop state saved before the stall stop continues without error', async () => {
        stallLimit = 4;
        const redis = createMockRedis();
        const legacy = { ...createDefaultState({ owner: 'acme', repo: 'web', pr: 63, goal: 9, maxCycles: 10 }),
            lastAction: 'fix' as const, reviewCount: 3, fixCount: 3, cycleCount: 3, lastReviewScore: 6 };
        await saveState(redis as never, legacy as never);
        assert.equal('scoreHistory' in legacy, false);
        assert.equal('stalledReviews' in legacy, false);

        const { last } = await runReviews(redis, 63, [6]);

        assert.equal(last.continued, true);
        assert.equal(last.nextAction, 'fix');
        const state = await loadState(redis as never, 'acme', 'web', 63);
        assert.deepEqual(state?.scoreHistory, [{ cycle: 4, score: 6, blockers: 2 }]);
        assert.equal(state?.stalledReviews, 0);
    });

    /** A review whose findings carry this evidence, one finding per entry. */
    const reviewWithEvidence = (commentId: number, evidence: string[], score = 6) => {
        const review = reviewWithBlockers(commentId, evidence.map(() => 'correctness'));
        review.latestScore = score;
        review.unprocessedComments[0].actionableFindings.forEach((finding, index) => { finding.evidence = evidence[index]; });
        return review;
    };

    const completeValidation = (
        redis: ReturnType<typeof createMockRedis>,
        pullRequestNumber: number,
        result?: { remaining: number; declined: number },
        declinedFindings: Array<{ findingId: string; commentId: number; reason: string; explanation: string }> = [],
    ) => continueUltrafixLoop({
        owner: 'acme', repo: 'web', pullRequestNumber, completedAction: 'validate',
        ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
        redisClient: redis as never, correlatedLogger: logger as never,
        correlationId: `validate-${pullRequestNumber}`, currentJobId: `completed-validate-${pullRequestNumber}`,
        ...(result && { validationResult: result }),
        ...(declinedFindings.length > 0 && { declinedFindings }),
    });

    const queuedModes = (): string[] => mockQueueAdd.mock.calls.map(call => (call.arguments as unknown[])[1] as { commandMode: string }).map(data => data.commandMode);

    test('validation off: a stalled loop still goes straight from review to fix', async () => {
        stallLimit = 4;
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 70, goal: 9, maxCycles: 10, validation: 'off' }, false);

        const { results } = await runReviews(redis, 70, [6, 6, 6, 6]);

        assert.ok(results.every(result => result.continued && result.nextAction === 'fix'));
        assert.equal((await loadState(redis as never, 'acme', 'web', 70))?.stalledReviews, 3);
        assert.equal(queuedModes().includes('validate'), false);
    });

    test('validation static: a review with a finding lacking executed evidence queues a validation before the fix', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 71, goal: 9, validation: 'static' }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithEvidence(7101, [
            'src/a.ts:1\n1. call it\nexecuted: `npm test` fails with TypeError', 'src/b.ts:2\nstatic trace: the guard is skipped',
        ]));

        const result = await completeReview(redis, 71, 7101);

        assert.equal(result.continued, true);
        assert.equal(result.nextAction, 'validate');
        assert.deepEqual(queuedModes(), ['validate']);
        const data = (mockQueueAdd.mock.calls[0].arguments as unknown[])[1] as { comments: Array<{ body: string }> };
        assert.match(data.comments[0].body, /^\/validate\n/);
    });

    test('validation static: no validation runs when every selected finding was executed', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 72, goal: 9, validation: 'static' }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithEvidence(7201, [
            'executed: `npm test` fails', 'Executed: node repro.js prints the wrong total',
        ]));

        const result = await completeReview(redis, 72, 7201);

        assert.equal(result.nextAction, 'fix');
        assert.deepEqual(queuedModes(), ['fix']);
    });

    test('validation on_stall: no validation below a stall count of 2, then one before each fix', async () => {
        stallLimit = 0;
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 73, goal: 9, maxCycles: 10, validation: 'on_stall' }, false);

        const first = await runReviews(redis, 73, [6, 6]);
        assert.deepEqual(first.results.map(result => result.nextAction), ['fix', 'fix']);
        assert.equal((await loadState(redis as never, 'acme', 'web', 73))?.stalledReviews, 1);
        await completeFix(redis, 73);

        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithEvidence(7399, ['executed: npm test fails']));
        const third = await completeReview(redis, 73, 7399);
        assert.equal((await loadState(redis as never, 'acme', 'web', 73))?.stalledReviews, 2);
        // on_stall validates all selected findings, executed ones included.
        assert.equal(third.nextAction, 'validate');
        assert.deepEqual(queuedModes().slice(-1), ['validate']);
        stallLimit = 4;
    });

    test('a validation is not a cycle: it changes no step count and the fix after it still fits the cycle limit', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 74, goal: 9, maxCycles: 1, validation: 'static' }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithEvidence(7401, ['static trace: x', 'proposed regression: y']));
        assert.equal((await completeReview(redis, 74, 7401)).nextAction, 'validate');
        const before = await loadState(redis as never, 'acme', 'web', 74);

        const result = await completeValidation(redis, 74, { remaining: 1, declined: 1 },
            [{ findingId: 'F1', commentId: 7401, reason: 'not_reproduced', explanation: 'ran node repro.js; total was correct' }]);

        assert.equal(result.continued, true);
        assert.equal(result.nextAction, 'fix');
        const after = await loadState(redis as never, 'acme', 'web', 74);
        assert.deepEqual([after?.reviewCount, after?.fixCount, after?.cycleCount], [before?.reviewCount, before?.fixCount, before?.cycleCount]);
        assert.equal(after?.lastAction, 'validate');
        // Declined exactly like a fix decline, so the next review sees it and the dispute rules apply.
        assert.equal(after?.findingLifecycle?.['7401:F1']?.status, 'declined');
        assert.equal(after?.findingLifecycle?.['7401:F1']?.decline?.reason, 'not_reproduced');
        assert.equal(after?.findingLifecycle?.['7401:F2']?.status, 'open');
    });

    test('when validation declines every selected finding, no fix runs and the next step is a review', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 75, goal: 9, validation: 'static' }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithEvidence(7501, ['static trace: x']));
        await completeReview(redis, 75, 7501);
        mockQueueAdd.mock.resetCalls();
        mockAreAllChecksPassing.mock.mockImplementation(async () => true);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => ({ count: 1, allPassing: true, anyPending: false, anyFailed: false }));

        try {
            const result = await completeValidation(redis, 75, { remaining: 0, declined: 1 },
                [{ findingId: 'F1', commentId: 7501, reason: 'not_reproduced', explanation: 'could not reproduce' }]);

            assert.equal(result.continued, true);
            assert.equal(result.nextAction, 'review');
            assert.deepEqual(queuedModes(), ['review']);
        } finally {
            mockAreAllChecksPassing.mock.mockImplementation(async () => false);
            mockGetCheckRunsStatus.mock.mockImplementation(async () => ({ count: 1, allPassing: false, anyPending: false, anyFailed: true }));
        }
    });

    test('a failed validation run continues with the fix on all selected findings', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 76, goal: 9, validation: 'static' }, false);
        mockGetPendingReviewState.mock.mockImplementation(async () => reviewWithEvidence(7601, ['static trace: x', 'static trace: y']));
        await completeReview(redis, 76, 7601);
        mockQueueAdd.mock.resetCalls();

        const result = await completeValidation(redis, 76);

        assert.equal(result.nextAction, 'fix');
        assert.deepEqual(queuedModes(), ['fix']);
        const state = await loadState(redis as never, 'acme', 'web', 76);
        assert.equal(state?.lastValidation?.failed, true);
        assert.ok(Object.values(state?.findingLifecycle ?? {}).every(finding => finding.status === 'open'));
    });

    test('state lost after record decides reason and outcome from one epoch read', async () => {
        const { getUltrafixStateKey } = await import('../src/jobs/ultrafixOrchestrationService.js');
        const { getUltrafixAutomaticWorkEpochKey } = await import('../src/jobs/ultrafixAutomaticWorkEpoch.js');
        const stateKey = getUltrafixStateKey('acme', 'web', 45);
        const epochKey = getUltrafixAutomaticWorkEpochKey('acme', 'web', 45);

        const run = async (moveEpochAfterLoad: boolean) => {
            const redis = createMockRedis();
            await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 45, goal: 8 }, false);
            let stateReads = 0;
            let epochReadsAfterLoss = 0;
            const originalGet = redis.get.bind(redis);
            redis.get = async (key: string) => {
                if (key === stateKey) {
                    stateReads += 1;
                    // The first read serves continuation's own load; the record
                    // step then finds the state gone (cleared by a concurrent stop).
                    if (stateReads > 1) {
                        if (moveEpochAfterLoad) await redis.set(epochKey, '1');
                        return null;
                    }
                }
                if (key === epochKey && stateReads > 1) epochReadsAfterLoss += 1;
                return originalGet(key);
            };
            const result = await continueUltrafixLoop({
                owner: 'acme',
                repo: 'web',
                pullRequestNumber: 45,
                completedAction: 'review',
                ultrafixMeta: { mode: 'ultrafix', goal: 8, instructions: '' },
                redisClient: redis as never,
                correlatedLogger: logger as never,
                correlationId: 'lost-state-correlation-id',
                currentJobId: 'completed-review-job',
            });
            return { result, epochReadsAfterLoss };
        };

        const lost = await run(false);
        assert.equal(lost.result.continued, false);
        assert.equal(lost.result.reason, 'state_lost_after_record');
        assert.equal(lost.result.outcome, 'failed');
        assert.equal(lost.epochReadsAfterLoss, 1, 'reason and outcome derive from a single epoch read');

        const superseded = await run(true);
        assert.equal(superseded.result.continued, false);
        assert.equal(superseded.result.reason, 'ultrafix_superseded');
        assert.equal(superseded.result.outcome, 'stopped');
        assert.equal(superseded.epochReadsAfterLoss, 1);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });
});


test('reaching the final model keeps the loop running with its current execution', async () => {
    escalationEnabled = true;
    const redis = createMockRedis();
    const { state } = await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 90, goal: 9, maxCycles: 20 }, false);
    state.escalation = {
        models: ['base'], patience: 1, maxReasoningLevels: 0, modelIndex: 0,
        current: { model: 'base', levels: ['low', 'high'], effort: 'low' },
        climbs: 0, bestScore: 8, stalledReviews: 0, exhausted: false,
    };
    await saveState(redis as never, state);
    const before = mockOctokitRequest.mock.callCount();
    const result = await continueUltrafixLoop({
        owner: 'acme', repo: 'web', pullRequestNumber: 90, completedAction: 'review',
        ultrafixMeta: { mode: 'ultrafix', goal: 9, instructions: '' },
        redisClient: redis as never, correlatedLogger: logger as never,
        correlationId: 'exhaustion', currentReviewCommentIds: [101], currentReviewResultCount: 1,
    });
    assert.equal(result.continued, true);
    const saved = await loadState(redis as never, 'acme', 'web', 90);
    assert.equal(saved?.active, true);
    assert.equal(saved?.escalation?.exhausted, false);
    assert.equal(saved?.escalation?.modelIndex, 0);
    assert.deepEqual(saved?.escalation?.current, state.escalation.current);
    const comments = mockOctokitRequest.mock.calls.slice(before).filter(call => call.arguments[0].startsWith('POST'));
    assert.equal(comments.length, 0);
    assert.equal(mockQueueAdd.mock.callCount(), 1);
});

test('a model escalation between non-improving reviews does not reset the stall count', async () => {
    escalationEnabled = true;
    stallLimit = 3;
    try {
        const redis = createMockRedis();
        const { state } = await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 92, goal: 9, maxCycles: 20 }, false);
        state.escalation = {
            models: ['base'], patience: 1, maxReasoningLevels: 2, modelIndex: 0,
            current: { model: 'base', levels: ['low', 'medium', 'high'], effort: 'low' },
            climbs: 0, bestScore: null, stalledReviews: 0, exhausted: false,
        };
        await saveState(redis as never, state);
        const review = (score: number, commentId: number) => {
            mockGetPendingReviewState.mock.mockImplementation(async () => ({
                latestScore: score, reviewStatus: 'valid_with_blockers', hasPendingReview: true, unprocessedComments: [], isPartial: false,
            }));
            return continueUltrafixLoop({
                owner: 'acme', repo: 'web', pullRequestNumber: 92, completedAction: 'review',
                ultrafixMeta: { mode: 'ultrafix', goal: 9, instructions: '' },
                redisClient: redis as never, correlatedLogger: logger as never,
                correlationId: `stall-escalation-${commentId}`, currentReviewCommentIds: [commentId], currentReviewResultCount: 1,
            });
        };
        const fix = () => continueUltrafixLoop({
            owner: 'acme', repo: 'web', pullRequestNumber: 92, completedAction: 'fix',
            ultrafixMeta: { mode: 'ultrafix', goal: 9, instructions: '' },
            redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'stall-escalation-fix',
        });

        assert.equal((await review(6, 1)).nextAction, 'fix');
        await fix();
        assert.equal((await review(5, 2)).nextAction, 'fix');
        const escalated = await loadState(redis as never, 'acme', 'web', 92);
        // Escalation stepped up and reset its own patience; the stall count kept going.
        assert.equal(escalated?.escalation?.climbs, 1);
        assert.equal(escalated?.escalation?.current.effort, 'medium');
        assert.equal(escalated?.escalation?.stalledReviews, 0);
        assert.equal(escalated?.stalledReviews, 1);
        await fix();
        assert.equal((await review(6, 3)).nextAction, 'fix');
        assert.equal((await loadState(redis as never, 'acme', 'web', 92))?.escalation?.climbs, 2);
        await fix();

        const result = await review(5, 4);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'stalled');
        assert.equal((await loadState(redis as never, 'acme', 'web', 92))?.stalledReviews, 3);
    } finally {
        escalationEnabled = false;
        stallLimit = 4;
    }
});

test('disabled escalation leaves persisted review state byte-for-byte unchanged', async () => {
    escalationEnabled = false;
    const redis = createMockRedis();
    const { state } = await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: 91 }, false);
    const before = JSON.stringify(state);
    const { recordUltrafixEscalationReview } = await import('../src/jobs/ultrafixEscalation.js');
    await recordUltrafixEscalationReview(redis as never, state, 6);
    assert.equal(JSON.stringify(await loadState(redis as never, 'acme', 'web', 91)), before);
});

// --- Stranded loop re-arming ---

/** Redis double that executes the epoch, deferred, and claim scripts faithfully. */
const createRearmRedis = createUltrafixRedis;

const greenChecks = async () => ({ count: 1, allPassing: true, anyPending: false, anyFailed: false });

describe('stranded Ultrafix loop re-arming', () => {
    beforeEach(() => {
        mockQueueAdd.mock.resetCalls();
        mockQueueAdd.mock.mockImplementation(async () => ({}));
        mockQueueGetJobs.mock.resetCalls();
        mockQueueGetJobs.mock.mockImplementation(async () => []);
        mockQueueGetJob.mock.resetCalls();
        mockQueueGetJob.mock.mockImplementation(async () => undefined);
        mockOctokitRequest.mock.resetCalls();
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }] } }));
        mockGetCheckRunsStatus.mock.resetCalls();
        mockGetCheckRunsStatus.mock.mockImplementation(greenChecks);
        setCheckRunDeps({
            areAllChecksPassing: mockAreAllChecksPassing,
            getCurrentPRHead: mockGetCurrentPRHead,
            getCheckRunsStatus: mockGetCheckRunsStatus,
        });
    });

    /** Active loop deferred on red CI, then fenced by a CI-failure follow-up. */
    async function strandLoop(pr: number, overrides: Record<string, unknown> = {}) {
        const redis = createRearmRedis();
        await saveState(redis as never, {
            ...createDefaultState({ owner: 'acme', repo: 'web', pr, goal: 8, maxCycles: 5, pauseSeconds: 30 }),
            lastAction: 'fix', reviewCount: 1, fixCount: 1, cycleCount: 1,
            ...overrides,
        });
        await saveDeferredContinuation(redis as never, {
            owner: 'acme', repo: 'web', pr, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: 0,
        });
        await invalidateUltrafixAutomaticWork(redis as never, 'acme', 'web', pr);
        return redis;
    }

    test('a deferred fix authorized on a moved head durably becomes a fresh review under its claim', async () => {
        const redis = createRearmRedis();
        const prId = { owner: 'acme', repo: 'web', pr: 59 };
        await saveState(redis as never, {
            ...createDefaultState({ ...prId, goal: 8, maxCycles: 5, pauseSeconds: 30 }),
            lastAction: 'review', reviewCount: 1, cycleCount: 1,
        });
        await saveDeferredContinuation(redis as never, {
            ...prId, nextAction: 'fix', reviewedHead: 'old-head',
            savedAt: new Date().toISOString(), reason: 'follow_up_jobs_active', workEpoch: 0,
        });
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'new-head' } } }));
        const stale = await resumeDeferredContinuation(prId, redis as never, logger as never);
        assert.equal(stale.nextAction, 'review');
        assert.equal(stale.deferred, true);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const replacement = await loadDeferredContinuation(redis as never, prId.owner, prId.repo, prId.pr);
        assert.equal(replacement?.nextAction, 'review');
        assert.equal(replacement?.reviewedHead, undefined);
        const resumed = await resumeDeferredContinuation(prId, redis as never, logger as never);
        assert.equal(resumed.nextAction, 'review');
        assert.equal(resumed.continued, true);
        assert.equal(mockQueueAdd.mock.calls[0].arguments[1].commandMode, 'review');
    });

    test('stale deferred replacement cannot overwrite a same-epoch successor inserted before its CAS', async () => {
        const redis = createRearmRedis();
        const prId = { owner: 'acme', repo: 'web', pr: 58 };
        await saveState(redis as never, {
            ...createDefaultState({ ...prId, goal: 8, maxCycles: 5, pauseSeconds: 30 }), lastAction: 'review', reviewCount: 1,
        });
        await saveDeferredContinuation(redis as never, {
            ...prId, nextAction: 'fix', reviewedHead: 'old-head', savedAt: new Date().toISOString(), reason: 'older', workEpoch: 0,
        });
        const evaluate = redis.eval.bind(redis);
        redis.eval = async (script, count, ...args) => {
            if (script.includes('-- restore deferred if loop unchanged') && count === 4) {
                redis.store.set(args[2], JSON.stringify({ ...prId, nextAction: 'validate', reviewedHead: 'new-head', workEpoch: 0, reason: 'successor' }));
            }
            return evaluate(script, count, ...args);
        };
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'new-head' } } }));
        await resumeDeferredContinuation(prId, redis as never, logger as never);
        const retained = await loadDeferredContinuation(redis as never, prId.owner, prId.repo, prId.pr);
        assert.equal(retained?.nextAction, 'validate');
        assert.equal(retained?.reason, 'successor');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('exhausted stale deferred terminal CAS also preserves a newer same-epoch successor', async () => {
        const redis = createRearmRedis();
        const prId = { owner: 'acme', repo: 'web', pr: 57 };
        await saveState(redis as never, {
            ...createDefaultState({ ...prId, goal: 8, maxCycles: 1, pauseSeconds: 30 }), lastAction: 'review', reviewCount: 1,
        });
        await saveDeferredContinuation(redis as never, {
            ...prId, nextAction: 'fix', reviewedHead: 'old-head', savedAt: new Date().toISOString(), reason: 'older', workEpoch: 0,
        });
        const evaluate = redis.eval.bind(redis);
        redis.eval = async (script, count, ...args) => {
            if (script.includes('local current_state') && script.includes('#KEYS >= 3') && count === 4) {
                redis.store.set(args[2], JSON.stringify({ ...prId, nextAction: 'validate', reviewedHead: 'new-head', workEpoch: 0, reason: 'successor' }));
            }
            return evaluate(script, count, ...args);
        };
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }], head: { sha: 'new-head' } } }));
        await resumeDeferredContinuation(prId, redis as never, logger as never);
        assert.equal((await loadDeferredContinuation(redis as never, prId.owner, prId.repo, prId.pr))?.reason, 'successor');
        assert.equal((await loadState(redis as never, prId.owner, prId.repo, prId.pr))?.active, true);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('green checks re-arm a loop whose deferred continuation was cleared', async () => {
        const redis = await strandLoop(60);
        assert.equal(await loadDeferredContinuation(redis as never, 'acme', 'web', 60), null);

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 60 }, redis as never, logger as never);

        assert.equal(result.continued, true);
        assert.equal(result.reason, 'stranded_loop_rearmed');
        assert.equal(result.nextAction, 'review');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        const [, data, options] = mockQueueAdd.mock.calls[0].arguments as unknown as [string, any, any];
        assert.equal(data.commandMode, 'review');
        // The fenced epoch was 1; the re-arm reserves its own so later fences supersede it.
        assert.equal(data.ultrafixMeta.workEpoch, 2);
        assert.equal(options.jobId, getUltrafixStepJobId('acme', 'web', 60, { action: 'review', workEpoch: 2, stepNumber: 2 }));
        assert.match(options.jobId, /^pr-comments-batch-acme-web-60-ultrafix-review-2-2-[0-9a-f]{32}$/);
        assert.equal(options.delay, 30_000);
        assert.equal((await loadState(redis as never, 'acme', 'web', 60))?.workEpoch, 2);
        assert.equal(await getUltrafixAutomaticWorkEpoch(redis as never, 'acme', 'web', 60), 2);
    });

    test('a deferred record from a superseded epoch falls back to re-arming', async () => {
        const redis = await strandLoop(61);
        // A stale continuation slipped its old-epoch record back in.
        redis.store.set('ultrafix:deferred:acme:web:61', JSON.stringify({
            owner: 'acme', repo: 'web', pr: 61, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: 0,
        }));

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 61 }, redis as never, logger as never);

        assert.equal(result.reason, 'stranded_loop_rearmed');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('does not re-arm while an Ultrafix job is already queued', async () => {
        const redis = await strandLoop(62);
        mockQueueGetJobs.mock.mockImplementation(async () => [{
            id: 'queued-review',
            data: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: 62, ultrafixMeta: { mode: 'ultrafix' } },
        }]);

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 62 }, redis as never, logger as never);

        assert.equal(result.continued, false);
        assert.match(result.reason, /follow_up_jobs_active/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal((await loadState(redis as never, 'acme', 'web', 62))?.workEpoch, 0, 'epoch is only synced when re-arming');
    });

    test('does not re-arm while head checks are not passing', async () => {
        const redis = await strandLoop(63);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => ({ count: 1, allPassing: false, anyPending: true, anyFailed: false }));

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 63 }, redis as never, logger as never);

        assert.match(result.reason, /checks_not_passing/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a concurrent trigger holding the claim prevents a double re-arm', async () => {
        const redis = await strandLoop(64);
        await acquireResumeClaim(redis as never, { owner: 'acme', repo: 'web', pr: 64 }, 'other-trigger', 60_000);

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 64 }, redis as never, logger as never);

        assert.equal(result.reason, 'resume_in_progress');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('the claim is released so a later trigger can re-evaluate', async () => {
        const redis = await strandLoop(65);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => ({ count: 1, allPassing: false, anyPending: true, anyFailed: false }));
        await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 65 }, redis as never, logger as never);

        mockGetCheckRunsStatus.mock.mockImplementation(greenChecks);
        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 65 }, redis as never, logger as never);

        // The red pass turned the loop into a deferral under the current epoch.
        assert.equal(result.reason, 'deferred_resumed');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('a step that is already pending in the queue is not inserted twice', async () => {
        const redis = await strandLoop(66);
        const remove = mock.fn(async () => undefined);
        mockQueueGetJob.mock.mockImplementation(async () => ({ getState: async () => 'delayed', remove }));

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 66 }, redis as never, logger as never);

        assert.equal(result.reason, 'rearm_duplicate');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(remove.mock.callCount(), 0);
    });

    test('a finished attempt with the same step ID is replaced instead of silently blocking', async () => {
        const redis = await strandLoop(67);
        const remove = mock.fn(async () => undefined);
        mockQueueGetJob.mock.mockImplementation(async () => ({ getState: async () => 'failed', remove }));

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 67 }, redis as never, logger as never);

        assert.equal(result.reason, 'stranded_loop_rearmed');
        assert.equal(remove.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('a step ID whose job vanished (state unknown) does not block the enqueue', async () => {
        const redis = await strandLoop(87);
        const remove = mock.fn(async () => undefined);
        mockQueueGetJob.mock.mockImplementation(async () => ({ getState: async () => 'unknown', remove }));

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 87 }, redis as never, logger as never);

        assert.equal(result.reason, 'stranded_loop_rearmed');
        assert.equal(remove.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('a duplicate-job error from the queue is handled gracefully', async () => {
        const redis = await strandLoop(68);
        mockQueueAdd.mock.mockImplementation(async () => {
            throw Object.assign(new Error('Job pr-comments-batch already exists'), { name: 'JobAlreadyExistsError' });
        });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 68 }, redis as never, logger as never);

        assert.equal(result.reason, 'rearm_duplicate');
    });

    test('exhausted maxCycles completes the loop as failed without a review', async () => {
        const redis = await strandLoop(69, { reviewCount: 5, fixCount: 5, cycleCount: 5 });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 69 }, redis as never, logger as never);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'cycles_exhausted');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const state = await loadState(redis as never, 'acme', 'web', 69);
        assert.equal(state?.active, false);
        assert.equal(state?.completionStatus, 'failed');
    });

    test('a legacy bare score cannot complete the loop as succeeded without a reviewed head', async () => {
        const redis = await strandLoop(70, { finalScore: 9 });
        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 70 }, redis as never, logger as never);
        assert.notEqual(result.outcome, 'goal_reached');
        assert.equal(result.nextAction, 'review');
        assert.equal((await loadState(redis as never, 'acme', 'web', 70))?.active, true);
    });

    test('a removed ultrafix label clears the loop without a review', async () => {
        const redis = await strandLoop(71);
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [] } }));

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 71 }, redis as never, logger as never);

        assert.equal(result.reason, 'label_removed');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(await loadState(redis as never, 'acme', 'web', 71), null);
    });

    test('inactive loops are never resumed and skip GitHub entirely', async () => {
        const redis = await strandLoop(72, { active: false });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 72 }, redis as never, logger as never);

        assert.equal(result.reason, 'no_deferred_continuation');
        assert.equal(mockOctokitRequest.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a trigger arriving while a deferred fix is resumed cannot re-arm a conflicting review', async () => {
        const redis = createRearmRedis();
        await saveState(redis as never, {
            ...createDefaultState({ owner: 'acme', repo: 'web', pr: 73, goal: 8, maxCycles: 5, pauseSeconds: 30 }),
            lastAction: 'review', reviewCount: 1, fixCount: 0, cycleCount: 0,
        });
        await saveDeferredContinuation(redis as never, {
            owner: 'acme', repo: 'web', pr: 73, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'pending_comments', workEpoch: 0,
        });
        // Hold trigger A inside its pending-comments read, after it claimed the record.
        let releasePendingRead!: () => void;
        const pendingRead = new Promise<void>(resolve => { releasePendingRead = resolve; });
        let signalReading!: () => void;
        const reading = new Promise<void>(resolve => { signalReading = resolve; });
        redis.llen = async (_key: string) => { signalReading(); await pendingRead; return 0; };

        // The queue reflects enqueued steps, as BullMQ does.
        const queued: unknown[] = [];
        mockQueueAdd.mock.mockImplementation(async (_name: string, data: Record<string, unknown>) => { queued.push({ id: 'queued', data }); return {}; });
        mockQueueGetJobs.mock.mockImplementation(async () => queued);

        const first = resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 73 }, redis as never, logger as never);
        await reading;
        assert.equal(await loadDeferredContinuation(redis as never, 'acme', 'web', 73), null, 'A already claimed the record');
        redis.llen = async (_key: string) => 0;

        const second = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 73 }, redis as never, logger as never);
        assert.equal(second.reason, 'resume_in_progress');
        assert.equal(mockQueueAdd.mock.callCount(), 0);

        releasePendingRead();
        const result = await first;
        assert.equal(result.reason, 'deferred_resumed');
        assert.equal(result.nextAction, 'fix');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        const [, data] = mockQueueAdd.mock.calls[0].arguments as unknown as [string, any];
        assert.equal(data.commandMode, 'fix');

        // Once A finishes, the claim is free again for later triggers.
        const third = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 73 }, redis as never, logger as never);
        assert.notEqual(third.reason, 'resume_in_progress');
    });

    test('a stale exhausted snapshot cannot finish a newer loop that started meanwhile', async () => {
        const redis = await strandLoop(74, { reviewCount: 5, fixCount: 5, cycleCount: 5 });
        const epochKey = 'ultrafix:automatic-work-epoch:acme:web:74';
        const get = redis.get.bind(redis);
        let started = false;
        redis.get = async (key: string) => {
            if (key === epochKey && !started) {
                // A new /ultrafix startup lands between the snapshot and the epoch read.
                started = true;
                const workEpoch = await invalidateUltrafixAutomaticWork(redis as never, 'acme', 'web', 74);
                await saveState(redis as never, {
                    ...createDefaultState({ owner: 'acme', repo: 'web', pr: 74, goal: 9, maxCycles: 5, pauseSeconds: 30 }),
                    workEpoch,
                });
                mockQueueGetJobs.mock.mockImplementation(async () => [{
                    id: 'startup-review',
                    data: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: 74, ultrafixMeta: { mode: 'ultrafix' } },
                }]);
            }
            return get(key);
        };

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 74 }, redis as never, logger as never);

        // The newer loop owns the current epoch: it is left to its own step.
        assert.match(result.reason, /rearm_not_ready: .*follow_up_jobs_active|loop_owned_by_current_epoch/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const state = await loadState(redis as never, 'acme', 'web', 74);
        assert.equal(state?.active, true);
        assert.equal(state?.workEpoch, 2);
        assert.equal(state?.reviewCount, 0);
        assert.equal(state?.goal, 9);
        assert.equal(state?.completionStatus, null);
        const posts = mockOctokitRequest.mock.calls.filter(call => String(call.arguments[0]).startsWith('POST'));
        assert.equal(posts.length, 0, 'no stopped-loop comment for the newer loop');
    });

    test('a startup that lands while the re-arm reserves its epoch is not fenced on re-evaluation', async () => {
        const redis = await strandLoop(76);
        const evaluate = redis.eval.bind(redis);
        let started = false;
        redis.eval = async (script: string, keyCount: number, ...args: string[]) => {
            if (script.includes('-- reserve epoch and replace state') && !started) {
                // A new /ultrafix startup commits its state under the label lease
                // and has not queued its initial job yet.
                started = true;
                const workEpoch = await invalidateUltrafixAutomaticWork(redis as never, 'acme', 'web', 76);
                await saveState(redis as never, {
                    ...createDefaultState({ owner: 'acme', repo: 'web', pr: 76, goal: 9, maxCycles: 5, pauseSeconds: 30 }),
                    workEpoch,
                });
            }
            return evaluate(script, keyCount, ...args);
        };

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 76 }, redis as never, logger as never);

        assert.ok(started);
        assert.equal(result.reason, 'loop_owned_by_current_epoch');
        assert.equal(mockQueueAdd.mock.callCount(), 0, 'no re-armed review replaces the startup step');
        const state = await loadState(redis as never, 'acme', 'web', 76);
        assert.equal(state?.workEpoch, await getUltrafixAutomaticWorkEpoch(redis as never, 'acme', 'web', 76), 'the startup epoch is untouched');
        assert.equal(state?.goal, 9);
        assert.equal(await loadRearmRetry(redis as never, 'acme', 'web', 76), null, "the re-arm's own handoff obligation is released");
    });

    test('a loop stopped during the readiness check is not overwritten or re-armed', async () => {
        const redis = await strandLoop(75);
        redis.llen = async (_key: string) => {
            const current = await loadState(redis as never, 'acme', 'web', 75);
            await saveState(redis as never, { ...current!, active: false });
            return 0;
        };

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 75 }, redis as never, logger as never);

        assert.equal(result.reason, 'no_active_loop');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const state = await loadState(redis as never, 'acme', 'web', 75);
        assert.equal(state?.active, false);
        assert.equal(state?.workEpoch, 0);
    });

    test('a permitted final fix still queued is not cut off by a cycles-exhausted recovery', async () => {
        // Fifth review found issues; the normal continuation queued the fifth fix with a delay.
        const redis = await strandLoop(77, { lastAction: 'review', reviewCount: 5, fixCount: 4, cycleCount: 4 });
        mockQueueGetJobs.mock.mockImplementation(async () => [{
            id: 'delayed-final-fix',
            data: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: 77, ultrafixMeta: { mode: 'ultrafix' } },
        }]);

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 77 }, redis as never, logger as never);

        assert.equal(result.continued, false);
        assert.match(result.reason, /rearm_not_ready: .*follow_up_jobs_active/);
        assert.equal(result.outcome, undefined);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const state = await loadState(redis as never, 'acme', 'web', 77);
        assert.equal(state?.active, true);
        assert.equal(state?.completionStatus, null);
        assert.equal(state?.workEpoch, 0, 'ownership is left with the queued fix');
        const posts = mockOctokitRequest.mock.calls.filter(call => String(call.arguments[0]).startsWith('POST'));
        assert.equal(posts.length, 0, 'no cycles-exhausted comment');
    });

    test('pending batched comments also hold back a terminal recovery', async () => {
        const redis = await strandLoop(78, { finalScore: 9 });
        redis.llen = async (_key: string) => 1;

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 78 }, redis as never, logger as never);

        assert.match(result.reason, /rearm_not_ready: .*pending_comments_exist/);
        assert.equal((await loadState(redis as never, 'acme', 'web', 78))?.active, true);
    });

    test('an unreadable queue fails closed instead of finishing the loop', async () => {
        const redis = await strandLoop(79, { reviewCount: 5, fixCount: 5, cycleCount: 5 });
        mockQueueGetJobs.mock.mockImplementation(async () => { throw new Error('queue unavailable'); });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 79 }, redis as never, logger as never);

        assert.match(result.reason, /rearm_not_ready: .*follow_up_jobs_unknown/);
        assert.equal((await loadState(redis as never, 'acme', 'web', 79))?.active, true);
    });

    test('a removed label does not clear a loop whose step is still queued', async () => {
        const redis = await strandLoop(80);
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [] } }));
        mockQueueGetJobs.mock.mockImplementation(async () => [{
            id: 'running-fix',
            data: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: 80, ultrafixMeta: { mode: 'ultrafix' } },
        }]);

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 80 }, redis as never, logger as never);

        assert.match(result.reason, /follow_up_jobs_active/);
        assert.notEqual(await loadState(redis as never, 'acme', 'web', 80), null);
    });

    test('a deferred resume whose claim expired mid-readiness does not enqueue', async () => {
        const redis = createRearmRedis();
        await saveState(redis as never, {
            ...createDefaultState({ owner: 'acme', repo: 'web', pr: 81, goal: 8, maxCycles: 5, pauseSeconds: 30 }),
            lastAction: 'review', reviewCount: 1, fixCount: 0, cycleCount: 0,
        });
        await saveDeferredContinuation(redis as never, {
            owner: 'acme', repo: 'web', pr: 81, nextAction: 'fix',
            savedAt: new Date().toISOString(), reason: 'pending_comments', workEpoch: 0,
        });
        // A stalls in its pending-comments read; its claim expires and trigger B takes it.
        redis.llen = async (_key: string) => {
            redis.store.set('ultrafix:resume-claim:acme:web:81', 'trigger-b');
            return 0;
        };

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 81 }, redis as never, logger as never);

        assert.equal(result.continued, false);
        assert.equal(result.reason, 'resume_claim_lost');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(redis.store.get('ultrafix:resume-claim:acme:web:81'), 'trigger-b', "B's claim is left intact");
    });

    test('a deferred resume that lost its claim puts the claimed step back', async () => {
        const redis = createRearmRedis();
        await saveState(redis as never, {
            ...createDefaultState({ owner: 'acme', repo: 'web', pr: 82, goal: 8, maxCycles: 5, pauseSeconds: 30 }),
            lastAction: 'fix', reviewCount: 1, fixCount: 1, cycleCount: 1,
        });
        await saveDeferredContinuation(redis as never, {
            owner: 'acme', repo: 'web', pr: 82, nextAction: 'review',
            savedAt: new Date().toISOString(), reason: 'checks_not_passing', workEpoch: 0,
        });
        mockGetCheckRunsStatus.mock.mockImplementation(async () => {
            redis.store.set('ultrafix:resume-claim:acme:web:82', 'trigger-b');
            return { count: 1, allPassing: false, anyPending: true, anyFailed: false };
        });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 82 }, redis as never, logger as never);

        assert.equal(result.reason, 'resume_claim_lost');
        // Epoch-fenced: a taker that re-arms reserves a newer epoch, which drops it.
        const restored = await loadDeferredContinuation(redis as never, 'acme', 'web', 82);
        assert.equal(restored?.nextAction, 'review');
        assert.equal(restored?.workEpoch, 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a re-arm whose claim expired mid-readiness neither takes ownership nor enqueues', async () => {
        const redis = await strandLoop(83);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => {
            redis.store.set('ultrafix:resume-claim:acme:web:83', 'trigger-b');
            return greenChecks();
        });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 83 }, redis as never, logger as never);

        assert.equal(result.reason, 'resume_claim_lost');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal((await loadState(redis as never, 'acme', 'web', 83))?.workEpoch, 0);
    });

    test('a terminal recovery whose claim expired does not finish the loop', async () => {
        const redis = await strandLoop(84, { reviewCount: 5, fixCount: 5, cycleCount: 5 });
        mockOctokitRequest.mock.mockImplementation(async () => {
            redis.store.set('ultrafix:resume-claim:acme:web:84', 'trigger-b');
            return { data: { labels: [{ name: 'ultrafix' }] } };
        });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 84 }, redis as never, logger as never);

        assert.equal(result.reason, 'resume_claim_lost');
        const state = await loadState(redis as never, 'acme', 'web', 84);
        assert.equal(state?.active, true);
        assert.equal(state?.workEpoch, 0);
    });

    test('a loop deleted during the label check is not resurrected', async () => {
        const redis = await strandLoop(76);
        mockOctokitRequest.mock.mockImplementation(async () => {
            redis.store.delete('ultrafix:state:acme:web:76');
            return { data: { labels: [{ name: 'ultrafix' }] } };
        });

        const result = await resumeDeferredContinuation({ owner: 'acme', repo: 'web', pr: 76 }, redis as never, logger as never);

        assert.equal(result.reason, 'no_active_loop');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(await loadState(redis as never, 'acme', 'web', 76), null);
    });
});
