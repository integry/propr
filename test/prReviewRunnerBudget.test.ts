/**
 * Per-reviewer budgeting in the review runner: each routed reviewer is fitted
 * to its own capacity from the shared untrimmed diff, omission reasons reach
 * the review comment separately, and logs carry sizes but never prompt text.
 */
import { after, describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import knex from 'knex';
import { DotAgent } from '../packages/core/src/agents/impl/DotAgent.js';
import { closeConnection as closeAgentDatabase } from '../packages/core/src/db/connection.js';
import { DotAgentQueue, type DotAgentClaim } from '../packages/core/src/agents/dot/DotAgentQueue.js';
import { up as addDotWork } from '../packages/core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addDotPlan } from '../packages/core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addDotMerge } from '../packages/core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addDotDefaults } from '../packages/core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as addDotReviewWindow } from '../packages/core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { claudeModel, syntheticReviewAgents } from './helpers/syntheticReviewAgents.js';
import { DotReviewRun } from '../src/jobs/dotReviewOwnership.js';
import { buildAnalysisSafetySuffix } from '../packages/core/src/agents/impl/utils/analysisPromptSafety.js';

await mock.module('@propr/core', {
    namedExports: {
        buildAnalysisSafetySuffix,
        AgentRegistry: {}, getConfigStrict: mock.fn(), resolveLlmLabel: mock.fn(), toPiCliModel: mock.fn(), toProprPiModelId: mock.fn(),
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

const { routeReviewAssignments, runSingleReview, runReviewRoutingOutcomes } = await import('../src/jobs/prReviewRunner.js');
const { preparePRDiff, preparePRDiffWithOrder } = await import('../src/jobs/prDiffFormatting.js');
const { ReviewTokenEstimator, ReviewTokenStatsCache } = await import('../src/jobs/reviewTokenEstimator.js');

after(closeAgentDatabase);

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

function createContext(agents: Record<string, { type: string; verifiedCliVersionForModel?: (model: string) => Promise<string | undefined> }>, prompts: Map<string, string>, logs: Array<Record<string, unknown>>, files = largeDiffFiles()) {
    const logger = {
        info: (fields: Record<string, unknown>) => logs.push(fields),
        warn: (fields: Record<string, unknown>) => logs.push(fields),
        error: (fields: Record<string, unknown>) => logs.push(fields),
    };
    return {
        registry: {
            getAgentByAlias: (alias: string) => agents[alias] && {
                config: { alias, type: agents[alias].type },
                verifiedCliVersionForModel: agents[alias].verifiedCliVersionForModel,
                analyze: async (prompt: string, options: { model: string }) => {
                    prompts.set(alias, prompt);
                    return { response: '## Overall Evaluation\nok', modelUsed: options.model, executionTimeMs: 1, success: true };
                },
            },
        },
        octokit: { request: async () => ({ data: { id: 1, html_url: 'https://example.test/comment' } }) },
        pullRequestNumber: 7, repoOwner: 'acme', repoName: 'repo', taskId: 'task-1', taskUrl: 'https://example.test/task',
        combinedCommentBody: '/review', commentHistory: '', originalTaskSpec: 'Original objective',
        preparedDiff: preparePRDiff(files, 4000000),
        tokenStats: new ReviewTokenStatsCache(),
        changedFilePaths: [], findingStartNumber: 1, suggestionStartNumber: 1, redisClient: {},
        fileContents: '', relatedContext: '', checkSummary: '', hasCurrentCheckFailure: false,
        reviewPromptOverride: '',
        reviewBudgetSettings: { percent: 100, legacyMaxContextTokens: 0 },
        correlatedLogger: logger,
    };
}

describe('physical attempts in routed reviews', () => {
    for (const [first, second] of [['verified', 'opt-out'], ['verified', 'remote'], ['codex', 'opt-out'], ['old', 'verified']] as const) {
        test(`refits ${first} → ${second} and reports only the final member's coverage`, async () => {
            const logs: Array<Record<string, unknown>> = [];
            const { calls, registry } = await syntheticReviewAgents([first, second]);
            const paths: string[] = [], released: string[] = [];
            const ctx = {
                ...createContext({}, new Map(), logs, largeDiffFiles().filter(file => file.patch)), registry, reviewRepositoryAccess: 'partial',
                acquireRepositoryWorkspace: async () => {
                    const path = '/test-worktree/' + paths.length;
                    paths.push(path);
                    return { path, release: async () => { released.push(path); } };
                },
            };
            const [routed] = await routeReviewAssignments(registry as never, [{ agentAlias: 'pool', model: 'review', label: 'Pool' }], 7, ctx.correlatedLogger as never);
            assert.equal(routed.status, 'routed');
            const result = await runSingleReview(routed.assignment, ctx as never);
            assert.equal(result.error, undefined);
            assert.deepEqual(calls.map(call => call.alias), first === 'old' ? ['fallback'] : ['primary', 'fallback']);
            assert.equal(result.analysisResult.providerCostUsd, first === 'old' ? 3 : 4, 'preflight refusals never incur provider spend');
            const budgets = logs.filter(row => 'safeInputTokens' in row);
            assert.deepEqual(budgets.map(b => b.agentAlias), calls.map(call => call.alias));
            const final = calls.at(-1)!;
            assert.equal(result.prompt, final.prompt);
            assert.equal(result.assignment.physicalAgentAlias, 'fallback');
            assert.equal(result.assignment.physicalModel, claudeModel);
            assert.equal(final.options.model, claudeModel);
            const lastBudget = budgets.at(-1)!;
            assert.deepEqual(released, paths, 'all checkouts are released, including earlier attempts');
            assert.equal(final.options.readOnlyWorkspacePath, paths.at(-1));
            assert.equal(result.isPartial, second !== 'verified');
            const size = new ReviewTokenEstimator('anthropic-calibrated').estimate(final.prompt);
            const omitted = renderCalls.at(-1)!.budgetOmittedFiles as string[];
            if (second === 'verified') {
                assert.equal(lastBudget.safeInputTokens, 948000);
                assert.ok(size > 148000 && size <= 948000);
                assert.deepEqual(omitted, []);
            } else {
                assert.equal(lastBudget.safeInputTokens, 148000);
                assert.ok(size <= 148000);
                assert.ok(new ReviewTokenEstimator('anthropic-calibrated').estimate(calls[0].prompt) > 148000);
                assert.ok(omitted.length > 0);
                assert.ok(omitted.every(name => !final.prompt.includes('## ' + name)), 'reported omissions match the actual fallback prompt');
                assert.ok(omitted.some(name => calls[0].prompt.includes('## ' + name)), 'the failed attempt covered different files');
            }
        });
    }

    test('a removed, disabled or changed pool member is skipped before preparation or during the checkout', async () => {
        for (const change of ['remove-before-fit', 'replace-account', 'disable-account', 'remove-model', 'remove-member']) {
            const { calls, agents, pools, registry } = await syntheticReviewAgents(['verified', 'verified'], true);
            const logs: Array<Record<string, unknown>> = [];
            let acquired = 0, released = 0;
            const ctx = {
                ...createContext({}, new Map(), logs, []), registry, reviewRepositoryAccess: 'always',
                acquireRepositoryWorkspace: async () => {
                    if (acquired++ === 0) {
                        if (change === 'replace-account') agents[0] = (await syntheticReviewAgents(['opt-out', 'verified'])).agents[0];
                        if (change === 'disable-account') agents[0].config.enabled = false;
                        if (change === 'remove-model') agents[0].config.supportedModels = [];
                        if (change === 'remove-member') pools[0].models[0].members.shift();
                    }
                    return { path: '/test-worktree/member', release: async () => { released++; } };
                },
            };
            const [routed] = await routeReviewAssignments(registry as never, [{ agentAlias: 'pool', model: 'review', label: 'Pool' }], 7, ctx.correlatedLogger as never);
            assert.equal(routed.status, 'routed');
            if (change === 'remove-before-fit') agents.shift();
            const result = await runSingleReview(routed.assignment, ctx as never);
            assert.equal(result.error, undefined, change);
            assert.deepEqual(calls.map(call => call.alias), ['fallback'], change);
            assert.equal(result.assignment.physicalAgentAlias, 'fallback');
            assert.equal(result.analysisResult.providerCostUsd, 3, 'revocation never counts as a provider attempt');
            assert.equal(acquired, change === 'remove-before-fit' ? 1 : 2);
            assert.equal(released, acquired);
        }
    });

    test('revoked pools cannot run a former member or silently become a direct agent with the same alias', async () => {
        for (const change of ['remove', 'disable', 'replace', 'disable-model', 'reuse-after-failure']) {
            const { calls, agents, pools, registry } = await syntheticReviewAgents(['verified', 'verified']);
            const ctx = { ...createContext({}, new Map(), [], []), registry };
            const [routed] = await routeReviewAssignments(registry as never, [{ agentAlias: 'pool', model: 'review', label: 'Pool' }], 7, ctx.correlatedLogger as never);
            assert.equal(routed.status, 'routed');
            if (change === 'remove') pools.length = 0;
            if (change === 'disable') pools[0].enabled = false;
            if (change === 'replace') pools[0] = { ...pools[0], id: 'replacement' };
            if (change === 'disable-model') pools[0].models[0].enabled = false;
            if (change === 'reuse-after-failure') {
                const primary = agents[0], analyze = primary.analyze.bind(primary);
                primary.analyze = async (...args) => {
                    pools.length = 0;
                    agents[1].config.alias = 'pool'; // A newly direct alias is not this review's original pool.
                    return analyze(...args);
                };
            }
            const result = await runSingleReview(routed.assignment, ctx as never);
            assert.match(result.error ?? '', /pool removed, replaced or disabled/, change);
            assert.deepEqual(calls.map(call => call.alias), change === 'reuse-after-failure' ? ['primary'] : [], change);
        }
    });

    test('removing a direct account during async prompt preparation prevents invocation', async () => {
        const { registry, agents, calls } = await syntheticReviewAgents(['verified', 'verified'], true);
        let released = 0;
        const ctx = {
            ...createContext({}, new Map(), [], []), registry, reviewRepositoryAccess: 'always',
            acquireRepositoryWorkspace: async () => { agents.shift(); return { path: '/test-worktree/direct', release: async () => { released++; } }; },
        };
        const [routed] = await routeReviewAssignments(registry as never, [{ agentAlias: 'primary', model: claudeModel, label: 'Direct' }], 7, ctx.correlatedLogger as never);
        assert.equal(routed.status, 'routed');
        const result = await runSingleReview(routed.assignment, ctx as never);
        assert.match(result.error ?? '', /no longer available/);
        assert.deepEqual(calls, []);
        assert.equal(released, 1);
    });

    test('a direct registry refresh cannot oversize the already selected agent', async () => {
        const previous = await syntheticReviewAgents(['opt-out', 'verified'], true);
        const replacement = await syntheticReviewAgents(['verified', 'verified'], true);
        let live = previous.registry;
        const registry = { ...live, getAgentByAlias: (alias: string) => live.getAgentByAlias(alias) };
        const logs: Array<Record<string, unknown>> = [];
        const ctx = { ...createContext({}, new Map(), logs), registry };
        const [routed] = await routeReviewAssignments(registry as never, [{ agentAlias: 'primary', model: claudeModel, label: 'direct' }], 7, ctx.correlatedLogger as never);
        assert.equal(routed.status, 'routed');
        live = replacement.registry; // Same id, alias and model, but the new object no longer opts out.
        const result = await runSingleReview(routed.assignment, ctx as never);
        assert.equal(result.error, undefined);
        assert.deepEqual(replacement.calls, []);
        assert.equal(previous.calls.length, 1);
        assert.equal(result.prompt, previous.calls[0].prompt);
        assert.ok(new ReviewTokenEstimator('anthropic-calibrated').estimate(result.prompt!) <= 148000);
        assert.equal(logs.find(row => 'safeInputTokens' in row)?.safeInputTokens, 148000);
    });

    test('a pin replaced during workspace preparation refuses the stale fit without invoking either account object', async () => {
        const previous = await syntheticReviewAgents(['verified', 'verified'], true);
        const replacement = await syntheticReviewAgents(['opt-out', 'verified'], true);
        let live = previous.registry, released = 0;
        const registry = { ...live, getAgentByAlias: (alias: string) => live.getAgentByAlias(alias) };
        const ctx = {
            ...createContext({}, new Map(), []), registry, reviewRepositoryAccess: 'always',
            acquireRepositoryWorkspace: async () => {
                live = replacement.registry;
                return { path: '/test-worktree/pin', release: async () => { released++; } };
            },
        };
        const pin = { agentId: 'primary', agentAlias: 'primary', provider: 'claude' as const, model: claudeModel };
        const [routed] = await routeReviewAssignments(registry as never, [{ agentAlias: 'primary', model: claudeModel, label: 'pin', pin }], 7, ctx.correlatedLogger as never);
        assert.equal(routed.status, 'routed');
        await assert.rejects(runSingleReview(routed.assignment, ctx as never), { name: 'UnavailableUltrafixPin', message: /retry to fit the current configuration/ });
        assert.deepEqual([...previous.calls, ...replacement.calls], []);
        assert.equal(released, 1);
    });

    test('direct and pinned verified 5.6 reviews keep their 1M window and do not fall through', async () => {
        for (const pinned of [false, true]) {
            const logs: Array<Record<string, unknown>> = [];
            const { calls, registry } = await syntheticReviewAgents(['verified', 'opt-out'], !pinned);
            const ctx = { ...createContext({}, new Map(), logs), registry };
            const pin = { agentId: 'primary', agentAlias: 'primary', provider: 'claude' as const, model: claudeModel };
            const assignment = pinned ? { agentAlias: 'pool', model: 'review', label: 'pinned', pin } : { agentAlias: 'primary', model: claudeModel, label: 'direct' };
            const [routed] = await routeReviewAssignments(registry as never, [assignment], 7, ctx.correlatedLogger as never);
            assert.equal(routed.status, 'routed');
            const result = await runSingleReview(routed.assignment, ctx as never);
            assert.equal(result.analysisResult.success, !pinned);
            assert.deepEqual(calls.map(call => call.alias), ['primary']);
            assert.equal(logs.find(row => 'safeInputTokens' in row)?.safeInputTokens, 948000);
            assert.ok(new ReviewTokenEstimator('anthropic-calibrated').estimate(calls[0].prompt) > 148000);
        }
    });
});

describe('runSingleReview budgeting', () => {
    test('budgets Claude 5.6 against the selected physical reviewer, not the pool or requested pin', async () => {
        const model = 'claude-sonnet-5-6';
        for (const [imageVersion, expected] of [['2.1.357', 948000], [undefined, 148000]] as const) {
            const logs: Array<Record<string, unknown>> = [], seen: string[] = [];
            const ctx = createContext({ physical: { type: 'claude', verifiedCliVersionForModel: async id => { seen.push(id); return imageVersion; } } }, new Map(), logs);
            ctx.preparedDiff = preparePRDiff([], 500);
            const result = await runSingleReview({ agentAlias: 'pool', model: 'review', label: 'review', physicalAgentAlias: 'physical', physicalModel: model }, ctx as never);
            assert.equal(result.error, undefined);
            assert.deepEqual(seen, [model]);
            assert.equal(logs.find(row => 'safeInputTokens' in row)?.safeInputTokens, expected);
        }
    });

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


test('the real PR review runner waits for a scheduled Dot claim, then consumes a fenced result after the original wall-clock deadline', async t => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => database.destroy());
    for (const up of [addDotWork, addDotPlan, addDotMerge, addDotDefaults, addDotReviewWindow]) await up(database);
    const minute = 60_000;
    const started = 1_798_000_000_000;
    let now = started;
    let assignment: DotAgentClaim | null = null;
    let allowClaim = true;
    let hasPRLease = true;
    const queue = new DotAgentQueue(database, () => now);
    const head = 'd'.repeat(40);
    const model = 'dot-gpt-6.3-astra';
    const reviewExecution = { actualModel: 'gpt-6.2-astra', reasoningEffort: 'high' } as const;
    const response = ['## Overall Evaluation', 'Looks good.', '## Actionable Findings', 'No actionable findings.',
        '## Suggestions and Follow-ups', 'No suggestions.', '## Score', 'Score: 9/10'].join('\n');
    const agent = new DotAgent({ id: 'dot-fixture', alias: 'dot', type: 'dot', enabled: true, configPath: '', dockerImage: '',
        defaultModel: model, supportedModels: [model] }, {
        queue, now: () => now, workerConfigured: repository => repository === 'acme/repo',
        stopCheck: () => ({ check: async () => undefined, close: async () => undefined }),
        async wait() {
            if (!allowClaim) { now += 45 * minute; return; }
            if (!assignment) {
                now += 31 * minute;
                assignment = await queue.claim('acme/repo', 'scheduled-fixture', { reviewsOnly: true });
                assert.ok(assignment, 'a 30-minute poll plus scheduling delay can still claim the review');
                assert.equal(assignment.baseSha, head);
                assert.equal(assignment.prNumber, 7);
                assert.equal(assignment.expiresAt, now + 30 * minute);
                assert.equal(assignment.leaseExpiresAt, now + 5 * minute);
                return;
            }
            now += 4 * minute;
            assert.ok(await queue.heartbeat('acme/repo', 'scheduled-fixture', assignment.id, assignment.lease));
            if (now > started + 45 * minute) {
                assert.equal(await queue.complete('acme/repo', 'scheduled-fixture', assignment.id, assignment.lease,
                    { status: 'succeeded', summary: response, reviewExecution }), true);
            }
        },
    });
    const ctx = { ...createContext({ dot: { type: 'dot' } }, new Map(), []), reviewedHead: head, registry: { getAgentByAlias: () => agent } };
    const admitted = { ...ctx, dotReviewRun: new DotReviewRun('test-correlated-request', async () => hasPRLease) };
    const result = await runSingleReview({ agentAlias: 'dot', model, label: 'Dot' }, admitted as never);
    assert.equal(result.analysisResult.success, true, result.analysisResult.error);
    assert.equal(result.analysisResult.response, response);
    assert.deepEqual(result.analysisResult.dotReviewExecution, reviewExecution);
    assert.equal(result.analysisResult.executionTimeMs, 47 * minute);
    assert.equal(result.commentId, 1);

    allowClaim = false;
    const expired = await runSingleReview({ agentAlias: 'dot', model, label: 'Dot' }, {
        ...admitted, dotReviewRun: new DotReviewRun('another-correlated-request', async () => hasPRLease),
    } as never);
    assert.equal(expired.analysisResult.success, false);
    assert.equal(expired.analysisResult.executionTimeMs, 45 * minute);
    assert.match(expired.analysisResult.error ?? '', /did not claim this review within 45 minutes/);
    assert.equal(await queue.claim('acme/repo', 'scheduled-fixture', { reviewsOnly: true }), null);
    hasPRLease = false;
    const rejected = await runSingleReview({ agentAlias: 'dot', model, label: 'Dot' }, admitted as never);
    assert.equal(rejected.analysisResult.success, false);
    assert.match(rejected.analysisResult.error ?? '', /could not confirm PR processing ownership/);
    assert.equal(rejected.commentId, undefined, 'an old PR owner does not post even a failed review');

    // The Dot result has already reached the real runner when the PR lock changes
    // during publication; neither the old successful result nor a failure may post.
    now = started;
    assignment = null;
    allowClaim = true;
    let checks = 0;
    const losing = { ...ctx, dotReviewRun: new DotReviewRun('ownership-lost-while-formatting', async () => ++checks < 4) };
    const stale = await runSingleReview({ agentAlias: 'dot', model, label: 'Dot' }, losing as never);
    assert.equal(stale.analysisResult.success, false);
    assert.equal(stale.commentId, undefined);
    assert.equal(checks, 4);
    const remaining = await runReviewRoutingOutcomes([{ status: 'routed', assignment: { agentAlias: 'codex', model: 'gpt-6', label: 'Later local reviewer' } }],
        { dotReviewRun: losing.dotReviewRun } as never, { firstFindingNumber: 1, firstSuggestionNumber: 1 });
    assert.deepEqual(remaining, [], 'a mixed panel cannot start later reviewers after observing ownership loss');
});
