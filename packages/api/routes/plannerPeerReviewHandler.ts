import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { preparePlanItemsFromModel } from '@propr/shared';
import { assertDraftPublicationEditable, DraftPublicationError, parseGenerationTrace, reviewPlanPanel, planAuthorModels,
  planDigest, runWithPlannerAbortContext, hasOutstandingPlannerOperation, withPlannerOperationCompletion, generateCorrelationId, loadSettings,
  resolveConfiguredModel, parseExistingContextConfig, type Plan } from '@propr/core';
import { checkDbAndAuth, sendCheckError, verifyDraftOwnership, claimDraftOperation, setupRepoContext, verifyPlannerRepositoryAccess } from './plannerHelpers/index.js';
import { refinementPlanUpdates } from './plannerHelpers/planRevisions.js';
import { validPeerReviewOverride } from './plannerHelpers/validation.js';
import { isValidExpectedRevision, sendPublicationError } from './plannerHelpers/operationResponses.js';
import { handleGitHubRepositoryAccessError, resolveGitHubMetadataToken, verifyGitHubRepositoryAccess } from '../githubMetadataAuth.js';

interface PeerReviewDeps {
  resolveMetadataToken?: typeof resolveGitHubMetadataToken;
  verifyRepositoryAccess?: typeof verifyGitHubRepositoryAccess;
  setupRepository?: typeof setupRepoContext;
  review?: typeof reviewPlanPanel;
  readSettings?: typeof loadSettings;
}
function requiredExpectedRevision(value: unknown): boolean { return value !== undefined && isValidExpectedRevision(value); }
function matchesRequestedRevision(row: Record<string, unknown>, expectedRevision: unknown): boolean { return row.status === 'review' && row.mcp_revision === expectedRevision; }
function knownPlanAuthors(trace: unknown, plan: Plan) { return Array.isArray(plan) && plan.length ? planAuthorModels(trace, plan) : undefined; }

/** On-demand review shares the refinement abort lifecycle, but claims the exact
 * visible revision before preparing the workspace or running a model. */
export function createPeerReviewHandler(db: Knex, deps: PeerReviewDeps = {}) {
  return async (req: Request, res: Response) => {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    const draftId = String(req.params.id);
    const userId = req.user!.id;
    const expectedRevision = req.body?.expectedRevision;
    if (!requiredExpectedRevision(expectedRevision)) {
      res.status(400).json({ error: 'expectedRevision must be a nonnegative integer' }); return;
    }
    const ownership = await verifyDraftOwnership(db, draftId, userId, [
      'repository', 'plan_json', 'context_config', 'generated_context', 'initial_prompt', 'status', 'mcp_revision', 'generation_trace',
    ]);
    if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
    const row = ownership.draft!;
    if (!matchesRequestedRevision(row, expectedRevision)) {
      res.status(409).json({ error: 'Draft must be in review at the requested revision' }); return;
    }

    const repository = String(row.repository);
    const runId = generateCorrelationId();
    const claimMeta = JSON.stringify({ runId, status: 'in_progress', operation: 'peer_review', startedAt: new Date().toISOString() });
    const active = (database: Knex) => database('task_drafts').where({
      draft_id: draftId, user_id: userId, status: 'refining', refinement_result: claimMeta,
    });
    try {
      const plan = JSON.parse(String(row.plan_json)) as Plan;
      const authorModels = knownPlanAuthors(row.generation_trace, plan);
      if (!authorModels?.length) {
        res.status(409).json({ error: 'The current plan has no verified author models. Regenerate or refine from a known plan before independent peer review.' }); return;
      }
      const token = await (deps.resolveMetadataToken ?? resolveGitHubMetadataToken)(req);
      await verifyPlannerRepositoryAccess({ repository, context_config: row.context_config }, undefined, token, deps.verifyRepositoryAccess ?? verifyGitHubRepositoryAccess);
      if (await hasOutstandingPlannerOperation(db, draftId)) {
        res.status(409).json({ error: 'Previous planner execution has not confirmed stop' }); return;
      }
      const config = parseExistingContextConfig(row.context_config as string);
      if (!validPeerReviewOverride(config?.peerReview)) { res.status(400).json({ error: 'Invalid peerReview configuration' }); return; }
      // A cancellation or a lost API process is not proof that its execution
      // stopped. A subsequent peer review may only claim a stopped predecessor.
      const admission = await db.transaction(async trx => {
        await assertDraftPublicationEditable(trx, draftId, userId, {});
        if (!await claimDraftOperation(trx, draftId, 'refining', {
          expectedRevision, requiredStatus: 'review', runId, operation: 'peer_review',
          updates: { refinement_result: claimMeta },
        })) return null;
        return active(trx).first<{ mcp_revision: number }>('mcp_revision');
      });
      if (!admission) { res.status(409).json({ error: 'Draft changed or a previous peer-review execution has not confirmed stop' }); return; }
      const exact = (database: Knex) => active(database).where({ mcp_revision: admission.mcp_revision });
      const assertCurrent = async () => {
        if (!await exact(db).first('draft_id')) throw new DraftPublicationError(409, 'Draft changed or peer review was cancelled');
      };
      res.status(202).json({ success: true, status: 'refining', runId, message: 'Plan peer review started' });
      void runPeerReviewBackground({ db, deps, row, plan, authorModels, repository, draftId, runId, config, token, active, exact, assertCurrent })
        .catch(error => console.error('[peer review] Could not persist terminal state', { draftId, runId, error }));

    } catch (error) {
      if (sendPublicationError(res, error) || await handleGitHubRepositoryAccessError(req, res, error)) return;
      res.status(500).json({ error: 'Could not complete plan peer review' });
    }
  };
}


type PeerReviewBackgroundInput = {
  db: Knex; deps: PeerReviewDeps; row: Record<string, unknown>; plan: Plan; authorModels: string[];
  repository: string; draftId: string; runId: string; config: ReturnType<typeof parseExistingContextConfig>; token: string;
  active: (db: Knex) => Knex.QueryBuilder; exact: (db: Knex) => Knex.QueryBuilder; assertCurrent: () => Promise<void>;
};

function runPeerReviewBackground(input: PeerReviewBackgroundInput): Promise<void> {
  return withPlannerOperationCompletion(input.db, input.draftId, input.runId, () => executePeerReview(input));
}

async function executePeerReview(input: PeerReviewBackgroundInput): Promise<void> {
  const { db, deps, row, plan, authorModels, repository, draftId, runId, config, token, active, exact, assertCurrent } = input;
  try {
    await assertCurrent();
    const { worktreePath, authToken } = await (deps.setupRepository ?? setupRepoContext)({ repository, baseBranch: config?.baseBranch }, token);
    const settings = await (deps.readSettings ?? loadSettings)();
    const generationModel = await resolveConfiguredModel(config?.generationModel || settings.planner_generation_model);
    await assertCurrent();
    const result = await runWithPlannerAbortContext(draftId, runId, () => (deps.review ?? reviewPlanPanel)({
      plan, repository, generationModel, authorModels, draftId, githubToken: authToken, worktreePath,
      settings, overrides: config?.peerReview, correlationId: runId, assertCurrent,
      brief: String(row.initial_prompt), context: String(row.generated_context ?? ''),
    }));
    await assertCurrent();
    const modified = JSON.stringify(result.plan) !== JSON.stringify(plan);
    const nextPlan = modified ? preparePlanItemsFromModel(result.plan) : plan;
    const trace = parseGenerationTrace(row.generation_trace);
    const steps = [...trace.steps, { name: 'peer_review', status: 'completed', data: {
      cycles: result.cycles, authorModels: result.authorModels, planDigest: planDigest(nextPlan),
    } }];
    const changed = await exact(db).update({
      ...(modified ? refinementPlanUpdates(db, 'modified', nextPlan) : {}),
      generation_trace: JSON.stringify({ ...trace, steps }),
      refinement_result: JSON.stringify({ runId, operation: 'peer_review', status: 'completed', action: modified ? 'modified' : 'answered',
        summary: 'Plan peer review completed', timestamp: new Date().toISOString() }),
      status: 'review', updated_at: db.fn.now(),
    });
    if (changed !== 1) throw new Error('Draft changed during peer review');
  } catch {
    // A cancelled or superseded run never writes its old plan/trace back.
    await active(db).update({ status: 'review',
      refinement_result: JSON.stringify({ runId, operation: 'peer_review', status: 'failed', error: 'Peer review did not complete', timestamp: new Date().toISOString() }),
      updated_at: db.fn.now() });
  }
}
