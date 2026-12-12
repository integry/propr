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
const mockOctokitRequest = mock.fn(async () => ({
    data: { labels: [{ name: 'ultrafix' }] },
}));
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

// Epic finalization has its own tests (test/epicPrFinalization.test.ts).
await mock.module('../src/jobs/epicPrFinalization.js', { namedExports: { finalizeEpicPullRequest: async () => null } });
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
        loadUltrafixStallLimit: async () => 4,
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
        // Publication recovery and the fix job helpers it continues the loop through.
        TaskStates: { PROCESSING: 'processing', COMPLETED: 'completed', FAILED: 'failed', CANCELLED: 'cancelled' },
        ensureGitRepository: async () => undefined,
        issueQueue: {},
        // Loaded with the decline reader (the `/fix` command parser), never called by the loop.
        buildCommandMeta: () => ({}),
        parseSlashCommand: () => null,
    },
});

/**
 * Publication recovery: a saved completion whose post-execution step returns the
 * fix's accepted declines. Git, GitHub and the database are not involved.
 */
let recoveredCompletion: Record<string, unknown> | undefined;
let recoveredDeclines: Array<{ findingId: string; commentId: number; reason: string; explanation: string }> = [];
let recoveredUnresolved: Array<{ findingId: string; commentId: number }> = [];
await mock.module('../src/jobs/prContinuation.js', {
    namedExports: {
        findPRContinuation: async () => ({ publication_completion: JSON.stringify(recoveredCompletion) }),
        savePublicationCheckpoint: async () => undefined,
    },
});
await mock.module('../src/jobs/prPublication.js', {
    namedExports: {
        PullRequestPublication: class {
            continuation: unknown;
            get pendingCompletion() { return recoveredCompletion; }
            async reconcilePublication() {}
            async announce() {}
            async finishCompletion() {}
        },
    },
});
await mock.module('../src/jobs/prCommentPostExecution.js', {
    namedExports: {
        handlePostExecution: async () => ({
            commitHash: undefined, partial: false, declinedFindings: recoveredDeclines,
            ...(recoveredUnresolved.length > 0 && { unresolvedFindings: recoveredUnresolved }),
        }),
    },
});
await mock.module('../src/jobs/prContinuationReview.js', { namedExports: { stopOriginalPRReviewCycle: async () => false } });
await mock.module('../src/jobs/prPendingComments.js', { namedExports: { restorePendingComments: async () => undefined } });
await mock.module('../src/jobs/prCommentCollisionRecovery.js', { namedExports: { createPRCommentTaskStateIfMissing: async () => undefined } });
await mock.module('../src/jobs/ultrafixContinuationMeta.js', {
    namedExports: {
        buildUltrafixHistoryMeta: () => ({}), buildContinuationMeta: () => ({}), patchUltrafixContinuationMeta: async () => undefined,
    },
});

await mock.module('../src/github/autoMergeOperations.js', {
    namedExports: {
        enableAutoMerge: mockEnableAutoMerge,
    },
});

/** The PR's comments the loop reads after a review; a manual `/fix` summary goes here. */
let prComments: unknown[] = [];
await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: {
        fetchAllComments: mock.fn(async () => prComments),
    },
});

await mock.module('../src/jobs/reviewCommentGatherer.js', {
    namedExports: {
        getPendingReviewState: mockGetPendingReviewState,
        // Loaded with the decline reader, never called by the loop.
        formatActionableFindings: () => '',
        gatherUnprocessedReviewComments: async () => [],
    },
});

const {
    continueUltrafixLoop,
    resumeDeferredContinuation,
    setCheckRunDeps,
} = await import('../src/jobs/ultrafixLoopContinuation.js');
const { recoverPendingPublication } = await import('../src/jobs/prPublicationRecovery.js');
const { acquireResumeClaim } = await import('../src/jobs/ultrafixResumeClaim.js');
const { enqueueNextStep, getUltrafixStepJobId } = await import('../src/jobs/ultrafixLoopContinuationHelpers.js');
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
    markFindingsSelected,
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


/**
 * Declined findings in the Ultrafix loop: a fix cycle that declines findings is
 * followed by a review; a finding raised again must be implemented; a finding
 * raised a third time ends the loop with `findings_disputed`.
 */
type Finding = { id: string; title: string; reraises?: string };

const review = (commentId: number, findings: Finding[], score = 6) => ({
    latestScore: score,
    reviewStatus: findings.length > 0 ? 'valid_with_blockers' as const : 'valid_clean' as const,
    hasPendingReview: findings.length > 0,
    isPartial: false,
    unprocessedComments: findings.length === 0 ? [] : [{
        id: commentId, body: '', author: 'propr-bot', created_at: new Date().toISOString(), suggestions: [],
        score, reviewStatus: 'valid_with_blockers' as const, isPartial: false,
        actionableFindings: findings.map(finding => ({
            ...finding, category: 'correctness', violatedRequirement: `Requirement of ${finding.title}`, evidence: 'src/a.ts:1',
            introducedByPR: true as const, introducedByPRExplanation: 'Added here', requiredForMerge: true as const, minimumCorrection: 'Fix it',
        })),
    }],
});

const PR = 60;
const meta = { mode: 'ultrafix' as const, goal: 8, instructions: '' };
const base = (redis: ReturnType<typeof createMockRedis>, pullRequestNumber: number) => ({
    owner: 'acme', repo: 'web', pullRequestNumber, ultrafixMeta: meta,
    redisClient: redis as never, correlatedLogger: logger as never, correlationId: 'declines',
});

async function completeReview(redis: ReturnType<typeof createMockRedis>, pr: number, commentId: number, findings: Finding[], score = 6) {
    mockGetPendingReviewState.mock.mockImplementation(async () => review(commentId, findings, score) as never);
    return continueUltrafixLoop({ ...base(redis, pr), completedAction: 'review', currentJobId: `review-${commentId}`,
        currentReviewCommentIds: [commentId], currentReviewResultCount: 1 });
}

/** The fix job: it marks every blocker of the review selected, then finishes with the given declines. */
async function completeFix(
    redis: ReturnType<typeof createMockRedis>, pr: number, commentId: number, findings: Finding[],
    declined: Array<{ findingId: string; reason: string; explanation: string }> = [],
    unresolved: string[] = [],
) {
    await markFindingsSelected(redis as never, { owner: 'acme', repo: 'web', pr,
        findings: findings.map(finding => ({ id: finding.id, sourceCommentId: commentId, title: finding.title })) });
    return continueUltrafixLoop({ ...base(redis, pr), completedAction: 'fix', currentJobId: `fix-${commentId}`,
        ...(declined.length > 0 && { declinedFindings: declined.map(decline => ({ ...decline, commentId })) }),
        ...(unresolved.length > 0 && { unresolvedFindings: unresolved.map(findingId => ({ findingId, commentId })) }) });
}

const lastQueued = () => mockQueueAdd.mock.calls.at(-1)?.arguments[1] as Record<string, unknown> | undefined;
const stopComment = () => mockOctokitRequest.mock.calls
    .map(call => (call.arguments as unknown[])[1] as { body?: string } | undefined)
    .find(request => request?.body?.includes('Ultrafix stopped before reaching its goal'))?.body;

const FIRST: Finding[] = [{ id: 'F1', title: 'Retry the upload' }, { id: 'F2', title: 'Cap the cache' }];
const DECLINE_ALL = [
    { findingId: 'F1', reason: 'immaterial', explanation: 'Uploads are retried by the client already.' },
    { findingId: 'F2', reason: 'contradicts_decision', explanation: 'The issue says the cache is unbounded.\nSee the scope note.' },
];

describe('Ultrafix loop with declined findings', () => {
    beforeEach(() => {
        prComments = [];
        mockQueueAdd.mock.resetCalls();
        mockOctokitRequest.mock.resetCalls();
        mockOctokitRequest.mock.mockImplementation(async () => ({ data: { labels: [{ name: 'ultrafix' }] } }) as never);
        mockEnableAutoMerge.mock.resetCalls();
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => null);
        mockGetCheckRunsStatus.mock.mockImplementation(async () => ({ count: 1, allPassing: true, anyPending: false, anyFailed: false }));
        setCheckRunDeps({
            areAllChecksPassing: mockAreAllChecksPassing,
            getCurrentPRHead: mockGetCurrentPRHead,
            getCheckRunsStatus: mockGetCheckRunsStatus,
        });
    });

    test('a fix cycle that declines every finding and commits nothing is followed by a review cycle', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR, goal: 8 }, false);
        assert.equal((await completeReview(redis, PR, 101, FIRST)).nextAction, 'fix');
        assert.equal('ultrafixMustImplementFindings' in lastQueued()!, false, 'nothing was declined yet');

        const result = await completeFix(redis, PR, 101, FIRST, DECLINE_ALL);

        assert.equal(result.continued, true);
        assert.equal(result.nextAction, 'review');
        assert.equal(lastQueued()?.commandMode, 'review');
        const state = await loadState(redis as never, 'acme', 'web', PR);
        assert.equal(state?.active, true);
        assert.deepEqual(Object.values(state!.findingLifecycle!).map(finding => [finding.id, finding.status]), [['F1', 'declined'], ['F2', 'declined']]);
        assert.deepEqual(state!.findingLifecycle!['101:F2'].decline,
            { reason: 'contradicts_decision', explanation: 'The issue says the cache is unbounded. See the scope note.' });
    });

    test('a review with no blockers after declines were accepted ends the loop as a clean review does', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR + 1, goal: 8 }, false);
        await completeReview(redis, PR + 1, 111, FIRST);
        await completeFix(redis, PR + 1, 111, FIRST, DECLINE_ALL);

        const result = await completeReview(redis, PR + 1, 112, [], 9);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'goal_reached');
        assert.equal((await loadState(redis as never, 'acme', 'web', PR + 1)), null, 'a succeeded loop clears its state');
        assert.equal(stopComment(), undefined);
    });

    test('a finding raised again after a decline must be implemented by the next fix, and fixing it continues the loop', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR + 2, goal: 8 }, false);
        await completeReview(redis, PR + 2, 121, FIRST);
        await completeFix(redis, PR + 2, 121, FIRST, DECLINE_ALL);

        const second: Finding[] = [{ id: 'F1', title: 'Cap the cache, it grows per request', reraises: 'F2' }];
        const reraised = await completeReview(redis, PR + 2, 122, second);

        assert.equal(reraised.nextAction, 'fix');
        assert.deepEqual(lastQueued()?.ultrafixMustImplementFindings, [{ sourceCommentId: 122, id: 'F1' }]);
        let state = await loadState(redis as never, 'acme', 'web', PR + 2);
        assert.equal(state!.findingLifecycle!['122:F1'].reraisesKey, '121:F2');
        assert.equal(state!.findingLifecycle!['122:F1'].reraiseCount, 1);
        assert.equal(state!.findingLifecycle!['121:F1'].status, 'declined', 'the accepted decline stays declined');

        assert.equal((await completeFix(redis, PR + 2, 122, second)).nextAction, 'review');
        state = await loadState(redis as never, 'acme', 'web', PR + 2);
        assert.equal(state!.findingLifecycle!['122:F1'].status, 'addressed');

        const fixed = await completeReview(redis, PR + 2, 123, [], 9);
        assert.equal(fixed.outcome, 'goal_reached');
    });

    test('a finding raised a third time ends the loop with findings_disputed and names both positions', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR + 3, goal: 8 }, false);
        await completeReview(redis, PR + 3, 131, FIRST);
        await completeFix(redis, PR + 3, 131, FIRST, DECLINE_ALL);
        const second: Finding[] = [{ id: 'F1', title: 'Cap the cache, it grows per request', reraises: 'F2' }];
        await completeReview(redis, PR + 3, 132, second);
        // The fix may not decline it again; its decline line is ignored, so it counts as addressed.
        await completeFix(redis, PR + 3, 132, second);
        const queuedBefore = mockQueueAdd.mock.callCount();

        const third: Finding[] = [{ id: 'F4', title: 'The cache still has no cap', reraises: 'F2' }];
        const result = await completeReview(redis, PR + 3, 133, third);

        assert.equal(result.continued, false);
        assert.equal(result.outcome, 'findings_disputed');
        assert.match(result.reason, /^Findings stayed disputed after a decline: F4/);
        assert.equal(mockQueueAdd.mock.callCount(), queuedBefore, 'no further fix is scheduled');
        assert.equal(mockEnableAutoMerge.mock.callCount(), 0);
        const state = await loadState(redis as never, 'acme', 'web', PR + 3);
        assert.equal(state?.active, false);
        assert.equal(state?.completionStatus, 'failed', 'not succeeded, so never eligible for auto-merge');
        const body = stopComment() ?? '';
        assert.match(body, /- \*\*F4\*\* \(declined as F2\): The cache still has no cap/);
        assert.match(body, /^  - Implementer: `contradicts_decision`: The issue says the cache is unbounded\. See the scope note\.$/m);
        assert.match(body, /^  - Reviewer: The cache still has no cap: Requirement of The cache still has no cap$/m);
        assert.match(body, /A person must decide: fix it \(for example with `\/fix F4`\), or record the decision with `\/scope`/);
    });

    test('a declining fix completed by publication recovery keeps its declines, and a third raise reports both positions', async () => {
        const redis = createMockRedis();
        const pr = PR + 7;
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);
        await completeReview(redis, pr, 171, FIRST);
        await markFindingsSelected(redis as never, { owner: 'acme', repo: 'web', pr,
            findings: FIRST.map(finding => ({ id: finding.id, sourceCommentId: 171, title: finding.title })) });
        // The fix ran and declined both findings, but its publication was left for recovery.
        recoveredDeclines = DECLINE_ALL.map(decline => ({ ...decline, commentId: 171 }));
        recoveredCompletion = {
            taskId: 'fix-171', instructionCommentIds: [], claudeResult: { success: true },
            jobData: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: pr, commandMode: 'fix', correlationId: 'declines', ultrafixMeta: meta },
            authorsText: '', unprocessedComments: [], startingWorkComment: null, unprocessedReviewComments: [], taskUrl: '',
        };
        const stateManager = { getTaskState: async () => ({ state: 'processing' }), updateTaskState: async () => undefined };

        await recoverPendingPublication({
            job: { id: 'request-172', data: {} } as never, llm: null, taskId: 'request-172', stateManager: stateManager as never,
            state: { octokit: {} } as never, lockKey: 'lock', lockToken: 'token',
            context: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: pr, correlationId: 'declines',
                correlatedLogger: logger, commentsToProcess: [] } as never,
        }, redis as never);

        let state = await loadState(redis as never, 'acme', 'web', pr);
        assert.deepEqual(Object.values(state!.findingLifecycle!).map(finding => [finding.id, finding.status]), [['F1', 'declined'], ['F2', 'declined']]);
        assert.deepEqual(state!.findingLifecycle!['171:F2'].decline,
            { reason: 'contradicts_decision', explanation: 'The issue says the cache is unbounded. See the scope note.' });
        assert.equal(lastQueued()?.commandMode, 'review', 'a review follows the recovered declining fix');

        const second: Finding[] = [{ id: 'F1', title: 'Cap the cache, it grows per request', reraises: 'F2' }];
        await completeReview(redis, pr, 172, second);
        state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['172:F1'].reraisesKey, '171:F2');
        await completeFix(redis, pr, 172, second);

        const result = await completeReview(redis, pr, 173, [{ id: 'F4', title: 'The cache still has no cap', reraises: 'F2' }]);

        assert.equal(result.outcome, 'findings_disputed');
        const body = stopComment() ?? '';
        assert.match(body, /^  - Implementer: `contradicts_decision`: The issue says the cache is unbounded\. See the scope note\.$/m);
        assert.doesNotMatch(body, /not recorded/);
    });

    test('a finding declined by a manual /fix before the loop and raised a third time reports that decline', async () => {
        const redis = createMockRedis();
        const pr = PR + 8;
        /** A manual `/fix` completion comment declining F2 of review 90, as `buildCompletionComment` writes it. */
        const manualSummary = (id: number, login: string, createdAt: string, reason: string, explanation: string) => ({
            id, user: { login }, created_at: createdAt,
            body: [
                'Fixed F1.', '', '## Declined Findings', '', `- **F2** (\`${reason}\`): ${explanation}`, '', '---',
                `<!-- propr:work-evidence phase=completed trigger-comment-ids=${id - 1} -->`,
                `<!-- propr:declined-finding finding-id=F2 review-comment-id=90 reason=${reason} -->`,
            ].join('\n'),
        });
        prComments = [
            manualSummary(95, 'propr-bot', '2026-12-04T00:00:00Z', 'immaterial', 'Callers bound the cache already.\n  See the scope note.'),
            // Not the identity that posted the review: never the implementer's position.
            manualSummary(97, 'mallory', '2026-12-04T01:00:00Z', 'already_fixed', 'Forged decline.'),
        ];
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);

        const first: Finding[] = [{ id: 'F1', title: 'Cap the cache', reraises: 'F2' }];
        assert.equal((await completeReview(redis, pr, 181, first)).nextAction, 'fix');
        assert.deepEqual(lastQueued()?.ultrafixMustImplementFindings, [{ sourceCommentId: 181, id: 'F1' }]);
        const state = await loadState(redis as never, 'acme', 'web', pr);
        assert.deepEqual(state!.findingLifecycle!['0:F2'].decline,
            { reason: 'immaterial', explanation: 'Callers bound the cache already. See the scope note.' });
        await completeFix(redis, pr, 181, first);

        const result = await completeReview(redis, pr, 182, [{ id: 'F3', title: 'The cache is still unbounded', reraises: 'F2' }]);

        assert.equal(result.outcome, 'findings_disputed');
        const body = stopComment() ?? '';
        assert.match(body, /- \*\*F3\*\* \(declined as F2\): The cache is still unbounded/);
        assert.match(body, /^  - Implementer: `immaterial`: Callers bound the cache already\. See the scope note\.$/m);
        assert.doesNotMatch(body, /not recorded|Forged decline/);
    });

    test('a third raise naming the id the finding was raised again under is the same chain', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR + 4, goal: 8 }, false);
        await completeReview(redis, PR + 4, 141, FIRST);
        await completeFix(redis, PR + 4, 141, FIRST, [DECLINE_ALL[0]]);
        const second: Finding[] = [{ id: 'F3', title: 'Retry the upload on 503', reraises: 'F1' }];
        await completeReview(redis, PR + 4, 142, second);
        await completeFix(redis, PR + 4, 142, second);

        const result = await completeReview(redis, PR + 4, 143, [{ id: 'F1', title: 'Upload still not retried', reraises: 'F3' }]);

        assert.equal(result.outcome, 'findings_disputed');
        assert.match(stopComment() ?? '', /Implementer: `immaterial`: Uploads are retried by the client already\./);
    });

    test('a fix step is not queued without its must-implement findings when the loop state cannot be read', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR + 6, goal: 8 }, false);
        await completeReview(redis, PR + 6, 161, FIRST);
        await completeFix(redis, PR + 6, 161, FIRST, DECLINE_ALL);
        await completeReview(redis, PR + 6, 162, [{ id: 'F1', title: 'Cap the cache, it grows per request', reraises: 'F2' }]);
        assert.deepEqual(lastQueued()?.ultrafixMustImplementFindings, [{ sourceCommentId: 162, id: 'F1' }]);
        const queuedBefore = mockQueueAdd.mock.callCount();

        const failing = { ...redis, get: async () => { throw new Error('Connection is closed.'); } };
        await assert.rejects(
            enqueueNextStep({ ...base(failing as never, PR + 6), completedAction: 'review' }, 'fix', 60_000, 3),
            /Connection is closed/,
        );

        assert.equal(mockQueueAdd.mock.callCount(), queuedBefore, 'no unconstrained fix job is queued');
    });

    test('a finding re-raised after unsuccessful fixes without any decline is never must-implement or disputed', async () => {
        const redis = createMockRedis();
        const pr = PR + 20;
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);
        await completeReview(redis, pr, 201, FIRST);
        // Each fix reports every finding addressed; each review finds F2's defect still present.
        await completeFix(redis, pr, 201, FIRST);

        const second: Finding[] = [{ id: 'F1', title: 'The cache is still unbounded', reraises: 'F2' }];
        assert.equal((await completeReview(redis, pr, 202, second)).nextAction, 'fix');
        assert.equal('ultrafixMustImplementFindings' in lastQueued()!, false, 'nothing was declined, so nothing is must-implement');
        let state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['202:F1'].reraisesKey, '201:F2', 'the re-raise is linked to the addressed finding');
        assert.equal(state!.findingLifecycle!['201:F2'].status, 'resolved', 'the chain root was never declined');
        assert.equal(Object.keys(state!.findingLifecycle!).some(key => key.startsWith('0:')), false, 'no synthetic declined root');
        await completeFix(redis, pr, 202, second);

        const third: Finding[] = [{ id: 'F4', title: 'The cache has no cap yet', reraises: 'F1' }];
        const afterThird = await completeReview(redis, pr, 203, third);
        assert.notEqual(afterThird.outcome, 'findings_disputed');
        assert.equal(afterThird.nextAction, 'fix');
        state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['203:F4'].reraisesKey, '201:F2');
        assert.equal(state!.findingLifecycle!['203:F4'].reraiseCount, 2);
        assert.equal('ultrafixMustImplementFindings' in lastQueued()!, false);
        await completeFix(redis, pr, 203, third);

        const fourth = await completeReview(redis, pr, 204, [{ id: 'F2', title: 'Still no cap', reraises: 'F4' }]);
        assert.notEqual(fourth.outcome, 'findings_disputed');
        assert.equal(fourth.nextAction, 'fix');
        assert.equal(stopComment(), undefined);
    });

    test('a re-raise this loop never saw and no decline names starts a chain without decline provenance', async () => {
        const redis = createMockRedis();
        const pr = PR + 21;
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);
        // F7 was addressed by a manual `/fix` before the loop; no completion comment declined it.
        const first: Finding[] = [{ id: 'F1', title: 'Cap the cache', reraises: 'F7' }];
        await completeReview(redis, pr, 211, first);
        assert.equal('ultrafixMustImplementFindings' in lastQueued()!, false);
        const state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['211:F1'].reraisesKey, '0:F7');
        assert.equal(state!.findingLifecycle!['0:F7'].status, 'resolved');
        await completeFix(redis, pr, 211, first);

        const result = await completeReview(redis, pr, 212, [{ id: 'F3', title: 'The cache is still unbounded', reraises: 'F7' }]);
        assert.notEqual(result.outcome, 'findings_disputed');
        assert.equal(result.nextAction, 'fix');
    });

    test('a finding declined after unsuccessful fixes starts its own decline chain', async () => {
        const redis = createMockRedis();
        const pr = PR + 22;
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);
        await completeReview(redis, pr, 221, FIRST);
        await completeFix(redis, pr, 221, FIRST);
        const second: Finding[] = [{ id: 'F1', title: 'The cache is still unbounded', reraises: 'F2' }];
        await completeReview(redis, pr, 222, second);
        await completeFix(redis, pr, 222, second, [{ findingId: 'F1', reason: 'immaterial', explanation: 'Callers bound the cache.' }]);
        let state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['222:F1'].status, 'declined');
        assert.equal(state!.findingLifecycle!['222:F1'].reraisesKey, undefined);

        const third: Finding[] = [{ id: 'F3', title: 'Cap the cache', reraises: 'F1' }];
        await completeReview(redis, pr, 223, third);
        assert.deepEqual(lastQueued()?.ultrafixMustImplementFindings, [{ sourceCommentId: 223, id: 'F3' }]);
        state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['223:F3'].reraisesKey, '222:F1');
        await completeFix(redis, pr, 223, third);

        const result = await completeReview(redis, pr, 224, [{ id: 'F2', title: 'The cache still has no cap', reraises: 'F3' }]);
        assert.equal(result.outcome, 'findings_disputed');
        assert.match(stopComment() ?? '', /Implementer: `immaterial`: Callers bound the cache\./);
    });

    test('a finding declined without an explanation stays open through the fix and the next review, never resolved', async () => {
        const redis = createMockRedis();
        const pr = PR + 8;
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);
        await completeReview(redis, pr, 181, FIRST);

        // F1 was implemented; F2's decline had no explanation and was refused.
        await completeFix(redis, pr, 181, FIRST, [], ['F2']);
        let state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['181:F1'].status, 'addressed');
        assert.equal(state!.findingLifecycle!['181:F2'].status, 'open');
        assert.equal('decline' in state!.findingLifecycle!['181:F2'], false);

        await completeReview(redis, pr, 182, [{ id: 'F1', title: 'Another blocker' }]);
        state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['181:F1'].status, 'resolved');
        assert.equal(state!.findingLifecycle!['181:F2'].status, 'open', 'an unimplemented finding is not resolved by the next review');
    });

    test('publication recovery forwards a refused decline to the loop, which keeps the finding open', async () => {
        const redis = createMockRedis();
        const pr = PR + 9;
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr, goal: 8 }, false);
        await completeReview(redis, pr, 191, FIRST);
        await markFindingsSelected(redis as never, { owner: 'acme', repo: 'web', pr,
            findings: FIRST.map(finding => ({ id: finding.id, sourceCommentId: 191, title: finding.title })) });
        recoveredDeclines = [];
        recoveredUnresolved = [{ findingId: 'F2', commentId: 191 }];
        recoveredCompletion = {
            taskId: 'fix-191', instructionCommentIds: [], claudeResult: { success: true },
            jobData: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: pr, commandMode: 'fix', correlationId: 'declines', ultrafixMeta: meta },
            authorsText: '', unprocessedComments: [], startingWorkComment: null, unprocessedReviewComments: [], taskUrl: '',
        };
        const stateManager = { getTaskState: async () => ({ state: 'processing' }), updateTaskState: async () => undefined };
        try {
            await recoverPendingPublication({
                job: { id: 'request-192', data: {} } as never, llm: null, taskId: 'request-192', stateManager: stateManager as never,
                state: { octokit: {} } as never, lockKey: 'lock', lockToken: 'token',
                context: { repoOwner: 'acme', repoName: 'web', pullRequestNumber: pr, correlationId: 'declines',
                    correlatedLogger: logger, commentsToProcess: [] } as never,
            }, redis as never);
        } finally {
            recoveredUnresolved = [];
        }

        const state = await loadState(redis as never, 'acme', 'web', pr);
        assert.equal(state!.findingLifecycle!['191:F1'].status, 'addressed');
        assert.equal(state!.findingLifecycle!['191:F2'].status, 'open');
    });

    test('a loop with no declines records addressed findings and requires nothing extra of its fixes', async () => {
        const redis = createMockRedis();
        await startLoop(redis as never, { owner: 'acme', repo: 'web', pr: PR + 5, goal: 8 }, false);
        await completeReview(redis, PR + 5, 151, FIRST);
        assert.equal((await completeFix(redis, PR + 5, 151, FIRST)).nextAction, 'review');
        const state = await loadState(redis as never, 'acme', 'web', PR + 5);
        assert.deepEqual(Object.values(state!.findingLifecycle!).map(finding => finding.status), ['addressed', 'addressed']);
        assert.equal(Object.values(state!.findingLifecycle!).some(finding => 'decline' in finding || 'reraiseCount' in finding), false);
        const again = await completeReview(redis, PR + 5, 152, [{ id: 'F1', title: 'Still broken' }]);
        assert.equal(again.nextAction, 'fix');
        assert.equal('ultrafixMustImplementFindings' in lastQueued()!, false);
    });
});
