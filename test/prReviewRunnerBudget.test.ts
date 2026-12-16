/**
 * Per-reviewer budgeting in the review runner: each routed reviewer is fitted
 * to its own capacity from the shared untrimmed diff, omission reasons reach
 * the review comment separately, and logs carry sizes but never prompt text.
 */
import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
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
        getModelName: (model: string) => model,
    },
});

// Context fetching is not exercised here; keep its heavier dependencies out.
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
            return { reviewCommentBody: 'Reviewed [source](/home/node/workspace/src/main.ts#L7).', findingCount: 0, suggestionCount: 0 };
        }),
    },
});

const { runSingleReview } = await import('../src/jobs/prReviewRunner.js');
const { preparePRDiff, preparePRDiffWithOrder } = await import('../src/jobs/prDiffFormatting.js');
const { ReviewTokenStatsCache } = await import('../src/jobs/reviewTokenEstimator.js');

const MARKER = 'UNIQUE_PROMPT_TEXT_MARKER';

function largeDiffFiles() {
    const files = Array.from({ length: 40 }, (_, index) => ({
        filename: `src/module${String(index).padStart(2, '0')}.ts`,
        status: 'modified',
        additions: 250,
        deletions: 0,
        patch: Array.from({ length: 250 }, (_, line) => `+export const ${MARKER}_${index}_${line} = computeReviewBudget(input${line}, { reviewer: 'r${index}' });`).join('\n'),
    }));
    files.push({ filename: 'src/generated.ts', status: 'modified', additions: 50000, deletions: 0, patch: undefined as unknown as string });
    return files;
}

function createContext(agents: Record<string, { type: string }>, prompts: Map<string, string>, logs: Array<Record<string, unknown>>) {
    const logger = {
        info: (fields: Record<string, unknown>) => logs.push(fields),
        warn: (fields: Record<string, unknown>) => logs.push(fields),
        error: (fields: Record<string, unknown>) => logs.push(fields),
    };
    return {
        registry: {
            getAgentByAlias: (alias: string) => agents[alias] && {
                config: { alias, type: agents[alias].type },
                analyze: async (prompt: string, options: { model: string }) => {
                    prompts.set(alias, prompt);
                    return { response: '## Overall Evaluation\nok', modelUsed: options.model, executionTimeMs: 1, success: true };
                },
            },
        },
        octokit: { request: async () => ({ data: { id: 1, html_url: 'https://example.test/comment' } }) },
        pullRequestNumber: 7, repoOwner: 'acme', repoName: 'repo', taskId: 'task-1', taskUrl: 'https://example.test/task',
        combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'Original objective',
        preparedDiff: preparePRDiff(largeDiffFiles(), 4000000),
        tokenStats: new ReviewTokenStatsCache(),
        changedFilePaths: [], findingStartNumber: 1, suggestionStartNumber: 1, redisClient: {},
        fileContents: '', relatedContext: '', checkSummary: '', hasCurrentCheckFailure: false,
        reviewPromptOverride: '',
        reviewBudgetSettings: { percent: 100, legacyMaxContextTokens: 0 },
        correlatedLogger: logger,
    };
}

describe('runSingleReview budgeting', () => {
    test('fits each routed reviewer to its own capacity and reports omission reasons separately', async () => {
        const prompts = new Map<string, string>();
        const logs: Array<Record<string, unknown>> = [];
        renderCalls.length = 0;
        const ctx = { ...createContext({ claude: { type: 'claude' }, codex: { type: 'codex' } }, prompts, logs), acceptanceCriteria: [{ id: 'AC1', text: 'Keeps the objective' }] };

        await runSingleReview({ agentAlias: 'codex', model: 'gpt-6-astra', label: 'Astra' }, ctx as never);
        await runSingleReview({ agentAlias: 'claude', model: 'claude-opus-5-5', label: 'Opus' }, ctx as never);

        const [codexRender, claudeRender] = renderCalls;
        assert.ok((codexRender.budgetOmittedFiles as string[]).length > 0, 'the 272K Codex reviewer trims its own diff');
        assert.deepEqual(claudeRender.budgetOmittedFiles, [], 'the 1M Claude reviewer keeps the whole diff');
        for (const render of [codexRender, claudeRender]) {
            assert.deepEqual(render.missingPatchFiles, ['src/generated.ts']);
            assert.ok((render.omittedDiffFiles as string[]).includes('src/generated.ts'));
        }
        assert.ok(prompts.get('claude')!.length > prompts.get('codex')!.length);
        for (const prompt of prompts.values()) assert.ok(prompt.includes('- AC1: Keeps the objective'), 'every reviewer verifies the criteria');

        const budgetLogs = logs.filter(entry => 'safeInputTokens' in entry);
        assert.equal(budgetLogs.length, 2);
        const codexLog = budgetLogs.find(entry => entry.agentType === 'codex')!;
        assert.equal(codexLog.contextWindow, 272000);
        assert.equal(codexLog.capacitySource, 'runtime-verified');
        assert.equal(codexLog.budgetPercent, 100);
        assert.equal(codexLog.maxContextTokens, 200800);
        assert.ok((codexLog.estimatedTokens as number) <= 200800);
        assert.equal(codexLog.missingPatchFileCount, 1);
        assert.ok((codexLog.budgetOmittedFileCount as number) > 0);
        assert.equal(codexLog.trimReason, 'review context budget');
        for (const entry of logs) assert.ok(!JSON.stringify(entry).includes(MARKER), 'prompt text must stay out of logs');
    });

    test('cuts test files before runtime source and keeps files changed since the previous review', async () => {
        // A quarter of the files become tests of the same size: same patch, file names of the same length.
        const files = largeDiffFiles().filter(file => file.patch).map((file, index) => (index % 4 === 0
            ? { ...file, filename: file.filename.replace(/^src\/module(\d+)\.ts$/, 'src/m$1.test.ts') }
            : file));
        const sourceFiles = files.map(file => file.filename).filter(name => !name.endsWith('.test.ts'));
        const testFiles = files.map(file => file.filename).filter(name => name.endsWith('.test.ts'));
        // Same length as `src/moduleNN.ts`, and sorted before it by name, so only the tier ranks it later.
        assert.ok(testFiles.every(name => name.length === sourceFiles[0].length));
        const lastSource = sourceFiles.at(-1)!;
        const run = async (recentFiles?: Set<string>) => {
            renderCalls.length = 0;
            const ctx = { ...createContext({ codex: { type: 'codex' } }, new Map(), []), preparedDiff: preparePRDiff(files, 4000000, undefined, recentFiles) };
            await runSingleReview({ agentAlias: 'codex', model: 'gpt-6-astra', label: 'Astra' }, ctx as never);
            return renderCalls[0].budgetOmittedFiles as string[];
        };

        const omitted = await run();
        assert.ok(omitted.length > 0, 'the diff is cut');
        assert.ok(testFiles.every(name => omitted.includes(name)), 'every test file is cut first');
        assert.ok(omitted.some(name => sourceFiles.includes(name)), 'the budget also cuts source files');
        assert.ok(omitted.includes(lastSource), 'by size order the last source file is cut');

        const withRecent = await run(new Set([lastSource]));
        assert.ok(!withRecent.includes(lastSource), 'the source file changed since the previous review is kept');
        assert.equal(withRecent.length, omitted.length);
        assert.ok(testFiles.every(name => withRecent.includes(name)));
    });

    test('posts file citations in the review at the reviewed head in its fork', async () => {
        const head = 'f'.repeat(40);
        let postedBody = '';
        const ctx = {
            ...createContext({ codex: { type: 'codex' } }, new Map(), []),
            reviewedHead: head,
            reviewedRepository: { repoOwner: 'contributor', repoName: 'fork' },
            octokit: { request: async (_route: string, { body }: { body: string }) => {
                postedBody = body;
                return { data: { id: 1, html_url: 'https://example.test/comment' } };
            } },
        };
        const result = await runSingleReview({ agentAlias: 'codex', model: 'gpt-6-astra', label: 'Astra' }, ctx as never);
        assert.equal(postedBody, `Reviewed [source](https://github.com/contributor/fork/blob/${head}/src/main.ts#L7).`);
        assert.equal(result.commentBody, postedBody);
    });

    test('a completed epic can omit reviewed paths, but not a single unreviewed path or an ordinary PR omission', async () => {
        const files = largeDiffFiles();
        const credited = new Map(files.map(f => [f.filename, [{ pr: 91, head: 'a'.repeat(40), task: 'sub-review' }]]));
        const ctx = createContext({ codex: { type: 'codex' } }, new Map(), []);
        const run = (coverage?: typeof credited) => runSingleReview({ agentAlias: 'codex', model: 'gpt-6-astra', label: 'Astra' }, {
            ...ctx, preparedDiff: preparePRDiffWithOrder(files, 4000000, { subReviewFiles: new Set(coverage?.keys()) }), subReviewCoverage: coverage,
        } as never);
        const complete = await run(credited);
        assert.equal(complete.isPartial, false);
        assert.ok(complete.subReviewCoverage!.covered > 0);
        assert.deepEqual(renderCalls.at(-1)?.omittedDiffFiles, []);
        credited.delete('src/generated.ts');
        assert.equal((await run(credited)).isPartial, true);
        assert.deepEqual(renderCalls.at(-1)?.omittedDiffFiles, ['src/generated.ts']);
        assert.equal((await run()).isPartial, true);
    });

    test('a recent covered file cannot displace the only uncovered epic change on a repeat review', async () => {
        const [covered, uncovered] = largeDiffFiles();
        const coverage = new Map([[covered.filename, [{ pr: 91, head: 'a'.repeat(40), task: 'sub-review' }]]]);
        const logs: Array<Record<string, unknown>> = [];
        const ctx = {
            ...createContext({ codex: { type: 'codex' } }, new Map(), logs),
            epicPlan: 'Both issues merged', subReviewCoverage: coverage,
            preparedDiff: preparePRDiffWithOrder([covered, uncovered], 4000000, { subReviewFiles: new Set(coverage.keys()) }),
            reviewBudgetSettings: { percent: 100, legacyMaxContextTokens: 16500 },
        };
        const assignment = { agentAlias: 'codex', model: 'gpt-6-astra', label: 'Astra' };
        const recent = {
            status: 'changes', previousHeadSha: 'b'.repeat(40), preparedDiff: preparePRDiff([covered], 4000000),
            fullyShownFiles: new Set([covered.filename]), notIsolatedFiles: [],
        };
        for (const changesSinceReview of [undefined, recent, { ...recent, fullyShownFiles: new Set() }]) {
            const result = await runSingleReview(assignment, { ...ctx, changesSinceReview } as never);
            assert.equal(result.isPartial, false);
            assert.ok(result.prompt!.includes('## ' + uncovered.filename));
            assert.ok(!result.prompt!.includes('## ' + covered.filename));
            assert.ok(!result.prompt!.includes('Shown in full in the changes since the previous review'));
            assert.deepEqual(renderCalls.at(-1)?.budgetOmittedFiles, [covered.filename]);
            assert.deepEqual(renderCalls.at(-1)?.omittedDiffFiles, []);
            assert.equal(result.subReviewCoverage?.covered, 1);
            const budget = logs.filter(entry => 'safeInputTokens' in entry).at(-1)!;
            assert.ok((budget.estimatedTokens as number) <= ctx.reviewBudgetSettings.legacyMaxContextTokens);
        }
        // A mixed recent section must still retain each uncovered path. Its
        // removal cannot leave a stale claim that the file is shown above.
        const small = { ...uncovered, filename: 'src/new.ts', patch: '+const newValue = 1;', additions: 1 };
        const mixed = await runSingleReview(assignment, {
            ...ctx,
            preparedDiff: preparePRDiffWithOrder([covered, uncovered, small], 4000000, { subReviewFiles: new Set(coverage.keys()) }),
            changesSinceReview: {
                ...recent, preparedDiff: preparePRDiff([covered, small], 4000000),
                fullyShownFiles: new Set([covered.filename, small.filename]),
            },
        } as never);
        assert.equal(mixed.isPartial, false);
        assert.ok(mixed.prompt!.includes('## ' + uncovered.filename));
        assert.ok(mixed.prompt!.includes('## ' + small.filename));
        assert.deepEqual(renderCalls.at(-1)?.budgetOmittedFiles, [covered.filename]);
    });

    test('applies a retained legacy cap to a large reviewer', async () => {
        const prompts = new Map<string, string>();
        const logs: Array<Record<string, unknown>> = [];
        renderCalls.length = 0;
        const ctx = { ...createContext({ claude: { type: 'claude' } }, prompts, logs), reviewBudgetSettings: { percent: 100, legacyMaxContextTokens: 60000 } };

        await runSingleReview({ agentAlias: 'claude', model: 'claude-opus-5-5', label: 'Opus' }, ctx as never);

        const budgetLog = logs.find(entry => 'safeInputTokens' in entry)!;
        assert.equal(budgetLog.maxContextTokens, 60000);
        assert.equal(budgetLog.ceilingLimitedBy, 'legacy-cap');
        assert.equal(budgetLog.trimReason, 'legacy token cap');
        assert.ok((budgetLog.estimatedTokens as number) <= 60000);
        assert.ok((renderCalls[0].budgetOmittedFiles as string[]).length > 0);
    });

    test('logs why an unpublishable review was rejected, with the task ID', async () => {
        const logs: Array<Record<string, unknown>> = [];
        const ctx = createContext({ claude: { type: 'claude' } }, new Map(), logs);

        await runSingleReview({ agentAlias: 'claude', model: 'claude-opus-5-5', label: 'Opus' }, ctx as never);

        const rejectionLog = logs.find(entry => 'reviewRejection' in entry);
        assert.ok(rejectionLog, 'the rejection is logged');
        assert.equal(rejectionLog.taskId, 'task-1');
        assert.equal(rejectionLog.pullRequestNumber, 7);
        assert.deepEqual(Object.keys(rejectionLog.reviewRejection as object).sort(), ['rule', 'section']);
        assert.equal((rejectionLog.reviewRejection as { section: string }).section, 'review');
    });
});
test('Dot receives the reviewed SHA and a fitting budget with whole-file omissions', async () => {
    const prompts = new Map<string, string>();
    const reviewedHead = 'a'.repeat(40);
    const ctx = { ...createContext({ dot: { type: 'dot' } }, prompts, []), reviewedHead };
    const physical = ctx.registry.getAgentByAlias('dot')!;
    let pin = '';
    ctx.registry.getAgentByAlias = () => ({
        ...physical,
        analyze: async (prompt, options: { model: string; repositoryRevision?: string }) => {
            pin = options.repositoryRevision ?? '';
            return physical.analyze(prompt, options);
        },
    });
    const output = await runSingleReview({ agentAlias: 'dot', model: 'dot-gpt-6.3-astra', label: 'Dot' }, ctx as never);
    assert.equal(output.analysisResult.success, true);
    assert.equal(output.isPartial, true);
    assert.equal(pin, reviewedHead);
    assert.ok(Buffer.byteLength(JSON.stringify(prompts.get('dot'))) <= 96 * 1024);
    assert.ok((renderCalls.at(-1)?.budgetOmittedFiles as string[]).length > 0);
});
