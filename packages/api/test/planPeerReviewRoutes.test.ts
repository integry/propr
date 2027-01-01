import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import { closeConnection } from '@propr/core';
import { listPlanRevisions } from '../routes/plannerHelpers/planRevisions.js';
import { createToolCatalog, type ToolDeps } from '../mcp/tools.js';
import type { McpPolicy, McpPrincipal } from '../mcp/policy.js';

after(closeConnection);

const draftId = '11111111-1111-4111-8111-111111111111';
const plan = (...titles: string[]) => JSON.stringify(titles.map(title => ({ title, body: `${title} body`, implementation: `${title} steps` })));
async function setup(t: { after: (fn: () => Promise<void>) => void }): Promise<Knex> {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
  await db('task_drafts').insert({ draft_id: draftId, user_id: '123', repository: 'acme/repo', status: 'review', plan_json: plan('Original') });
  return db;
}
const setDraft = (db: Knex, update: Record<string, unknown>) => db('task_drafts').where({ draft_id: draftId }).update(update);
const draft = (db: Knex) => db('task_drafts').where({ draft_id: draftId }).first();

test('generation completion snapshots the generated plan and attributes peer refinement', async t => {
  const { persistGenerationCompletion } = await import('../../core/src/services/taskPlanningService.js');
  const database = await setup(t);
  const runId = 'peer-review';
  const trace = JSON.stringify({ runId, steps: [] });
  await setDraft(database, { status: 'generating', generation_trace: trace, plan_json: null });
  assert.equal(await persistGenerationCompletion({ database, draftId, runId, expectedTrace: trace,
    initialPlan: JSON.parse(plan('Original')), updates: { status: 'review', plan_json: plan('Improved'), context_config: '{}' } }), true);
  const [snapshot] = await listPlanRevisions(database, draftId);
  assert.deepEqual(snapshot.titles, ['Original']);
  assert.equal(snapshot.cause, 'generation');
  assert.equal((await draft(database)).plan_cause, 'refinement');
});

test('a committed generation receipt permits the actual refinement or publication admission without the lost outer finally', async t => {
  const { persistGenerationCompletion } = await import('../../core/src/services/taskPlanningService.js');
  const { withPlannerRuntimeEvidence, witnessPlannerRuntime } = await import('../../core/src/agents/runtime/plannerRuntimeEvidence.js');
  const { claimDraftOperation } = await import('../routes/plannerHelpers/operationGuard.js');
  const { claimDraftPublication } = await import('@propr/core');
  const database = await setup(t);
  for (const action of ['refine', 'publish'] as const) {
    await database('mcp_records').delete();
    await setDraft(database, { status: 'draft', plan_json: null, generation_trace: null, refinement_result: null, context_config: '{}' });
    const runId = `generate-before-${action}`;
    const trace = JSON.stringify({ runId, steps: [] });
    assert.equal(await claimDraftOperation(database, draftId, 'generating', { runId, updates: { generation_trace: trace } }), true);
    await withPlannerRuntimeEvidence(draftId, runId, async () => {
      await witnessPlannerRuntime(async (observe, starting) => {
        starting(); const result = { exitCode: 0 };
        await observe(result, async () => true); return result;
      }, async () => {}, () => {});
      assert.equal(await persistGenerationCompletion({ database, draftId, runId, expectedTrace: trace,
        updates: { status: 'review', plan_json: plan('Generated'), context_config: '{}' } }), true);
    });
    if (action === 'refine') assert.equal(await claimDraftOperation(database, draftId, 'refining', { runId: 'refine-after-crash' }), true);
    else assert.equal((await claimDraftPublication(database, draftId, '123', { token: 'publish-after-crash' })).alreadyExecuted, false);
  }
});

test('on-demand panel claims the exact revision before spend, uses stored base and preserves outgoing revision', async t => {
  const { createPeerReviewHandler } = await import('../routes/plannerActionHandlers.js');
  const { planDigest, planAuthorModels } = await import('@propr/core');
  const database = await setup(t);
  const original = JSON.parse(plan('Original generated plan'));
  await setDraft(database, { plan_json: JSON.stringify(original), plan_cause: 'generation',
    context_config: JSON.stringify({ baseBranch: 'release', generationModel: 'writer:model' }),
    generation_trace: JSON.stringify({ steps: [{ name: 'llm', status: 'completed', data: {
      authorModels: ['fallback:actual-model'], planDigest: planDigest(original),
    } }] }),
  });
  const expectedRevision = (await draft(database)).mcp_revision;
  let runs = 0;
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const handler = createPeerReviewHandler(database, {
    resolveMetadataToken: async () => 'synthetic-token', verifyRepositoryAccess: async () => {},
    setupRepository: async input => {
      assert.equal(input.baseBranch, 'release');
      assert.equal((await draft(database)).status, 'refining');
      return { worktreePath: 'repo', authToken: 'synthetic-token', repository: 'acme/repo' };
    },
    readSettings: async () => ({ planner_generation_model: 'writer:model' }),
    review: async input => {
      assert.equal(input.generationModel, 'writer:model');
      assert.deepEqual(input.authorModels, ['fallback:actual-model']);
      runs++;
      enter();
      await gate;
      await input.assertCurrent?.();
      return { plan: JSON.parse(plan('Peer revised')), cycles: [{ summary: 'Revised task' }], authorModels: ['fallback:actual-model', 'refiner:new-model'] };
    },
  });
  const call = async (userId = '123', revision = expectedRevision) => {
    let status = 200;
    const res = { status(code: number) { status = code; return res; }, json() { return res; } };
    await handler({ params: { id: draftId }, user: { id: userId }, body: { expectedRevision: revision } } as never, res as never);
    return status;
  };
  assert.equal(await call('456'), 403);
  assert.equal(await call(), 202);
  await entered;
  // A concurrent request may know even the revision after the operation claim.
  assert.equal(await call('123', (await draft(database)).mcp_revision), 409);
  const runId = JSON.parse((await draft(database)).refinement_result).runId;
  finish();
  await waitForPeerStop(database, runId);
  const row = await draft(database);
  assert.equal(row.status, 'review');
  assert.equal(row.plan_cause, 'refinement');
  assert.match(row.generation_trace, /Revised task/);
  assert.deepEqual(planAuthorModels(row.generation_trace, JSON.parse(row.plan_json)), ['fallback:actual-model', 'refiner:new-model']);
  assert.deepEqual((await listPlanRevisions(database, draftId))[0].titles, ['Original generated plan']);
  assert.equal(await call(), 409, 'same old revision cannot launch again');
  assert.equal(runs, 1);
});

test('abort fences a peer panel result and refuses retry until the prior execution exits', async t => {
  const { createPeerReviewHandler, createGenerateHandler, createRefineHandler } = await import('../routes/plannerActionHandlers.js');
  const { createAbortRefinementHandler } = await import('../routes/plannerAbortHandlers.js');
  const { planDigest } = await import('@propr/core');
  const database = await setup(t);
  const original = JSON.parse(plan('Original'));
  await setDraft(database, { initial_prompt: 'Synthetic brief', plan_json: JSON.stringify(original), generation_trace: JSON.stringify({ steps: [
    { name: 'llm', status: 'completed', data: { authorModels: ['actual:model'], planDigest: planDigest(original) } },
  ] }) });
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let runs = 0;
  const handler = createPeerReviewHandler(database, {
    resolveMetadataToken: async () => 'synthetic-token', verifyRepositoryAccess: async () => {},
    setupRepository: async () => ({ worktreePath: 'repo', authToken: 'synthetic-token', repository: 'acme/repo' }),
    readSettings: async () => ({ planner_generation_model: 'writer:model' }),
    review: async () => {
      runs++; enter(); await gate;
      return { plan: JSON.parse(plan('Unsafe late result')), cycles: [], authorModels: ['actual:model'] };
    },
  });
  const call = async (fn: typeof handler, body: Record<string, unknown>) => {
    let code = 200;
    const res = { status(status: number) { code = status; return res; }, json() { return res; } };
    await fn({ params: { id: draftId }, body, user: { id: '123' } } as never, res as never);
    return code;
  };
  assert.equal(await call(handler, { expectedRevision: (await draft(database)).mcp_revision }), 202);
  await entered;
  const runId = JSON.parse((await draft(database)).refinement_result).runId;
  const abort = createAbortRefinementHandler(database, {
    setAbortSignal: async (id, run) => { assert.equal(id, draftId); assert.equal(run, runId); },
    clearAbortSignal: async () => {},
  });
  assert.equal(await call(abort, { draftId, expectedRunId: runId }), 200);
  assert.equal(await call(handler, { expectedRevision: (await draft(database)).mcp_revision }), 409);
  let generationRuns = 0;
  let setupRuns = 0;
  const normalDeps = {
    resolveMetadataToken: async () => 'synthetic-token',
    verifyRepositoryAccess: async () => {},
    hasRunningContainer: async () => false,
    setupRepository: async () => { setupRuns++; return { worktreePath: 'repo', authToken: 'synthetic-token', repository: 'acme/repo' }; },
    runGeneration: async () => { generationRuns++; },
  };
  const generate = createGenerateHandler(database, normalDeps);
  const refine = createRefineHandler(database, normalDeps);
  assert.equal(await call(generate, { draftId, generationModel: 'writer:model' }), 409);
  assert.equal(await call(refine, { draftId, plan: original, instruction: 'Revise', generationModel: 'writer:model' }), 409);
  assert.equal(setupRuns, 0);
  assert.equal(generationRuns, 0);
  assert.equal(runs, 1);
  finish();
  await waitForPeerStop(database, runId);
  assert.equal((await draft(database)).plan_json, JSON.stringify(original));
  assert.ok(await database('mcp_records').where({ kind: 'planner_stop', id: runId }).first());
  assert.equal(await call(generate, { draftId, generationModel: 'writer:model' }), 202);
  assert.equal(generationRuns, 1, 'normal generation may start after the exact peer stop receipt');
});

async function waitForPeerStop(database: Knex, runId: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await database('mcp_records').where({ kind: 'planner_stop', id: runId }).first()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Peer review did not record terminal execution evidence');
}

test('MCP peer review requires an exact revision and stale/unknown drafts do not enter repository preparation', async t => {
  const database = await setup(t);
  const deps: ToolDeps = { db: database, policy: {} as McpPolicy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never };
  const tool = createToolCatalog(deps).find(candidate => candidate.name === 'peer_review_plan')!;
  const args = { repository: 'acme/repo', planId: draftId, idempotencyKey: 'peer-review' };
  assert.equal(tool.schema.safeParse(args).success, false);
  const revision = (await draft(database)).mcp_revision;
  // No model, repository access, or token is available to this fixture. The
  // on-demand entry point refuses an unverifiable author or stale revision first.
  for (const expectedRevision of [revision, revision + 1]) {
    await assert.rejects(() => tool.run({
      principal: { user: { id: '123' } } as McpPrincipal,
      args: tool.schema.parse({ ...args, expectedRevision }),
    } as never), error => (error as { status?: number }).status === 409);
  }
  assert.equal((await draft(database)).status, 'review');
  assert.equal(await database('mcp_records').where({ kind: 'planner_operation' }).first(), undefined);
});

test('ordinary refinement abort does not permit a peer review until that exact ordinary run stops', async t => {
  const { createPeerReviewHandler } = await import('../routes/plannerActionHandlers.js');
  const { createAbortRefinementHandler } = await import('../routes/plannerAbortHandlers.js');
  const { claimDraftOperation } = await import('../routes/plannerHelpers/operationGuard.js');
  const { planDigest, recordPlannerStop } = await import('@propr/core');
  const database = await setup(t);
  const original = JSON.parse(plan('Original'));
  await setDraft(database, { plan_json: JSON.stringify(original), generation_trace: JSON.stringify({ steps: [
    { name: 'llm', status: 'completed', data: { authorModels: ['actual:model'], planDigest: planDigest(original) } },
  ] }) });
  const runId = 'ordinary-refinement-run';
  assert.equal(await claimDraftOperation(database, draftId, 'refining', { runId,
    updates: { refinement_result: JSON.stringify({ runId, status: 'in_progress' }) } }), true);
  let reviewRuns = 0;
  const peer = createPeerReviewHandler(database, {
    resolveMetadataToken: async () => 'synthetic-token', verifyRepositoryAccess: async () => {},
    setupRepository: async () => ({ worktreePath: 'repo', authToken: 'synthetic-token', repository: 'acme/repo' }),
    readSettings: async () => ({ planner_generation_model: 'writer:model' }),
    review: async input => { reviewRuns++; return { plan: input.plan, cycles: [], authorModels: input.authorModels }; },
  });
  const abort = createAbortRefinementHandler(database, { setAbortSignal: async () => {}, clearAbortSignal: async () => {} });
  async function call(fn: typeof peer, body: Record<string, unknown>) {
    let code = 200;
    const res = { status(status: number) { code = status; return res; }, json() { return res; } };
    await fn({ params: { id: draftId }, body, user: { id: '123' } } as never, res as never);
    return code;
  }
  assert.equal(await call(abort, { draftId, expectedRunId: runId }), 200);
  assert.equal(await call(peer, { expectedRevision: (await draft(database)).mcp_revision }), 409);
  assert.equal(reviewRuns, 0);
  await recordPlannerStop(database, draftId, runId);
  assert.equal(await call(peer, { expectedRevision: (await draft(database)).mcp_revision }), 202);
  const peerRun = JSON.parse((await draft(database)).refinement_result).runId;
  await waitForPeerStop(database, peerRun);
  assert.equal(reviewRuns, 1);
});
