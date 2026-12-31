/**
 * Optional read-only repository access for reviewers (`pr_review_repository_access`):
 * `off` leaves the prompt and invocation unchanged, `partial` grants a checkout
 * only when this reviewer's diff omits files, `always` grants it for every
 * review, an agent without the capability falls back, and the checkout is
 * released whatever the review outcome.
 */
import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { formatModelName } from '@propr/shared';
import { buildAnalysisSafetySuffix } from '../packages/core/src/agents/impl/utils/analysisPromptSafety.js';

await mock.module('@propr/core', {
    namedExports: {
        buildAnalysisSafetySuffix,
        getAuthenticatedOctokit: mock.fn(),
        calculateCostWithCachePricing: mock.fn(),
        getDetailedUsageStats: mock.fn(() => ({ totalTokens: 0 })),
        getModelPricing: mock.fn(),
        getOpenRouterId: mock.fn(),
        getNonBlockingChecksForRepository: mock.fn(async () => []),
        isNonBlockingCheck: mock.fn(() => false),
        getModelName: formatModelName,
    },
});
await mock.module('../src/jobs/prCommentJobHelpers.js', {
    namedExports: { buildCommentHistory: mock.fn(() => ''), fetchLinkedIssueContext: mock.fn(async () => ({})) },
});
await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: {
        fetchAllComments: mock.fn(async () => []),
        fetchPRFileContents: mock.fn(async () => new Map()),
        fetchPRFiles: mock.fn(async () => []),
        formatFileContents: mock.fn(() => ''),
    },
});

const renderCalls: Array<Record<string, unknown>> = [];
await mock.module('../src/jobs/reviewFindingNumberAllocator.js', {
    namedExports: {
        buildReviewCommentWithReservedRecordRanges: mock.fn(async (_assignment: unknown, _result: unknown, _url: unknown, options: Record<string, unknown>) => {
            renderCalls.push(options);
            return { reviewCommentBody: 'Reviewed.', findingCount: 0, suggestionCount: 0 };
        }),
    },
});

const { runSingleReview } = await import('../src/jobs/prReviewRunner.js');
const { preparePRDiff } = await import('../src/jobs/prDiffFormatting.js');
const { ReviewTokenStatsCache } = await import('../src/jobs/reviewTokenEstimator.js');

const WORKSPACE = '/tmp/git-processor/worktrees/acme/repo/pr-7-review-repository';
const ACCESS_SECTION = '**Repository Access (read-only checkout of the reviewed head):**';
const NO_ACCESS_EXECUTED = '`executed:` only for a command or test you actually ran during this review';
const ACCESS_EXECUTED = '`executed:` only for a read-only repository inspection (a file read, glob, or text search) you actually ran during this review';

function completeDiffFiles() {
    return [{ filename: 'src/small.ts', status: 'modified', additions: 1, deletions: 0, patch: '+export const small = 1;' }];
}

/** One file GitHub returned without a patch: every reviewer's diff omits it. */
function partialDiffFiles() {
    return [...completeDiffFiles(), { filename: 'src/generated.ts', status: 'modified', additions: 50000, deletions: 0, patch: undefined as unknown as string }];
}

type AnalyzeCall = { prompt: string; options: Record<string, unknown> };
type AnalyzeBehaviour = (call: AnalyzeCall) => Promise<Record<string, unknown>>;

function createHarness(options: {
    mode?: string;
    files?: ReturnType<typeof completeDiffFiles>;
    capable?: boolean;
    analyze?: AnalyzeBehaviour;
    acquireFails?: boolean;
    withAcquirer?: boolean;
} = {}) {
    const calls: AnalyzeCall[] = [];
    const events: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const logger = {
        info: (fields: Record<string, unknown>) => logs.push(fields),
        warn: (fields: Record<string, unknown>) => logs.push(fields),
        error: (fields: Record<string, unknown>) => logs.push(fields),
    };
    const analyze: AnalyzeBehaviour = options.analyze ?? (async ({ options: analyzeOptions }) => ({
        response: '## Overall Evaluation\nok', modelUsed: analyzeOptions.model, executionTimeMs: 1, success: true,
    }));
    const agent = {
        config: { alias: 'claude', type: 'claude' },
        ...(options.capable !== false && { readOnlyRepositoryInspection: true }),
        analyze: async (prompt: string, analyzeOptions: Record<string, unknown>) => {
            events.push('analyze');
            calls.push({ prompt, options: analyzeOptions });
            return analyze({ prompt, options: analyzeOptions });
        },
    };
    const ctx = {
        registry: { getAgentByAlias: (alias: string) => alias === 'claude' ? agent : undefined },
        octokit: { request: async () => ({ data: { id: 1, html_url: 'https://example.test/comment' } }) },
        pullRequestNumber: 7, repoOwner: 'acme', repoName: 'repo', taskId: 'task-1', taskUrl: 'https://example.test/task',
        combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'Original objective',
        preparedDiff: preparePRDiff(options.files ?? completeDiffFiles(), 4000000),
        tokenStats: new ReviewTokenStatsCache(),
        changedFilePaths: [], findingStartNumber: 1, suggestionStartNumber: 1, redisClient: {},
        fileContents: '', relatedContext: '', checkSummary: '', hasCurrentCheckFailure: false,
        reviewPromptOverride: '',
        reviewBudgetSettings: { percent: 100, legacyMaxContextTokens: 0 },
        correlatedLogger: logger,
        ...(options.mode !== undefined && { reviewRepositoryAccess: options.mode }),
        ...(options.withAcquirer !== false && {
            acquireRepositoryWorkspace: async () => {
                events.push('acquire');
                if (options.acquireFails) throw new Error('clone failed');
                return { path: WORKSPACE, release: async () => { events.push('release'); } };
            },
        }),
    };
    return { ctx, calls, events, logs };
}

const assignment = { agentAlias: 'claude', model: 'claude-opus-5-5', label: 'Opus' };

function assertNoAccess(call: AnalyzeCall): void {
    assert.equal(call.options.readOnlyWorkspacePath, undefined);
    assert.equal(call.options.allowReadOnlyCommands, undefined);
    assert.ok(!call.prompt.includes(ACCESS_SECTION));
    assert.ok(call.prompt.includes(NO_ACCESS_EXECUTED));
    assert.ok(!call.prompt.includes(ACCESS_EXECUTED));
}

function assertAccess(call: AnalyzeCall): void {
    assert.equal(call.options.readOnlyWorkspacePath, WORKSPACE);
    assert.equal(call.options.allowReadOnlyCommands, true, 'the scout\'s read-only repository tools, nothing more');
    assert.ok(call.prompt.includes(ACCESS_SECTION));
    assert.match(call.prompt, /Files omitted from the supplied diff[^\n]*can be read from disk/);
    assert.match(call.prompt, /You must not modify anything/);
    assert.ok(call.prompt.includes(ACCESS_EXECUTED));
    assert.ok(!call.prompt.includes(NO_ACCESS_EXECUTED));
}

describe('runSingleReview repository access', () => {
    test('off (and a missing setting) leaves the prompt and invocation unchanged', async () => {
        renderCalls.length = 0;
        const unset = createHarness({ files: partialDiffFiles() });
        const off = createHarness({ mode: 'off', files: partialDiffFiles() });
        await runSingleReview(assignment, unset.ctx as never);
        await runSingleReview(assignment, off.ctx as never);

        assert.equal(unset.calls[0].prompt, off.calls[0].prompt);
        assert.deepEqual(unset.calls[0].options, off.calls[0].options);
        for (const harness of [unset, off]) {
            assertNoAccess(harness.calls[0]);
            assert.deepEqual(harness.events, ['analyze'], 'nothing is checked out');
        }
        assert.ok(renderCalls.every(render => render.repositoryAccess === undefined), 'the footer is unchanged');
    });

    test('partial runs a complete review as today', async () => {
        renderCalls.length = 0;
        const off = createHarness({ mode: 'off' });
        const partial = createHarness({ mode: 'partial' });
        await runSingleReview(assignment, off.ctx as never);
        const result = await runSingleReview(assignment, partial.ctx as never);

        assert.equal(partial.calls[0].prompt, off.calls[0].prompt);
        assertNoAccess(partial.calls[0]);
        assert.deepEqual(partial.events, ['analyze']);
        assert.equal(renderCalls[1].repositoryAccess, undefined);
        assert.equal(result.isPartial, false);
    });

    test('partial grants a read-only checkout when files were omitted, and the review stays partial', async () => {
        renderCalls.length = 0;
        const { ctx, calls, events } = createHarness({ mode: 'partial', files: partialDiffFiles() });
        const result = await runSingleReview(assignment, ctx as never);

        assertAccess(calls[0]);
        assert.deepEqual(events, ['acquire', 'analyze', 'release']);
        assert.deepEqual(renderCalls[0].repositoryAccess, { status: 'granted' });
        assert.deepEqual(renderCalls[0].missingPatchFiles, ['src/generated.ts']);
        assert.equal(result.isPartial, true, 'ProPR cannot know which omitted files the reviewer read');
        assert.deepEqual(result.repositoryAccess, { status: 'granted' });
    });

    test('always grants the checkout for every review', async () => {
        renderCalls.length = 0;
        const { ctx, calls, events } = createHarness({ mode: 'always' });
        const result = await runSingleReview(assignment, ctx as never);

        assertAccess(calls[0]);
        assert.deepEqual(events, ['acquire', 'analyze', 'release']);
        assert.equal(result.isPartial, false);
        assert.deepEqual(renderCalls[0].repositoryAccess, { status: 'granted' });
    });

    test('an agent without read-only workspace support reviews as today and reports access unavailable', async () => {
        renderCalls.length = 0;
        const off = createHarness({ mode: 'off' });
        const { ctx, calls, events } = createHarness({ mode: 'always', capable: false });
        await runSingleReview(assignment, off.ctx as never);
        const result = await runSingleReview(assignment, ctx as never);

        assert.equal(calls[0].prompt, off.calls[0].prompt);
        assertNoAccess(calls[0]);
        assert.deepEqual(events, ['analyze'], 'no checkout is prepared for it');
        assert.equal(result.analysisResult.success, true);
        assert.equal(result.commentId, 1, 'the review is still posted');
        assert.deepEqual(renderCalls[1].repositoryAccess, { status: 'unavailable', reason: 'this reviewer cannot run with a read-only workspace' });
    });

    test('a checkout that cannot be prepared falls back to the single prompt', async () => {
        renderCalls.length = 0;
        const { ctx, calls, events } = createHarness({ mode: 'always', acquireFails: true });
        const result = await runSingleReview(assignment, ctx as never);

        assertNoAccess(calls[0]);
        assert.deepEqual(events, ['acquire', 'analyze']);
        assert.equal(result.commentId, 1);
        assert.deepEqual(renderCalls[0].repositoryAccess, { status: 'unavailable', reason: 'the reviewed head could not be checked out' });
    });

    test('releases the checkout when the review fails or times out', async () => {
        const thrown = createHarness({ mode: 'always', analyze: async () => { throw new Error('container exited'); } });
        const failureComments: string[] = [];
        const taskUrl = 'https://example.test/tasks?task=task-1';
        const thrownResult = await runSingleReview(assignment, { ...thrown.ctx, taskUrl,
            octokit: { request: async (_route: string, { body }: { body: string }) => {
                failureComments.push(body);
                return { data: { id: 1, html_url: 'https://example.test/comment' } };
            } },
        } as never);
        assert.equal(thrownResult.error, 'container exited');
        assert.equal(failureComments.length, 1);
        assert.ok(failureComments[0].split('\n')[0].includes(`<a href="${taskUrl}">`));
        assert.equal(failureComments[0].split(taskUrl).length - 1, 1);
        assert.match(failureComments[0], /<!-- propr:ai-review model="claude-opus-5-5" error="true" -->/);
        assert.deepEqual(thrown.events, ['acquire', 'analyze', 'release']);

        const timedOut = createHarness({
            mode: 'always',
            analyze: async ({ options }) => ({ response: '', modelUsed: options.model, executionTimeMs: 1800000, success: false, error: 'Analysis timed out after 1800000ms' }),
        });
        const timedOutResult = await runSingleReview(assignment, timedOut.ctx as never);
        assert.equal(timedOutResult.analysisResult.success, false);
        assert.deepEqual(timedOut.events, ['acquire', 'analyze', 'release']);
    });
});


test('terminal and successful synthetic fallback status links identify the physical reviewer without rewriting logical identity', async () => {
    const { buildReviewCompletionCommentBody } = await import('../src/jobs/reviewCompletionComment.js');
    const taskUrl = 'https://example.test/tasks?task=task-1';
    const commentUrl = 'https://example.test/comment';
    const selected = { config: { alias: 'claude', type: 'claude' } };
    const fallback = { config: { alias: 'codex', type: 'codex' } };
    for (const throws of [true, false]) {
        const h = createHarness();
        const posted: string[] = [];
        const logicalAssignment = { agentAlias: 'review-pool', model: 'quality-tier', label: 'review-pool:quality-tier', synthetic: true,
            physicalAgentAlias: 'claude', physicalModel: 'claude-opus-5-5',
            routingSession: {
                select: async () => ({ physicalAgent: selected, physicalAgentAlias: 'claude', physicalModel: 'claude-opus-5-5' }),
                analyze: async (prepare: (route: unknown) => Promise<unknown>) => {
                    await prepare({ physicalAgent: selected, physicalAgentAlias: 'claude', physicalModel: 'claude-opus-5-5' });
                    await prepare({ physicalAgent: fallback, physicalAgentAlias: 'codex', physicalModel: 'gpt-6.3-astra' });
                    if (throws) throw new Error('terminal fallback failure');
                    return { success: true, response: '## Overall Evaluation\nok', modelUsed: 'gpt-6.3-astra', executionTimeMs: 1 };
                },
            },
        };
        const result = await runSingleReview(logicalAssignment as never, { ...h.ctx, taskUrl,
            octokit: { request: async (_route: string, { body }: { body: string }) => {
                posted.push(body);
                return { data: { id: 42, html_url: commentUrl } };
            } },
        } as never);
        assert.equal(posted.length, 1);
        assert.equal(result.assignment.model, 'quality-tier');
        if (throws) {
            assert.equal(result.error, 'terminal fallback failure');
            assert.equal(result.assignment, logicalAssignment);
            assert.equal(result.analysisResult.modelUsed, 'quality-tier');
            assert.match(posted[0].split('\n')[0], /GPT-6\.3 Astra \(via Review Pool\)/);
            assert.match(posted[0], /<!-- propr:ai-review model="quality-tier" error="true" -->/);
        } else {
            assert.equal(result.assignment.physicalModel, 'gpt-6.3-astra');
            assert.equal(result.analysisResult.modelUsed, 'gpt-6.3-astra');
            assert.equal(result.analysisResult.success, true);
        }
        const completion = buildReviewCompletionCommentBody([result], { authorsText: '@octo', taskUrl });
        assert.ok(completion.includes(`[GPT-6.3 Astra (via Review Pool)](${commentUrl})${throws ? ' (failed)' : ''}`), completion);
        assert.equal(completion.split(taskUrl).length - 1, 1);
    }
});
