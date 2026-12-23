/**
 * Model-aware PR review context budgeting: runtime capacity resolution, the
 * percentage setting and legacy caps, calibrated token estimation, and
 * per-reviewer diff selection against a realistic large code diff.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { getEncoding } from 'js-tiktoken';
import {
    DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT,
    REVIEW_OUTPUT_TOKEN_RESERVE,
    isValidLegacyReviewMaxContextTokens,
    isValidReviewContextBudgetPercent,
    normalizeReviewContextBudgetPercent,
    resolveReviewInputCapacity,
    resolveReviewInputCeiling,
} from '@propr/shared';
import { buildAnalysisSafetySuffix } from '../packages/core/src/agents/impl/utils/analysisPromptSafety.js';
import { buildReviewPromptWithinBudget } from '../src/jobs/reviewPromptBuilder.js';
import { ReviewTokenEstimator, ReviewTokenStatsCache } from '../src/jobs/reviewTokenEstimator.js';
import { formatPRDiffWithMetadata, preparePRDiff, type PRFile } from '../src/jobs/prDiffFormatting.js';

const o200k = getEncoding('o200k_base');
const cl100k = getEncoding('cl100k_base');
const ANALYSIS_SUFFIX = buildAnalysisSafetySuffix('text', false, undefined);
const MANDATORY_SECTIONS = ['## Overall Evaluation', '## Actionable Findings', '## Suggestions and Follow-ups', '## Score'];

// Deterministic generator for realistic TypeScript change hunks.
function createRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

const WORDS = ['review', 'context', 'budget', 'token', 'reviewer', 'capacity', 'runtime', 'session', 'request', 'result',
    'config', 'agent', 'model', 'route', 'server', 'client', 'handler', 'payload', 'schema', 'state', 'queue', 'task',
    'comment', 'finding', 'diff', 'patch', 'file', 'repository', 'branch', 'commit', 'status', 'error', 'options'];

function codeLine(random: () => number): string {
    const word = () => WORDS[Math.floor(random() * WORDS.length)];
    const camel = () => `${word()}${word().replace(/^./, c => c.toUpperCase())}`;
    switch (Math.floor(random() * 8)) {
        case 0: return `import { ${camel()}, type ${camel().replace(/^./, c => c.toUpperCase())} } from './${word()}/${camel()}.js';`;
        case 1: return `    const ${camel()} = await ${camel()}(${camel()}, { ${word()}: ${camel()}.${word()}, timeoutMs: ${Math.floor(random() * 90000)} });`;
        case 2: return `    if (!${camel()} || ${camel()}.length === 0) throw new Error(\`Missing ${word()} for \${${camel()}}\`);`;
        case 3: return `export function ${camel()}(${camel()}: string, ${camel()}: number): Promise<${camel().replace(/^./, c => c.toUpperCase())}> {`;
        case 4: return `    // ${word()} the ${word()} before the ${word()} is ${word()}ed so the ${word()} stays consistent.`;
        case 5: return `    logger.info({ ${camel()}, ${camel()}: ${camel()}.${word()} }, '${word()} ${word()} ${word()}');`;
        case 6: return `    return { ...${camel()}, ${word()}: ${camel()} ?? ${Math.floor(random() * 1000)} };`;
        default: return '    }';
    }
}

function buildFixtureFile(index: number, lines: number): PRFile {
    const random = createRandom(index + 1);
    const body: string[] = [`@@ -${index * 10 + 1},6 +${index * 10 + 1},${lines} @@`];
    for (let line = 0; line < lines; line += 1) body.push(`${random() < 0.85 ? '+' : ' '}${codeLine(random)}`);
    return {
        filename: `packages/api/mcp/module${String(index).padStart(2, '0')}.ts`,
        status: 'modified',
        additions: lines,
        deletions: 0,
        patch: body.join('\n'),
    };
}

// 56 changed files like the production PR #2494 review: ordinary TypeScript
// source (~560K characters) plus one file GitHub returned without a patch.
function buildLargeDiffFixture(fileCount = 56, linesPerFile = 90): PRFile[] {
    const files = Array.from({ length: fileCount - 1 }, (_, index) => buildFixtureFile(index, linesPerFile + (index % 7) * 20));
    files.push({ filename: 'packages/api/mcp/generatedSchema.ts', status: 'modified', additions: 30000, deletions: 0 });
    return files;
}

function reviewOptions(overrides: Record<string, unknown> = {}) {
    return {
        pullRequestNumber: 2494,
        combinedCommentBody: '/review please check the MCP implementation',
        commentHistory: 'Earlier discussion about the MCP adapter.\n'.repeat(200),
        originalTaskSpec: 'IMPLEMENT authenticated MCP tools for ProPR chat control.',
        repoOwner: 'integry',
        repoName: 'propr',
        ...overrides,
    };
}

describe('review input capacity resolution', () => {
    test('uses verified Claude Code runtime windows, not the catalog maximum', () => {
        const opus55 = resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-opus-5-5' });
        assert.equal(opus55.source, 'runtime-verified');
        assert.equal(opus55.contextWindow, 1000000);
        assert.equal(opus55.safeInputTokens, 1000000 - REVIEW_OUTPUT_TOKEN_RESERVE - opus55.runtimeOverheadReserve);
        assert.equal(opus55.tokenizerProfile, 'anthropic-calibrated');
        assert.equal(resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-sonnet-5-5' }).contextWindow, 1000000);
        assert.equal(resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-haiku-5-5' }).contextWindow, 1000000);
        // Claude Code 2.1.326 marks Fable 5.2 native_1m
        const fable52 = resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-fable-5-2' });
        assert.equal(fable52.source, 'runtime-verified');
        assert.equal(fable52.contextWindow, 1000000);

        // The ProPR catalog lists 1M for Opus 4.6, but the runtime only grants it with the [1m] suffix.
        assert.equal(resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-opus-4-6' }).contextWindow, 200000);
        assert.equal(resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-opus-4-6[1m]' }).contextWindow, 1000000);
        assert.equal(resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-haiku-4-5-20251001' }).source, 'runtime-verified');
        assert.equal(resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-haiku-4-5-20251001' }).contextWindow, 200000);
        assert.equal(resolveReviewInputCapacity({
            agentType: 'claude', model: 'claude-opus-5-5', runtimeEnv: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' },
        }).contextWindow, 200000);
    });

    test('budgets both Claude 5.6 reviews for the pinned CLI and honors the 1M opt-out', () => {
        for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
            const route = { agentType: 'claude', model, verifiedCliVersion: '2.1.357' };
            for (const verifiedCliVersion of [undefined, 'unknown', '2.1.352']) {
                const fallback = resolveReviewInputCapacity({ ...route, verifiedCliVersion });
                assert.equal(fallback.contextWindow, 200000);
                assert.equal(fallback.safeInputTokens, 148000);
                assert.equal(fallback.source, 'fallback');
            }
            const capacity = resolveReviewInputCapacity(route);
            assert.equal(capacity.source, 'runtime-verified');
            assert.equal(capacity.contextWindow, 1000000);
            assert.equal(resolveReviewInputCapacity({
                ...route, runtimeEnv: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' },
            }).contextWindow, 200000);
        }
    });

    test('uses the verified Codex runtime window instead of the 1.05M catalog value', () => {
        const astra = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6-astra' });
        assert.equal(astra.source, 'runtime-verified');
        assert.equal(astra.contextWindow, 272000);
        assert.equal(astra.outputReserve, REVIEW_OUTPUT_TOKEN_RESERVE);
        assert.equal(astra.runtimeOverheadReserve, 12000 + 27200);
        assert.equal(astra.safeInputTokens, 200800);
        assert.equal(astra.tokenizerProfile, 'openai-o200k');

        // Codex 0.179.0 bundles GPT-6.1 Terra with a 500K default window.
        const terra = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6.1-terra' });
        assert.equal(terra.source, 'runtime-verified');
        assert.equal(terra.contextWindow, 500000);
        assert.equal(terra.runtimeOverheadReserve, 12000 + 50000);
        assert.equal(terra.safeInputTokens, 500000 - REVIEW_OUTPUT_TOKEN_RESERVE - 62000);

        // Codex 0.179.0 bundles GPT-6.3 and GPT-6.2 Astra with the GPT-6 Astra
        // window and GPT-6.2 Sol and GPT-6.1 Sol with the 500K window of GPT-6.1 Terra.
        const astra63 = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6.3-astra' });
        assert.equal(astra63.source, 'runtime-verified');
        assert.equal(astra63.contextWindow, 272000);
        assert.equal(astra63.safeInputTokens, astra.safeInputTokens);
        const astra62 = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6.2-astra' });
        assert.equal(astra62.source, 'runtime-verified');
        assert.equal(astra62.contextWindow, astra.contextWindow);
        assert.equal(astra62.safeInputTokens, astra.safeInputTokens);
        const sol62 = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6.2-sol' });
        assert.equal(sol62.source, 'runtime-verified');
        assert.equal(sol62.contextWindow, 500000);
        assert.equal(sol62.safeInputTokens, terra.safeInputTokens);
        const sol61 = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6.1-sol' });
        assert.equal(sol61.source, 'runtime-verified');
        assert.equal(sol61.contextWindow, 500000);
        assert.equal(sol61.safeInputTokens, terra.safeInputTokens);

        // The explanation names the window actually used for the allowance.
        assert.match(terra.basis, /\(500K;/);
        assert.match(sol62.basis, /\(500K;/);
        assert.doesNotMatch(sol62.basis, /272K/);
        assert.match(astra62.basis, /\(272K;/);
        assert.match(sol61.basis, /\(500K;/);
    });

    test('keeps documented conservative fallbacks for unknown models and runtimes', () => {
        const unknownCodex = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-9-preview' });
        assert.equal(unknownCodex.source, 'fallback');
        assert.equal(unknownCodex.contextWindow, 272000);
        assert.match(unknownCodex.basis, /historical 272K Codex window/);

        const unknownClaude = resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-future-9' });
        assert.equal(unknownClaude.source, 'fallback');
        assert.equal(unknownClaude.contextWindow, 200000);

        const unknown = resolveReviewInputCapacity({ model: 'mystery-model' });
        assert.equal(unknown.source, 'fallback');
        assert.equal(unknown.contextWindow, 200000);
        assert.equal(unknown.tokenizerProfile, 'generic-calibrated');
    });

    test('applies a larger runtime reserve to catalog windows of unverified runtimes', () => {
        // A saved route to discontinued Gemini 3.8 Flash runs on, and is sized as, Gemini 4 Hydrogen.
        for (const model of ['antigravity-gemini-4-hydrogen', 'antigravity-gemini-3.8-flash', 'antigravity:antigravity-gemini-3.8-flash-high']) {
            const gemini = resolveReviewInputCapacity({ agentType: 'antigravity', model });
            assert.equal(gemini.source, 'catalog', model);
            assert.equal(gemini.contextWindow, 1000000);
            assert.equal(gemini.runtimeOverheadReserve, 100000);
            assert.equal(gemini.safeInputTokens, 1000000 - 32000 - 100000);
        }
    });

    test('never reports a safe capacity that consumes the output or runtime reserves', () => {
        for (const route of [
            { agentType: 'claude', model: 'claude-opus-5-5' },
            { agentType: 'claude', model: 'claude-sonnet-4-5-20250929' },
            { agentType: 'codex', model: 'gpt-5.4-mini' },
            { agentType: 'opencode', model: 'opencode-big-pickle' },
            { agentType: 'vibe', model: 'mistral-medium-3.5' },
        ]) {
            const capacity = resolveReviewInputCapacity(route);
            assert.equal(capacity.safeInputTokens + capacity.outputReserve + capacity.runtimeOverheadReserve, capacity.contextWindow);
            assert.equal(resolveReviewInputCeiling(capacity.safeInputTokens, { percent: 100 }).ceiling, capacity.safeInputTokens);
        }
    });
});

describe('review context budget percentage', () => {
    test('accepts only 10% increments from 10 through 100', () => {
        for (let percent = 10; percent <= 100; percent += 10) assert.ok(isValidReviewContextBudgetPercent(percent));
        for (const invalid of [0, 5, 15, 105, 110, 50.5, '50', null, undefined]) assert.equal(isValidReviewContextBudgetPercent(invalid), false);
    });

    test('treats missing, legacy 0 and unreadable values as automatic 100%', () => {
        for (const value of [undefined, 0, 15, 'abc', null]) {
            assert.equal(normalizeReviewContextBudgetPercent(value), DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT);
        }
        assert.equal(normalizeReviewContextBudgetPercent(40), 40);
    });

    test('scales the safe capacity at the 10% and 100% boundaries', () => {
        assert.equal(resolveReviewInputCeiling(200800, { percent: 100 }).ceiling, 200800);
        assert.equal(resolveReviewInputCeiling(200800, { percent: 10 }).ceiling, 20080);
    });

    test('applies the lower of the percentage allowance and a retained legacy cap', () => {
        const capped = resolveReviewInputCeiling(948000, { percent: 100, legacyMaxContextTokens: 120000 });
        assert.deepEqual({ ceiling: capped.ceiling, limitedBy: capped.limitedBy }, { ceiling: 120000, limitedBy: 'legacy-cap' });
        const narrowed = resolveReviewInputCeiling(948000, { percent: 10, legacyMaxContextTokens: 120000 });
        assert.deepEqual({ ceiling: narrowed.ceiling, limitedBy: narrowed.limitedBy }, { ceiling: 94800, limitedBy: 'percentage' });
        assert.equal(resolveReviewInputCeiling(948000, { percent: 100, legacyMaxContextTokens: 0 }).ceiling, 948000);
    });

    test('keeps legacy cap validation for old clients', () => {
        assert.ok(isValidLegacyReviewMaxContextTokens(0));
        assert.ok(isValidLegacyReviewMaxContextTokens(120000));
        assert.equal(isValidLegacyReviewMaxContextTokens(9999), false);
        assert.equal(isValidLegacyReviewMaxContextTokens(2000001), false);
    });
});

describe('review token estimation', () => {
    const code = buildLargeDiffFixture(6).flatMap(file => file.patch ? [file.patch] : []).join('\n');

    test('never under-counts code relative to the o200k or cl100k tokenizers', () => {
        const openai = new ReviewTokenEstimator('openai-o200k').estimate(code);
        const claude = new ReviewTokenEstimator('anthropic-calibrated').estimate(code);
        assert.ok(openai >= o200k.encode(code).length);
        assert.ok(claude >= Math.ceil(cl100k.encode(code).length * 1.36));
        // It is a token estimate, not the UTF-8 byte bound previously used.
        assert.ok(openai < Buffer.byteLength(code, 'utf8') / 2);
    });

    test('keeps Unicode-dense text safely over-estimated', () => {
        const unicode = '漢字の差分🙂🚀 Ünïcödé — ✓\n'.repeat(2000);
        for (const profile of ['openai-o200k', 'anthropic-calibrated', 'generic-calibrated'] as const) {
            const estimate = new ReviewTokenEstimator(profile).estimate(unicode);
            assert.ok(estimate >= o200k.encode(unicode).length, profile);
            assert.ok(estimate >= cl100k.encode(unicode).length, profile);
        }
        assert.ok(new ReviewTokenEstimator('anthropic-calibrated').estimate(unicode) >= [...unicode].filter(c => c.charCodeAt(0) >= 0x80).length * 2);
    });

    test('treats special-token text in review input as ordinary text', () => {
        assert.ok(new ReviewTokenEstimator('openai-o200k').estimate('+ const marker = "<|endoftext|>";') > 0);
    });

    test('fits prefixes within the requested token allowance', () => {
        const estimator = new ReviewTokenEstimator('generic-calibrated');
        const length = estimator.fitPrefixLength(code, 5000);
        assert.ok(length > 0 && length < code.length);
        assert.ok(estimator.estimate(code.slice(0, length)) <= 5000);
    });
});

describe('budgeting a realistic large code diff', () => {
    const files = buildLargeDiffFixture();
    const prepared = preparePRDiff(files, 4000000);
    const stats = new ReviewTokenStatsCache();
    const astra = resolveReviewInputCapacity({ agentType: 'codex', model: 'gpt-6-astra' });
    const astraEstimator = () => new ReviewTokenEstimator(astra.tokenizerProfile, stats);

    test('fits files the byte-as-token budget omitted when their estimated cost fits', () => {
        // Previous behavior for this route: 0.98 × 272000 − 24000 = 242,560
        // "tokens" counted as UTF-8 bytes, with the diff pre-capped at
        // 2 characters × 70% of that budget = 339,584 characters.
        const previous = formatPRDiffWithMetadata(files, Math.floor(242560 * 0.7) * 2);
        const previouslyOmitted = previous.omittedFiles.filter(filename => filename !== 'packages/api/mcp/generatedSchema.ts');
        assert.ok(previouslyOmitted.length >= 10, `expected the old cap to omit source files, got ${previouslyOmitted.length}`);

        // The new ceiling is lower than the old number, so any gain comes from
        // counting tokens, not from raising the limit.
        const ceiling = resolveReviewInputCeiling(astra.safeInputTokens, { percent: 100 }).ceiling;
        assert.ok(ceiling < 242560);
        const result = buildReviewPromptWithinBudget(reviewOptions(), ceiling, ANALYSIS_SUFFIX, {
            preparedDiff: prepared,
            estimator: astraEstimator(),
        });

        assert.deepEqual(result.budgetOmittedFiles, []);
        for (const filename of previouslyOmitted) assert.ok(result.prompt.includes(`## ${filename} (`), filename);
        assert.ok(result.estimatedTokens <= ceiling);
        assert.ok(o200k.encode(`${result.prompt}${ANALYSIS_SUFFIX}`).length <= ceiling);
        assert.ok(result.prompt.length > 400000, 'far more review input than the old 242,560-character ceiling');
        // GitHub never supplied this patch; no budget can recover it.
        assert.deepEqual(result.missingPatchFiles, ['packages/api/mcp/generatedSchema.ts']);
        assert.ok(result.prompt.includes('GitHub supplied no patch content; a larger review budget cannot recover these (1):'));
    });

    test('trims an over-budget diff deterministically and discloses the omission', () => {
        const ceiling = resolveReviewInputCeiling(astra.safeInputTokens, { percent: 30 }).ceiling;
        const build = () => buildReviewPromptWithinBudget(reviewOptions({
            fileContents: 'export const unchanged = true;\n'.repeat(5000),
            instructions: 'Focus on authorization boundaries.',
        }), ceiling, ANALYSIS_SUFFIX, { preparedDiff: prepared, estimator: astraEstimator() });
        const first = build();
        const second = build();

        assert.equal(first.prompt, second.prompt);
        assert.ok(first.estimatedTokens <= ceiling);
        assert.ok(first.budgetOmittedFiles.length > 0);
        assert.ok(first.prDiffTruncated);
        assert.deepEqual(first.truncatedSections, ['comment history', 'changed file contents', 'PR diff']);
        assert.ok(first.prompt.includes('Did not fit the review context budget'));
        assert.ok(!first.budgetOmittedFiles.includes('packages/api/mcp/generatedSchema.ts'));
        assert.deepEqual(first.missingPatchFiles, ['packages/api/mcp/generatedSchema.ts']);
        // Objective, request, operator instructions and the output contract survive.
        assert.ok(first.prompt.includes('IMPLEMENT authenticated MCP tools for ProPR chat control.'));
        assert.ok(first.prompt.includes('/review please check the MCP implementation'));
        assert.ok(first.prompt.includes('Focus on authorization boundaries.'));
        for (const section of MANDATORY_SECTIONS) assert.ok(first.prompt.includes(section));
    });

    test('lets each mixed reviewer use its own capacity from the same untrimmed diff', () => {
        const larger = preparePRDiff(buildLargeDiffFixture(56, 260), 4000000);
        const opus = resolveReviewInputCapacity({ agentType: 'claude', model: 'claude-opus-5-5' });
        const small = buildReviewPromptWithinBudget(reviewOptions(), astra.safeInputTokens, ANALYSIS_SUFFIX, {
            preparedDiff: larger, estimator: astraEstimator(),
        });
        const large = buildReviewPromptWithinBudget(reviewOptions(), opus.safeInputTokens, ANALYSIS_SUFFIX, {
            preparedDiff: larger, estimator: new ReviewTokenEstimator(opus.tokenizerProfile, stats),
        });

        assert.ok(small.budgetOmittedFiles.length > 0, 'the smaller reviewer trims its own prompt');
        assert.deepEqual(large.budgetOmittedFiles, [], 'the larger reviewer is not limited by the smaller one');
        assert.ok(small.estimatedTokens <= astra.safeInputTokens);
        assert.ok(large.estimatedTokens <= opus.safeInputTokens);
    });

    test('counts the analysis runtime suffix inside the ceiling', () => {
        const withoutSuffix = buildReviewPromptWithinBudget(reviewOptions(), 50000, '', { preparedDiff: prepared, estimator: astraEstimator() });
        const withSuffix = buildReviewPromptWithinBudget(reviewOptions(), 50000, ANALYSIS_SUFFIX, { preparedDiff: prepared, estimator: astraEstimator() });
        assert.ok(withSuffix.estimatedTokens <= 50000);
        assert.ok(withSuffix.budgetOmittedFiles.length >= withoutSuffix.budgetOmittedFiles.length);
        assert.ok(withSuffix.sectionTokens.scaffold > withoutSuffix.sectionTokens.scaffold);
    });
});

describe('ranking files when the diff is cut', () => {
    // Source and test files of the same size: same patch, paths padded to the same length.
    const pad = (name: string) => `${'p'.repeat(40 - name.length)}/${name}`;
    const sameSize = (name: string): PRFile => ({ filename: pad(name), status: 'modified', additions: 40, deletions: 0, patch: buildFixtureFile(7, 40).patch });
    const source = ['src/plugins/catalog.ts', 'src/webhook/parser.ts', 'src/runtime/loader.ts'].map(pad);
    const tests = ['test/catalog.test.ts', 'test/fixtures/a.json', 'src/__tests__/aa.ts'].map(pad);
    const files = [...tests, ...source].map(name => sameSize(name.slice(name.indexOf('/') + 1)));
    const prepared = preparePRDiff(files, 4_000_000);
    const options = reviewOptions({ commentHistory: '' });
    const build = (budget: number, recentFiles?: Set<string>) => buildReviewPromptWithinBudget(options, budget, ANALYSIS_SUFFIX, {
        preparedDiff: recentFiles ? { ...prepared, recentFiles } : prepared,
    });
    const full = build(1_000_000);
    const step = Math.ceil(o200k.encode(prepared.files[0].section).length / 3);
    // Budgets from the full prompt down to one that keeps no file.
    const budgets = Array.from({ length: 24 }, (_, index) => full.estimatedTokens - index * step);
    const lastSource = prepared.files.map(file => file.filename).filter(name => source.includes(name)).at(-1)!;

    test('keeps every runtime source file before any test file of equal size', () => {
        assert.deepEqual(prepared.files.slice(0, source.length).map(file => file.filename).sort(), [...source].sort());
        let sawCutBetweenTiers = false;
        for (const budget of budgets) {
            const { budgetOmittedFiles } = build(budget);
            const keptTest = tests.some(name => !budgetOmittedFiles.includes(name));
            const omittedSource = source.some(name => budgetOmittedFiles.includes(name));
            assert.ok(!(keptTest && omittedSource), `budget ${budget}: a test file is kept while a source file is omitted`);
            if (!omittedSource && tests.every(name => budgetOmittedFiles.includes(name))) sawCutBetweenTiers = true;
        }
        assert.ok(sawCutBetweenTiers, 'some budget keeps exactly the source files');
    });

    test('keeps a runtime source file changed since the previous review before one that was not', () => {
        const recent = new Set([lastSource]);
        let sawPreference = false;
        let sawSizeOrderCut = false;
        for (const budget of budgets) {
            const plain = build(budget).budgetOmittedFiles;
            const ranked = build(budget, recent).budgetOmittedFiles;
            const omittedOtherSource = source.some(name => name !== lastSource && ranked.includes(name));
            if (ranked.includes(lastSource)) assert.ok(source.every(name => ranked.includes(name)), `budget ${budget}: the recent file is cut before an unchanged one`);
            // Tests are still cut first, recent or not.
            if (source.some(name => !ranked.includes(name))) assert.ok(tests.every(name => ranked.includes(name)) || !source.some(name => ranked.includes(name)));
            if (omittedOtherSource && !ranked.includes(lastSource)) sawPreference = true;
            if (plain.includes(lastSource) && source.some(name => !plain.includes(name))) sawSizeOrderCut = true;
        }
        assert.ok(sawSizeOrderCut, 'by size order alone the last source file is cut first');
        assert.ok(sawPreference, 'with recency the changed source file is kept over an unchanged one');
    });

    test('a diff that fits the budget produces the same prompt with or without recently changed files', () => {
        const ranked = build(1_000_000, new Set([lastSource, tests[0]]));
        assert.deepEqual(ranked.budgetOmittedFiles, []);
        assert.equal(ranked.prompt, full.prompt);
    });
});
