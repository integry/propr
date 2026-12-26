import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
import pino from 'pino';

// Only in-memory synthetic summary metadata; actual context builders and
// callers, with no repository files, network, or provider/model invocations.
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(() => db.destroy());
const repository = 'fixture/sample_repo';
const reference = 'fixture/reference_repo';
const log = pino({ level: 'silent' });
await db.schema.createTable('file_summaries', table => {
  table.text('path'); table.text('branch'); table.text('summary'); table.text('commit_hash'); table.primary(['path', 'branch']);
});
await db.schema.createTable('directory_summaries', table => {
  table.text('path'); table.text('branch'); table.text('summary'); table.text('hash'); table.primary(['path', 'branch']);
});
async function file(repo: string, branch: string, name: string, summary: string) {
  await db('file_summaries').insert({ path: `${repo}/${name}`, branch, summary, commit_hash: 'fixture' });
}
async function dir(repo: string, branch: string, name: string, summary: string) {
  await db('directory_summaries').insert({ path: `${repo}/${name}`, branch, summary, hash: 'fixture' });
}
await file(repository, 'HEAD', 'src/common.ts', 'Default ordinary file.');
await dir(repository, 'HEAD', 'src', 'Default ordinary directory.');
await file(repository, 'release', 'src/common.ts', 'Release ordinary file.');
await file(repository, 'release', 'src/only-release.ts', 'Release extra file.');
await dir(repository, 'release', 'src', 'Release ordinary directory.');
await dir(repository, 'directory-only', 'src', 'Directory-only index.');
await file(repository, 'file-only', 'src/part.ts', 'File-only index.');
await file(reference, 'main', 'README.md', 'Reference default-like main index.');
await file(reference, 'release', 'README.md', 'Reference other index.');

await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/config/modelLimits.js', { namedExports: { MODEL_LIMITS: { default: 10_000 }, TIKTOKEN_TO_CLAUDE_RATIO: 1, CODEX_CLI_CONTEXT_LIMIT: 272_000 } });
const { buildSummaryContext, loadSummaryContextRows, summaryFallbackNotice } = await import('../packages/core/src/services/relevance/contextBuilder.js');

const prompts: string[] = [];
await mock.module('@propr/core', { namedExports: {
  buildSummaryContext,
  runLightweightLLMAnalysis: async ({ prompt, executionType }: { prompt: string; executionType: string }) => {
    prompts.push(prompt);
    return executionType === 'repo-improvements' ? JSON.stringify([{ title: 'Ordinary suggestion', description: 'Ordinary fixture' }]) : 'Ordinary reply';
  },
  getGitHubInstallationToken: async () => 'unused-fixture-token', ensureRepoCloned: async () => '/unused-fixture-path',
  generateCorrelationId: () => 'fixture', loadSettings: async () => ({}), getEffectiveTokenLimit: () => 10_000,
  estimateLlmDuration: async () => ({ estimatedDurationMs: 1, isHistoricalEstimate: false }), estimateTokens: () => 1,
  getMessagesForRepository: async () => [], saveMessage: async () => undefined,
  saveMessagesForRepository: async () => undefined, ChatMessageConflictError: class extends Error {},
  deleteMessage: async () => undefined,
  clearMessagesForRepository: async () => 0, resolveConfiguredModel: async () => 'fixture-model', parseLlmJson: JSON.parse,
} });
const { createRepoChatRoutes } = await import('../packages/api/routes/repoChatRoutes.js');
const { generateRepoImprovements } = await import('../packages/api/services/repoImprovements.js');

await mock.module('../packages/core/src/utils/tokenCalculation.js', { namedExports: { estimateTokens: () => 1 } });
await mock.module('../packages/core/src/utils/llmEstimation.js', { namedExports: { estimateLlmDuration: async () => ({ estimatedDurationMs: 1, isHistoricalEstimate: false, sampleCount: 0 }) } });
await mock.module('../packages/core/src/services/relevanceService.js', { namedExports: { findRelevantFiles: async () => ({ files: [] }) } });
await mock.module('../packages/core/src/agents/AgentRegistry.js', { namedExports: { getAgentRegistry: () => ({ ensureInitialized: async () => undefined, getDefaultAgent: () => ({ config: { defaultModel: 'fixture' } }) }) } });
await mock.module('../packages/core/src/services/context/index.js', { namedExports: { generateContext: async () => ({ includedFiles: [], totalTokens: 1, context: '<fixture />', fileTokenCounts: {} }), ContextTokenLimitError: class extends Error {} } });
await mock.module('../packages/core/src/services/relevance/fileReferenceParser.js', { namedExports: { parseFileReferences: async () => ({ cleanedPrompt: 'Ordinary prompt' }), getResolvedPaths: () => [] } });
await mock.module('../packages/core/src/config/modelAliases.js', { namedExports: { NoDefaultModelConfiguredError: class extends Error {} } });
await mock.module('../packages/core/src/services/planning/branchOperations.js', { namedExports: { checkoutBranch: async () => undefined } });
await mock.module('../packages/core/src/services/planning/traceService.js', { namedExports: { updateTrace: async () => undefined } });
await mock.module('../packages/core/src/services/planning/previewUtils.js', { namedExports: { estimateContextGatheringDuration: () => 1 } });
// Use a fake context assembler and token check to test the generation caller,
// including both summary sections, without loading model/provider dependencies.
await mock.module('../packages/core/src/services/planning/index.js', { namedExports: {
  validatePromptTokens: async () => ({ valid: true, tokenCount: 1 }), CLAUDE_CODE_OVERHEAD: 0, CHARS_PER_TOKEN: 3,
  PlanningFailedError: class extends Error {}, buildFullContext: ({ fileSummaries, smartSummaries }: { fileSummaries: string; smartSummaries: string }) => `${fileSummaries}\n${smartSummaries}`,
  getModelHardLimit: () => 100_000, getRawInputCharLimit: () => null,
} });
await mock.module('../packages/core/src/services/taskPlanning/additionalContext.js', { namedExports: { generateAdditionalContextIfNeeded: async () => ({}) } });
const { regenerateContext } = await import('../packages/core/src/services/planning/contextRegeneration.js');
const { generateContextWithRetry } = await import('../packages/core/src/services/taskPlanning/contextGeneration.js');

await mock.module('../packages/core/src/services/relevance/summaryMinerMetrics.js', { namedExports: { logSummarizationCall: async () => undefined } });
await mock.module('../packages/core/src/config/modelCatalogView.js', { namedExports: { catalogModel: () => ({ maxTokens: 100 }) } });
await mock.module('../packages/core/src/utils/llmLogger.js', { namedExports: { persistLlmLog: async () => undefined, createLlmLogFromAnalysis: () => ({}) } });
await mock.module('../packages/core/src/services/relevance/contextAnalysisConfig.js', { namedExports: { resolveContextAnalysisTimeoutMs: () => 1 } });
await mock.module('../packages/core/src/services/syntheticRoutingTypes.js', { namedExports: { exhaustedRouteProviderCost: () => undefined } });
await mock.module('../packages/core/src/agents/agentRunNesting.js', { namedExports: { nestedLaunchGate: () => async (run: () => Promise<unknown>) => run() } });
const { scoreSemanticRelevance } = await import('../packages/core/src/services/relevance/semanticScorer.js');

test('exact branch selection uses only its file and directory summaries; default is HEAD', async () => {
  const selected = await buildSummaryContext({ repoName: repository, branch: 'release' });
  assert.equal(selected.summaryBranch, 'release');
  assert.equal(selected.fileSummaryCount, 2);
  assert.equal(selected.dirSummaryCount, 1);
  assert.ok(selected.context.includes('Release ordinary file.'));
  assert.ok(selected.context.includes('Release extra file.'));
  assert.ok(!selected.context.includes('Default ordinary'));
  const defaultContext = await buildSummaryContext({ repoName: repository });
  assert.equal(defaultContext.summaryBranch, 'HEAD');
  assert.ok(defaultContext.context.includes('Default ordinary file.'));
  assert.ok(!defaultContext.context.includes('Release ordinary'));
});

test('summary context and scoring keep exact nonempty Unicode branches distinct from similarly named indexes', async () => {
  const repoName = 'fixture/exact_context';
  const branch = 'main\u00a0';
  await file(repoName, 'HEAD', 'src/common.ts', 'Default summary.');
  await file(repoName, 'main', 'src/common.ts', 'Plain branch summary.');
  await file(repoName, branch, 'src/common.ts', 'Unicode branch summary.');
  await dir(repoName, branch, 'src', 'Unicode directory summary.');
  const snapshot = await loadSummaryContextRows({ repoName, branch });
  assert.equal(snapshot.requestedBranch, branch);
  assert.equal(snapshot.summaryBranch, branch);
  assert.equal(summaryFallbackNotice(snapshot), '');
  const context = await buildSummaryContext({ repoName, branch, summarySnapshot: snapshot });
  assert.equal(context.requestedBranch, branch);
  assert.equal(context.summaryBranch, branch);
  assert.ok(context.context.includes('Unicode branch summary.'));
  assert.ok(context.context.includes('Unicode directory summary.'));
  assert.ok(!context.context.includes('Plain branch summary.'));
  assert.ok(!context.context.includes('Default summary.'));
  await assert.rejects(buildSummaryContext({ repoName, branch: 'main', summarySnapshot: snapshot }), /snapshot does not match/);
  for (const absent of [undefined, '']) {
    assert.equal((await buildSummaryContext({ repoName, branch: absent })).summaryBranch, 'HEAD');
  }
  const missing = await buildSummaryContext({ repoName, branch: 'main\u2028' });
  assert.equal(missing.requestedBranch, 'main\u2028');
  assert.equal(missing.summaryBranch, 'HEAD');
  assert.match(missing.context, /Note: summaries are from indexed branch "HEAD"/);

  const delivered: string[] = [];
  const fake = { config: { alias: 'fixture', defaultModel: 'fixture' }, analyze: async (prompt: string) => {
    delivered.push(prompt);
    return { success: true, response: JSON.stringify({ files: [{ path: 'src/common.ts', score: 0.9 }] }), modelUsed: 'fixture' };
  } };
  await scoreSemanticRelevance('Ordinary question', { agent: fake as never, repoName, branch, modelId: 'fixture' });
  assert.ok(delivered.some(prompt => prompt.includes('Unicode branch summary.')));
  assert.ok(delivered.every(prompt => !prompt.includes('Plain branch summary.') && !prompt.includes('Default summary.') && !prompt.includes('summaries are from indexed branch')));
});

test('a requested branch with only one summary kind never fills missing kinds from fallback', async () => {
  const files = await buildSummaryContext({ repoName: repository, branch: 'file-only' });
  assert.equal(files.summaryBranch, 'file-only');
  assert.equal(files.fileSummaryCount, 1);
  assert.equal(files.dirSummaryCount, 0);
  const directories = await buildSummaryContext({ repoName: repository, branch: 'directory-only' });
  assert.equal(directories.summaryBranch, 'directory-only');
  assert.equal(directories.fileSummaryCount, 0);
  assert.equal(directories.dirSummaryCount, 1);
});

test('fallback selects one indexed branch, labels it and accounts for its notice in the token budget', async () => {
  const fallback = await buildSummaryContext({ repoName: repository, branch: 'missing' });
  assert.equal(fallback.summaryBranch, 'HEAD');
  assert.match(fallback.context, /^Note: summaries are from indexed branch "HEAD" because requested branch "missing"/);
  assert.ok(!fallback.context.includes('Release ordinary'));
  const noDefault = await buildSummaryContext({ repoName: reference, branch: 'HEAD' });
  assert.equal(noDefault.summaryBranch, 'main');
  assert.ok(noDefault.context.includes('Reference default-like main index.'));
  assert.ok(!noDefault.context.includes('Reference other index.'));
  const tiny = await buildSummaryContext({ repoName: repository, branch: 'missing', tokenBudget: 10 });
  assert.equal(tiny.context, '');
  assert.equal(tiny.estimatedTokens, 0);
  assert.equal(tiny.truncated, true);
  const limited = await buildSummaryContext({ repoName: repository, branch: 'missing', tokenBudget: 60 });
  assert.ok(limited.context.length <= 180);
  assert.ok(limited.estimatedTokens <= 60);
});

test('an already resolved snapshot retains its selected branch when the desired index becomes available', async () => {
  const snapshot = await loadSummaryContextRows({ repoName: repository, branch: 'new-index' });
  assert.equal(snapshot.summaryBranch, 'HEAD');
  await file(repository, 'new-index', 'src/common.ts', 'New ordinary index.');
  const pinned = await buildSummaryContext({ repoName: repository, branch: 'new-index', summarySnapshot: snapshot });
  assert.equal(pinned.summaryBranch, 'HEAD');
  assert.ok(pinned.context.includes('Default ordinary file.'));
  assert.ok(!pinned.context.includes('New ordinary index.'));
  assert.equal((await buildSummaryContext({ repoName: repository, branch: 'new-index' })).summaryBranch, 'new-index');
  await assert.rejects(buildSummaryContext({ repoName: repository, branch: 'release', summarySnapshot: snapshot }), /snapshot does not match/);
});

test('repository chat forwards the selected branch to actual context construction', async () => {
  let responseStatus = 200;
  const req = { body: { repository, branch: 'release', prompt: 'Ordinary fixture question' } } as Request;
  const res = { status(code: number) { responseStatus = code; return this; }, json() { return this; } } as unknown as Response;
  await createRepoChatRoutes().postChat(req, res);
  assert.equal(responseStatus, 200);
  const prompt = prompts.pop()!;
  assert.ok(prompt.includes('Release ordinary file.'));
  assert.ok(!prompt.includes('Default ordinary'));
});

test('improvements use the target branch and the reference repository own default fallback', async () => {
  const result = await generateRepoImprovements({ repository, branch: 'release', categories: ['code-quality'], referenceRepoId: reference },
    { owner: 'fixture', repoName: 'sample_repo', correlationId: 'fixture' });
  assert.equal(result.success, true);
  const prompt = prompts.pop()!;
  assert.ok(prompt.includes('Release ordinary file.'));
  assert.ok(!prompt.includes('Default ordinary'));
  assert.ok(prompt.includes('Reference default-like main index.'));
  assert.ok(!prompt.includes('Reference other index.'));
});

test('preview forwards its selected base branch', async () => {
  const result = await regenerateContext({ draftId: 'fixture', baseBranch: 'release', worktreePath: '/unused-fixture-path', prompt: 'Ordinary question', manualFiles: [], draft: { repository }, contextModel: 'fixture', compress: false, previewTokenLimit: 10_000, correlatedLogger: log } as never);
  assert.ok(result.smartSummaries?.includes('Release ordinary file.'));
  assert.ok(!result.smartSummaries?.includes('Default ordinary'));
});

test('generation keeps candidate and smart summaries pinned to one fallback branch', async () => {
  const snapshot = await loadSummaryContextRows({ repoName: repository, branch: 'unindexed' });
  assert.equal(snapshot.summaryBranch, 'HEAD');
  assert.ok(summaryFallbackNotice(snapshot).includes('unindexed'));
  const candidateSummaries = snapshot.fileSummaries.map(({ path, summary }) => ({ path, summary }));
  await file(repository, 'unindexed', 'src/common.ts', 'Later ordinary index.');
  const result = await generateContextWithRetry({ worktreePath: '/unused-fixture-path', config: { compress: false, granularity: 'single', contextLevel: 50, tokenLimit: 20_000 },
    relevantFilePaths: candidateSummaries.map(value => value.path), candidateSummaries, summarySnapshot: snapshot, budgets: { summaryTokenCost: 1_000, smartSummaryBudget: 1_000, additionalContextBudget: 0, repomixTokenLimit: 5_000 }, base64Images: [], draft: { repository, initial_prompt: 'Ordinary question' }, draftId: 'fixture', runId: 'fixture', githubToken: 'unused-fixture-token', generationModel: 'fixture', correlatedLogger: log } as never);
  assert.equal(result.fullContext.match(/Default ordinary file\./g)?.length, 2);
  assert.ok(!result.fullContext.includes('Later ordinary index.'));
  assert.equal(result.fullContext.match(/requested branch "unindexed"/g)?.length, 2);
});


test('semantic scoring shares branch selection and labels every fallback chunk', async () => {
  const delivered: string[] = [];
  const fake = { config: { alias: 'fixture', defaultModel: 'fixture' }, analyze: async (prompt: string) => {
    delivered.push(prompt);
    return { success: true, response: JSON.stringify({ files: [{ path: 'src/common.ts', score: 0.9 }] }), modelUsed: 'fixture' };
  } };
  const fallbackScores = await scoreSemanticRelevance('Ordinary question', { agent: fake as never, repoName: repository, branch: 'missing', modelId: 'fixture' });
  assert.deepEqual(fallbackScores, [{ path: 'src/common.ts', score: 0.9, reason: 'semantic' }]);
  assert.ok(delivered.length > 1);
  for (const prompt of delivered) {
    const context = prompt.split('CODEBASE SUMMARY:\n')[1].split('\n\nTASK:')[0];
    assert.ok(context.length <= 180, `summary context is ${context.length} characters`);
    assert.ok(context.startsWith('Note: summaries are from indexed branch "HEAD"'));
    assert.ok(!context.includes('Release ordinary'));
    assert.match(context, /\n(?:DIR|FILE) [^\n]+/);
  }
  delivered.length = 0;
  const exactScores = await scoreSemanticRelevance('Ordinary question', { agent: fake as never, repoName: repository, branch: 'release', modelId: 'fixture' });
  assert.deepEqual(exactScores, fallbackScores);
  assert.ok(delivered.length > 0);
  assert.ok(delivered.some(prompt => prompt.includes('Release ordinary file.')));
  assert.ok(delivered.every(prompt => !prompt.includes('summaries are from indexed branch')));
});

test('semantic chunks truncate only summary text and skip labels or notices that cannot fit', async () => {
  const longRepo = 'fixture/context_budget';
  await file(longRepo, 'HEAD', 'src/long.ts',
    'An ordinary longer description of how the example component renders a list of items and displays their settings in a small form.');
  await file(longRepo, 'HEAD', 'components/example-settings-with-a-long-file-name/subcomponents/ordinary-configuration-component.ts', 'An ordinary entry.');
  const delivered: string[] = [];
  const fake = { config: { alias: 'fixture', defaultModel: 'fixture' }, analyze: async (prompt: string) => {
    delivered.push(prompt);
    return { success: true, response: JSON.stringify({ files: [] }), modelUsed: 'fixture' };
  } };
  await scoreSemanticRelevance('Ordinary question', { agent: fake as never, repoName: longRepo, branch: 'missing', modelId: 'fixture' });
  assert.equal(delivered.length, 1);
  const context = delivered[0].split('CODEBASE SUMMARY:\n')[1].split('\n\nTASK:')[0];
  assert.ok(context.length <= 180);
  assert.match(context, /FILE src\/long.ts: An ordinary .*…\n$/);
  assert.ok(!context.includes('ordinary-configuration-component.ts'));

  delivered.length = 0;
  const longBranch = 'feature/ordinary-work-to-improve-the-example-settings-and-configuration-screen-for-the-demo-application';
  const empty = await scoreSemanticRelevance('Ordinary question', { agent: fake as never, repoName: longRepo, branch: longBranch, modelId: 'fixture' });
  assert.deepEqual(empty, []);
  assert.equal(delivered.length, 0);
});
