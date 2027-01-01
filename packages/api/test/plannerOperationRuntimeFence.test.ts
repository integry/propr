import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import { closeConnection, planDigest, hasOutstandingPlannerOperation, claimDraftPublication, registerAgentRuntime, runAgent, AgentRunSpecBuilder, agentRunNetwork } from '@propr/core';
import { createPeerReviewHandler } from '../routes/plannerActionHandlers.js';
import { createAbortGenerationHandler, createAbortRefinementHandler } from '../routes/plannerAbortHandlers.js';
import { claimDraftOperation } from '../routes/plannerHelpers/operationGuard.js';
import { runBackgroundRefinement } from '../routes/plannerHelpers/refineBackground.js';

after(closeConnection);
const draftId = '19191919-1111-4111-8111-111111111111';
const owner = '123';
const original = [{ id: 'one', title: 'Original task', body: 'Implement it', implementation: 'Change one file.' }];
const draft = (database: Knex) => database('task_drafts').where({ draft_id: draftId }).first();
const stopReceipt = (database: Knex, runId: string) => database('mcp_records').where({ kind: 'planner_stop', id: runId }).first();

// A fake provider with an actual runAgent handle. No Docker or remote service is contacted.
function plannerFixtureRuntime(kind: string, settle: () => Promise<{ exitCode: number }>, liveness: () => string) {
  registerAgentRuntime(kind, () => ({ kind, capabilities: { supportsBindMounts: false, supportsRuntimePackages: true, workspaceTransports: [] },
    start: () => ({ wait: async () => ({ stdout: '', stderr: '', durationMs: 1, ...await settle() }),
      inspect: async () => ({ liveness: liveness() }), release: async () => {} }),
  }) as never);
  const spec = new AgentRunSpecBuilder({ agentType: 'codex', image: 'fixture-image', name: kind, stdin: false,
    workdir: '/', network: agentRunNetwork('bridge'), security: {}, workspace: { mode: 'none' } }).command('fixture').build();
  return () => runAgent({ runtime: kind }, spec, { taskId: draftId, timeout: 1000 });
}

async function call(handler: ReturnType<typeof createPeerReviewHandler> | ReturnType<typeof createAbortRefinementHandler>, body: Record<string, unknown>, userId = owner) {
  let status = 200;
  const res = { status(code: number) { status = code; return res; }, json() { return res; } };
  await handler({ params: { id: draftId }, user: { id: userId }, body } as never, res as never);
  return status;
}

async function waitFor(condition: () => Promise<unknown>, message: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

async function assertHeld(database: Knex, runId: string) {
  assert.equal(await hasOutstandingPlannerOperation(database, draftId), true);
  assert.equal(await stopReceipt(database, runId), undefined);
  await assert.rejects(() => claimDraftPublication(database, draftId, owner, { token: 'must-not-publish' }), error => (error as { code?: string }).code === 'PLANNER_STOP_UNCONFIRMED');
  assert.equal(await claimDraftOperation(database, draftId, 'refining', { runId: 'must-not-respend' }), false);
}

test('actual peer and refinement entry points retain unconfirmed and held abort operations until verified runtime stop', async t => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  await database.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
  await database('task_drafts').insert({ draft_id: draftId, user_id: owner, repository: 'acme/repo', status: 'review', plan_json: JSON.stringify(original) });
  const recovery = createAbortGenerationHandler(database);
  const abort = createAbortRefinementHandler(database, { setAbortSignal: async () => {}, clearAbortSignal: async () => {} });
  for (const action of ['peer', 'refine'] as const) {
    for (const mode of ['unconfirmed', 'stopped', 'abort', 'failed'] as const) {
      await database('mcp_records').delete();
      await database('task_drafts').where({ draft_id: draftId }).update({ status: 'review', plan_json: JSON.stringify(original), refinement_result: null, context_config: '{}', generation_trace: JSON.stringify({ steps: [
        { name: 'llm', status: 'completed', data: { authorModels: ['codex:gpt-5.3-codex'], planDigest: planDigest(original) } },
      ] }) });
      let enter!: () => void;
      let finish!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const gate = new Promise<void>(resolve => { finish = resolve; });
      let live = false;
      let aborted = false;
      const model = plannerFixtureRuntime(`plan-${action}-${mode}`, async () => {
        live = true; enter();
        if (mode === 'abort') await gate;
        if (mode === 'unconfirmed') throw new Error('provider connection lost');
        live = false;
        return { exitCode: mode === 'failed' ? 1 : 0 };
      }, () => live ? 'running' : 'not_found');
      let runId: string;
      let background: Promise<void> | undefined;
      if (action === 'peer') {
        const peer = createPeerReviewHandler(database, {
          resolveMetadataToken: async () => 'synthetic-token', verifyRepositoryAccess: async () => {},
          setupRepository: async () => ({ worktreePath: 'repo', authToken: 'synthetic-token', repository: 'acme/repo' }),
          readSettings: async () => ({ planner_generation_model: 'codex:gpt-5.3-codex' }),
          review: async input => { await model().catch(() => undefined); return { plan: input.plan, cycles: [], authorModels: input.authorModels }; },
        });
        assert.equal(await call(peer, { expectedRevision: (await draft(database)).mcp_revision }), 202);
        runId = JSON.parse((await draft(database)).refinement_result).runId;
      } else {
        runId = `runtime-refine-${mode}`;
        assert.equal(await claimDraftOperation(database, draftId, 'refining', { runId, updates: { refinement_result: JSON.stringify({ runId, status: 'in_progress' }) } }), true);
        background = runBackgroundRefinement({ db: database, draftId, currentPlan: original, instruction: 'Review the plan', generationModel: 'codex:gpt-5.3-codex', correlationId: runId, accessToken: 'synthetic-token', runId }, {
          checkAborted: async () => aborted, getRepoContext: async () => ({ worktreePath: 'repo', authToken: 'synthetic-token', repository: 'acme/repo' }),
          refine: async () => {
            if ((await model()).exitCode !== 0) throw new Error('Provider failed after verified exit');
            return { action: 'answered', summary: 'Done', model: 'codex:gpt-5.3-codex', plan: original } as never;
          },
        });
      }
      await entered;
      if (mode === 'abort') {
        assert.equal(await call(abort, { draftId, expectedRunId: runId }), 200);
        aborted = true;
        assert.equal(live, true);
        await assertHeld(database, runId);
        assert.equal(await call(recovery, { draftId, action: 'confirm-stopped', expectedRunId: runId }), 409);
        await assertHeld(database, runId);
        finish();
      }
      await background;
      await waitFor(async () => (await draft(database)).status === 'review', `${action}/${mode} did not return to Review`);
      if (mode === 'unconfirmed') {
        assert.equal(live, true, `${action}: unresolved provider survives the returned wrapper`);
        await assertHeld(database, runId);
        const confirm = { draftId, action: 'confirm-stopped', expectedRunId: runId };
        assert.equal(await call(recovery, { draftId, action: 'inspect-stop' }), 200);
        assert.equal(await call(recovery, { ...confirm, expectedRunId: undefined }), 400);
        assert.equal(await call(recovery, { ...confirm, expectedRunId: 'stale' }), 409);
        assert.equal(await call(recovery, confirm, 'other-owner'), 409);
        await assertHeld(database, runId);
        live = false; // The owner verified provider shutdown independently.
        assert.equal(await call(recovery, confirm), 200);
        assert.equal(JSON.parse((await stopReceipt(database, runId)).value).confirmedBy, owner);
        assert.equal(await hasOutstandingPlannerOperation(database, draftId), false);
        if (action === 'refine') {
          assert.equal(await claimDraftOperation(database, draftId, 'refining', {
            runId: 'retry', updates: { refinement_result: JSON.stringify({ runId: 'retry' }) },
          }), true);
          const retry = { draftId, expectedRunId: 'retry' };
          assert.equal(await call(recovery, { ...retry, action: 'confirm-stopped' }), 409);
          assert.equal(await call(abort, retry), 200);
          assert.equal(await call(recovery, confirm), 409);
          await assertHeld(database, 'retry');
          assert.equal(await call(recovery, { ...retry, action: 'confirm-stopped' }), 200);
          assert.equal((await claimDraftPublication(database, draftId, owner, { token: 'after-crash' })).alreadyExecuted, false);
        } else {
          assert.equal((await claimDraftPublication(database, draftId, owner, { token: 'publish-recovered' })).alreadyExecuted, false);
        }
      } else {
        await waitFor(() => stopReceipt(database, runId), `${action}/${mode} did not record exact runtime stop`);
        assert.equal(live, false);
        assert.equal(await hasOutstandingPlannerOperation(database, draftId), false);
        if (action === 'refine' && mode === 'failed') {
          assert.equal(JSON.parse((await draft(database)).refinement_result).status, 'failed');
        }
        if (action === 'peer') assert.equal(await claimDraftOperation(database, draftId, 'refining', { runId: `after-${mode}` }), true);
        else assert.equal((await claimDraftPublication(database, draftId, owner, { token: `publish-${mode}` })).alreadyExecuted, false);
      }
    }
  }
});
