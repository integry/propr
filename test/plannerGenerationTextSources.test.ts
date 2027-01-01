import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { AgentTaskOptions, AnalyzeOptions } from '../packages/core/src/agents/types.js';

const root = await mkdtemp(path.join(tmpdir(), 'propr-plan-text-'));
process.env.DB_FILENAME = path.join(root, 'test.sqlite');
process.env.PROPR_PLAN_WORKSPACE_ROOT = path.join(root, 'workspaces');
const { db, closeConnection, runMigrations } = await import('../packages/core/src/db/connection.js');
after(async () => { await closeConnection(); await rm(root, { recursive: true, force: true }); });
await runMigrations();
const publisher = await import('../packages/core/src/utils/eventPublisher.js');
mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { ...publisher, getEventPublisher: () => ({ publishDraftUpdate: async () => true }) } });
const branch = await import('../packages/core/src/services/planning/branchOperations.js');
mock.module('../packages/core/src/services/planning/branchOperations.js', { namedExports: { ...branch, checkoutBaseBranch: async () => {} } });
const utils = await import('../packages/core/src/services/planning/planningUtils.js');
mock.module('../packages/core/src/services/planning/planningUtils.js', { namedExports: { ...utils, findFilesForPlan: async () => [] } });
const context = await import('../packages/core/src/services/context/index.js');
mock.module('../packages/core/src/services/context/index.js', { namedExports: { ...context, generateContext: async () => ({ includedFiles: [], totalTokens: 10, context: '<repo />' }) } });
const summaries = await import('../packages/core/src/services/relevance/contextBuilder.js');
mock.module('../packages/core/src/services/relevance/contextBuilder.js', { namedExports: { ...summaries, loadSummaryContextRows: async ({ repoName, branch }: { repoName?: string; branch?: string }) => ({ repoName, requestedBranch: branch || 'HEAD', summaryBranch: null, fileSummaries: [], dirSummaries: [] }), buildSummaryContext: async () => ({ context: '' }) } });

const { AgentRegistry } = await import('../packages/core/src/agents/AgentRegistry.js');
const { generatePlan, generateContextPreview } = await import('../packages/core/src/services/taskPlanningService.js');
const { AttachmentService } = await import('../packages/core/src/services/attachmentService.js');
const { loadPlannerTextSources } = await import('../packages/core/src/services/planning/plannerTextSources.js');
const { getSafePlannerFailureMessage } = await import('../packages/core/src/services/planning/plannerFailureMessage.js');
const id = '59a31788-f3f6-4134-a269-f5dc4986c3da';
const requirement = 'Add a /status endpoint that returns HTTP 204.';
const item = { id: 'status', title: 'Add status endpoint', body: requirement, implementation: 'Return HTTP 204.', dependsOn: [] };
let deliveredPrompt = '';
const executeTask = async (options: AgentTaskOptions) => {
  deliveredPrompt = options.prompt;
  await writeFile(path.join(options.worktreePath, 'tasks/001.json'), JSON.stringify(item));
  return { success: true };
};
const analysisCalls: string[] = [];
async function analyze(prompt: string, options: AnalyzeOptions) {
  const refining = options.executionType === 'plan-refinement';
  assert.equal((await db('task_drafts').where({ draft_id: options.taskId }).first()).status, 'generating');
  const { createLlmLogFromAnalysis, persistLlmLog } = await import('../packages/core/src/utils/llmLogger.js');
  await persistLlmLog(createLlmLogFromAnalysis({
    executionType: refining ? 'plan-refinement' : 'plan-generation', modelUsed: options.model!,
    success: true, executionTimeMs: 10, costUsd: 0.25, draftId: options.taskId, repository: options.repository,
  }));
  analysisCalls.push(options.model!);
  const finding = { severity: 'major', target: item.id, flaw: 'Missing a regression test', fix: 'Add a status endpoint test' };
  if (refining) assert.match(prompt, /Add a status endpoint test/);
  const result = refining
    ? { action: 'modified', summary: 'Added regression coverage', plan: [{ ...item, title: 'Implement and test status' }] }
    : { score: 55, verdict: 'revise', findings: [finding] };
  return { success: true, modelUsed: options.model, response: JSON.stringify(result) };
}
mock.method(AgentRegistry, 'getInstance', () => ({
  ensureInitialized: async () => {}, getAgentByAlias: () => ({ config: { enabled: true }, analyze }), getDefaultAgent: () => ({ config: { alias: 'codex', defaultModel: 'gpt-5.3-codex' } }), beginRoutingSession: () => ({ successfulModels: ['codex:gpt-5.3-codex'], select: async () => ({ physicalAgentAlias: 'codex', physicalModel: 'gpt-5.3-codex' }), executeTask, analyze }),
} as unknown as AgentRegistry));

test('normal plan generation sends the uploaded Markdown to the file-writing agent and saves the same source in context', async () => {
  await db('task_drafts').insert({ draft_id: id, user_id: 'operator', repository: 'acme/cars', initial_prompt: 'Plan the attached requirements.',
    context_config: JSON.stringify({ generationModel: 'codex:gpt-5.3-codex', granularity: 'single' }),
    generation_trace: JSON.stringify({ steps: [] }), status: 'draft' });
  const temp = path.join(root, 'upload');
  await writeFile(temp, `# Requirements\n\n${requirement}\nLiteral ]]> marker.`);
  const attachment = await AttachmentService.processUpload({
    fieldname: 'file', originalname: 'requirements&notes.md', encoding: '7bit', mimetype: 'text/markdown', size: 64,
    destination: root, filename: 'upload', path: temp,
  }, id, { tempRoot: root, storageRoot: root, fullTextRequired: true });
  const { computeContentHash } = await import('../packages/core/src/services/planning/previewUtils.js');
  const prompt = 'Plan the attached requirements.';
  const config = { generationModel: 'codex:gpt-5.3-codex', granularity: 'single' };
  const cache = { contentHash: computeContentHash({ prompt, baseBranch: 'main', compress: false, manualFiles: [],
    attachmentsJson: JSON.stringify([{ id: attachment.id, storedPath: attachment.storedPath }]) }),
    repomixContext: '<repo />', autoFilePaths: [], includedFiles: [], repomixTokens: 10, smartSummaryTokens: 0, fileTokenCounts: {} };
  await db('task_drafts').where({ draft_id: id }).update({ context_config: JSON.stringify({ ...config, contextCache: cache }) });
  const preview = await generateContextPreview({ draftId: id, worktreePath: root, prompt, granularity: 'single', baseBranch: 'main' });
  assert.ok(preview.stats.attachmentTokens > 0);
  const previewText = (await db('task_drafts').where({ draft_id: id }).first()).generated_context;
  await db('task_drafts').where({ draft_id: id }).update({ context_config: JSON.stringify(config),
    generation_trace: JSON.stringify({ steps: [], runId: id }), status: 'generating' });
  const plan = await generatePlan({ draftId: id, runId: id, worktreePath: root, githubToken: '' });
  assert.equal(plan[0].title, item.title);
  assert.equal(analysisCalls.length, 0);
  const draft = await db('task_drafts').where({ draft_id: id }).first();
  for (const prompt of [previewText, draft.generated_context, deliveredPrompt]) {
    assert.ok(prompt.includes(requirement));
    assert.ok(prompt.includes('name="requirements&amp;notes.md"'));
    assert.ok(prompt.includes('Literal ]]]]><![CDATA[> marker.'));
    assert.ok(!prompt.includes(attachment.storedPath));
  }
  await assert.rejects(loadPlannerTextSources([attachment], 5), /exceed the selected context budget/);
  await assert.rejects(loadPlannerTextSources([{ ...attachment, storedPath: 'not-present/internal-path' }], 1000), error => {
    const message = getSafePlannerFailureMessage(error);
    return /text attachment could not be read/i.test(message) && !message.includes('internal-path');
  });
});

test('legacy head-and-tail attachments require reattachment before preview, generation or import', async () => {
  const { checkPlannerTextSources } = await import('../packages/core/src/services/planning/plannerTextSources.js');
  const { buildPlanImportSource } = await import('../packages/core/src/services/taskPlanning/planImport.js');
  const temp = path.join(root, 'legacy-upload');
  await writeFile(temp, 'α'.repeat(100_001));
  // Generate a genuine legacy file, including the marker and its original offsets.
  const attachment = await AttachmentService.processUpload({
    fieldname: 'file', originalname: 'legacy.md', encoding: '7bit', mimetype: 'text/markdown', size: 200_002,
    destination: root, filename: 'legacy-upload', path: temp,
  }, id, { tempRoot: root, storageRoot: root, persistAttachment: async () => {} });
  await assert.rejects(checkPlannerTextSources(JSON.stringify([attachment]), {
    modelForDraft: async () => 'codex:gpt-5.3-codex', prompt: 'Plan the attached requirements.',
  }), error => /truncated.*reattach/.test(getSafePlannerFailureMessage(error)));
  await assert.rejects(loadPlannerTextSources([attachment], 1_000_000), /truncated.*reattach/);
  await assert.rejects(buildPlanImportSource('', [attachment]), /reattach/);

  await writeFile(attachment.storedPath, 'A complete source can mention ... [TRUNCATED BY PROPR: REMOVED 75001 CHARS] ... as documentation.');
  assert.match((await loadPlannerTextSources([attachment], 1_000_000)).section, /A complete source/);
});

test('generatePlan reviews before completion, revises the plan and accounts for reviewer and refiner spend', async () => {
  const draftId = '3df443a0-5987-43d1-88b6-ea075ef40842';
  const { saveConfig } = await import('../packages/core/src/config/configStore.js');
  await saveConfig('ultrafix_review_models', ['team:reviewer']);
  await saveConfig('synthetic_agents', [{ id: randomUUID(), alias: 'team', defaultModel: 'reviewer',
    models: [{ id: 'reviewer', members: [
      { id: randomUUID(), directAgentAlias: 'codex', model: 'gpt-5.3-codex' },
      // Only catalog-backed physical identities can establish an independent panel.
      { id: randomUUID(), directAgentAlias: 'first', model: 'claude-sonnet-5-6' },
      { id: randomUUID(), directAgentAlias: 'second', model: 'gpt-6.3-astra' },
    ] }],
  }]);
  await db('task_drafts').insert({ draft_id: draftId, user_id: 'operator', repository: 'acme/cars', initial_prompt: requirement,
    context_config: JSON.stringify({ generationModel: 'codex:gpt-5.3-codex', granularity: 'single', peerReview: { enabled: true } }),
    generation_trace: JSON.stringify({ steps: [], runId: draftId }), status: 'generating' });
  const plan = await generatePlan({ draftId, runId: draftId, worktreePath: root, githubToken: '' });
  assert.equal(plan[0].title, 'Implement and test status');
  assert.deepEqual(analysisCalls.slice().sort(), ['claude-sonnet-5-6', 'gpt-5.3-codex', 'gpt-6.3-astra']);
  const draft = await db('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(draft.status, 'review');
  assert.match(draft.generation_trace, /Missing a regression test/);
  const { listPlanRevisions } = await import('../packages/api/routes/plannerHelpers/planRevisions.js');
  assert.deepEqual((await listPlanRevisions(db, draftId))[0].titles, [item.title]);
  const { readPlanSpend } = await import('../packages/core/src/services/taskPlanning/planSpend.js');
  assert.equal((await readPlanSpend(draftId))?.breakdown.planningUsd, 0.75);
});
