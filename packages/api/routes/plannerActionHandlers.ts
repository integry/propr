/**
 * Action handlers for planner routes (generate, refine, finalize, abort)
 */
import type { Request, Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import { Knex } from 'knex';
import { preparePlanItemsFromModel } from '@propr/shared';
import {
  executeDraft,
  claimDraftPublication,
  assertDraftPublicationEditable,
  failDraftPublication,
  reviseDraftPublication,
  DraftPublicationError,
  parseGenerationTrace,
  reviewPlanPanel,
  planAuthorModels,
  planDigest,
  runWithPlannerAbortContext,
  generateCorrelationId,
  estimateLlmDuration,
  loadSettings,
  loadMonitoredReposRaw,
  estimateTokens,
  REFINER_SYSTEM_PROMPT,
  getEventPublisher,
  resolveConfiguredModel,
  parseExistingContextConfig,
  type TaskDraftConfig,
  type Plan
} from '@propr/core';
import {
  checkDbAndAuth,
  sendCheckError,
  verifyDraftOwnership,
  validateContextRepositories,
  runBackgroundGeneration,
  runBackgroundRefinement,
  claimDraftPreparation,
  claimDraftOperation,
  hasRunningPlannerContainer,
  isDraftOperationActive,
  recoverStaleRefinement,
  releaseDraftPreparation,
  setupRepoContext,
  verifyPlannerRepositoryAccess,
  selectRefinementModel,
  validateRefineInput,
  GenerateRequestBody
} from './plannerHelpers/index.js';
import { claimPreparedGeneration } from './plannerHelpers/generationAdmission.js';
import { refinementPlanUpdates } from './plannerHelpers/planRevisions.js';
import { validPeerReviewOverride } from './plannerHelpers/validation.js';
import { recordPlannerStop } from './plannerHelpers/executionStop.js';
import { checkGenerationTextInputs, generationErrorStatus } from './plannerHelpers/generationTextInputs.js';
import {
  handleGitHubRepositoryAccessError,
  resolveGitHubMetadataToken,
  verifyGitHubRepositoryAccess,
} from '../githubMetadataAuth.js';

function validateGenerateRequest(body: GenerateRequestBody | null | undefined): string | undefined {
  const { draftId, contextRepositories, excludedFiles } = body ?? {};
  if (!validPeerReviewOverride(body?.peerReview)) return 'Invalid peerReview configuration';
  if (!draftId) return 'draftId is required';

  const repoValidation = validateContextRepositories(contextRepositories);
  if (!repoValidation.valid) return repoValidation.error;
  if (excludedFiles && (!Array.isArray(excludedFiles) || !excludedFiles.every(file => typeof file === 'string'))) {
    return 'excludedFiles must be an array of strings';
  }
  return undefined;
}

interface PlannerActionAuthorizationDeps {
  resolveMetadataToken?: typeof resolveGitHubMetadataToken;
  verifyRepositoryAccess?: typeof verifyGitHubRepositoryAccess;
  setupRepository?: typeof setupRepoContext;
  hasRunningContainer?: typeof hasRunningPlannerContainer;
  runGeneration?: typeof runBackgroundGeneration;
}

async function checkGenerationReadiness(
  draftId: string,
  draft: Record<string, unknown>,
  hasRunningContainer: typeof hasRunningPlannerContainer,
) {
  if (isDraftOperationActive(draft.status)) return { status: 409, error: 'Another operation is already running for this draft' };
  if (await hasRunningContainer(draftId, 'plan-generation')) return { status: 409, error: 'Plan generation is already running for this draft' };

  const [owner, repoName] = (draft.repository as string).split('/');
  if (!owner || !repoName) return { status: 400, error: 'Invalid repository format' };
}

async function getImportGenerationConfig(
  body: GenerateRequestBody,
  repository: string,
  savedBaseBranch?: string,
): Promise<GenerateRequestBody> {
  const { baseBranch, generationModel } = body;
  if (baseBranch || savedBaseBranch) return { baseBranch, generationModel, peerReview: body.peerReview };

  const repositoryName = repository.toLowerCase();
  const configured = (await loadMonitoredReposRaw()).find(repo => repo.enabled && repo.name.toLowerCase() === repositoryName);
  return { baseBranch: configured?.baseBranch || configured?.defaultBranch, generationModel, peerReview: body.peerReview };
}

const generationErrorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const sendGenerationAdmissionError = async (req: Request, res: Response, error: unknown) =>
  sendPublicationError(res, error) || await handleGitHubRepositoryAccessError(req, res, error);

async function releaseFailedGenerationClaim(db: Knex, draftId: string, error: unknown): Promise<void> {
  try {
    await db('task_drafts').where({ draft_id: draftId, status: 'generating' }).update({
      status: 'failed',
      generation_trace: JSON.stringify({
        steps: [],
        error: generationErrorMessage(error, 'Failed to start plan generation'),
        failedAt: new Date().toISOString()
      }),
      updated_at: db.fn.now()
    });
  } catch (updateError) {
    console.error('Failed to release generation claim:', updateError);
  }
}

/** On-demand review shares the refinement abort lifecycle, but claims the exact
 * visible revision before preparing the workspace or running a model. */
export function createPeerReviewHandler(db: Knex, deps: PlannerActionAuthorizationDeps & {
  review?: typeof reviewPlanPanel;
  readSettings?: typeof loadSettings;
} = {}) {
  return async (req: Request, res: Response) => {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    const draftId = String(req.params.id);
    const userId = req.user!.id;
    const expectedRevision = req.body?.expectedRevision;
    if (expectedRevision === undefined || !isValidExpectedRevision(expectedRevision)) {
      res.status(400).json({ error: 'expectedRevision must be a nonnegative integer' }); return;
    }
    const ownership = await verifyDraftOwnership(db, draftId, userId, [
      'repository', 'plan_json', 'context_config', 'generated_context', 'initial_prompt', 'status', 'mcp_revision', 'generation_trace',
    ]);
    if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
    const row = ownership.draft!;
    if (row.status !== 'review' || row.mcp_revision !== expectedRevision) {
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
      const authorModels = Array.isArray(plan) && plan.length ? planAuthorModels(row.generation_trace, plan) : undefined;
      if (!authorModels?.length) {
        res.status(409).json({ error: 'The current plan has no verified author models. Regenerate or refine from a known plan before independent peer review.' }); return;
      }
      const token = await (deps.resolveMetadataToken ?? resolveGitHubMetadataToken)(req);
      await verifyPlannerRepositoryAccess({ repository, context_config: row.context_config }, undefined, token, deps.verifyRepositoryAccess ?? verifyGitHubRepositoryAccess);
      const config = parseExistingContextConfig(row.context_config as string);
      if (!validPeerReviewOverride(config?.peerReview)) { res.status(400).json({ error: 'Invalid peerReview configuration' }); return; }
      // A cancellation or a lost API process is not proof that its execution
      // stopped. A subsequent peer review may only claim a stopped predecessor.
      const admission = await db.transaction(async trx => {
        await assertDraftPublicationEditable(trx, draftId, userId, {});
        const previous = await trx('mcp_records').where({ kind: 'peer_review_attempt', id: draftId }).first('value');
        if (previous) {
          const prior = JSON.parse(previous.value) as { runId?: string };
          if (!prior.runId) return null;
          const receipt = await trx('mcp_records').where({ kind: 'planner_stop', id: prior.runId }).first('value');
          const stop = receipt && JSON.parse(receipt.value);
          if (stop?.draftId !== draftId || stop?.runId !== prior.runId) return null;
        }
        const updated = await trx('task_drafts').where({
          draft_id: draftId, user_id: userId, status: 'review', mcp_revision: expectedRevision,
        }).update({ status: 'refining', refinement_result: claimMeta, updated_at: trx.fn.now() });
        if (updated !== 1) return null;
        await trx('mcp_records').insert({ kind: 'peer_review_attempt', id: draftId, value: JSON.stringify({ draftId, runId }) })
          .onConflict(['kind', 'id']).merge(['value']);
        return active(trx).first<{ mcp_revision: number }>('mcp_revision');
      });
      if (!admission) { res.status(409).json({ error: 'Draft changed or a previous peer-review execution has not confirmed stop' }); return; }
      const exact = (database: Knex) => active(database).where({ mcp_revision: admission.mcp_revision });
      const assertCurrent = async () => {
        if (!await exact(db).first('draft_id')) throw new DraftPublicationError(409, 'Draft changed or peer review was cancelled');
      };
      res.status(202).json({ success: true, status: 'refining', runId, message: 'Plan peer review started' });
      void (async () => {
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
        } finally { await recordPlannerStop(db, draftId, runId); }
      })().catch(error => console.error('[peer review] Could not persist terminal state', { draftId, runId, error }));

    } catch (error) {
      if (sendPublicationError(res, error) || await handleGitHubRepositoryAccessError(req, res, error)) return;
      res.status(500).json({ error: 'Could not complete plan peer review' });
    }
  };
}

export function createGenerateHandler(db: Knex, deps: PlannerActionAuthorizationDeps = {}) {
  const resolveMetadataToken = deps.resolveMetadataToken ?? resolveGitHubMetadataToken;
  const verifyRepositoryAccess = deps.verifyRepositoryAccess ?? verifyGitHubRepositoryAccess;
  const setupRepository = deps.setupRepository ?? setupRepoContext;
  const hasRunningContainer = deps.hasRunningContainer ?? hasRunningPlannerContainer;
  const runGeneration = deps.runGeneration ?? runBackgroundGeneration;
  return async function generate(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const body = req.body as GenerateRequestBody;
    const validationError = validateGenerateRequest(body);
    if (validationError) { res.status(400).json({ error: validationError }); return; }
    const { draftId = '', contextRepositories } = body;

    const correlationId = generateCorrelationId();
    let generationClaimed = false;
    let preparationClaimed = false;

    try {
      const ownership = await verifyDraftOwnership(db, draftId, req.user!.id, ['user_id', 'repository', 'context_config', 'status', 'attachments', 'initial_prompt']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const draft = ownership.draft!;
      const savedConfig = parseExistingContextConfig(draft.context_config as TaskDraftConfig | string | null);
      const importing = savedConfig?.mode === 'import';
      preparationClaimed = claimDraftPreparation(draftId, 'plan-generation');
      if (!preparationClaimed) {
        res.status(409).json({ error: 'Another planner operation is still preparing this draft' });
        return;
      }
      const readinessError = await checkGenerationReadiness(draftId, draft, hasRunningContainer);
      if (readinessError) { res.status(readinessError.status).json({ error: readinessError.error }); return; }

      const accessToken = await resolveMetadataToken(req);
      const verifiedRepositories = await verifyPlannerRepositoryAccess(
        {
          repository: draft.repository as string,
          context_config: draft.context_config,
        },
        importing ? [] : contextRepositories,
        accessToken,
        verifyRepositoryAccess,
      );

      await checkGenerationTextInputs(body, draft, savedConfig);
      await db.transaction(trx => assertDraftPublicationEditable(trx, draftId, req.user!.id, {}));
      const { worktreePath, authToken } = importing
        ? { worktreePath: undefined, authToken: '' }
        : await setupRepository({ repository: draft.repository as string }, accessToken);

      const config = importing ? await getImportGenerationConfig(body, String(draft.repository), savedConfig?.baseBranch) : body;
      generationClaimed = await claimPreparedGeneration(db, {
        draftId, userId: req.user!.id, repository: String(draft.repository), importing, verifiedRepositories, config,
        explicitBaseBranch: Boolean(body.baseBranch), generationTrace: JSON.stringify({
          steps: importing ? [{ name: 'import', status: 'pending' }] : [], startedAt: new Date().toISOString(), runId: correlationId,
        }),
      });
      if (!generationClaimed) { res.status(409).json({ error: 'Another operation is already running for this draft' }); return; }

      res.status(202).json({ success: true, status: 'generating', message: 'Plan generation started', runId: correlationId });

      void runGeneration({ db, draftId, worktreePath, authToken, correlationId, runId: correlationId });
    } catch (error) {
      if (await sendGenerationAdmissionError(req, res, error)) return;
      console.error('Generate plan error:', error);
      if (generationClaimed && !res.headersSent) await releaseFailedGenerationClaim(db, draftId, error);
      res.status(generationErrorStatus(error)).json({ error: generationErrorMessage(error, 'Failed to generate plan') });
    } finally {
      if (preparationClaimed) releaseDraftPreparation(draftId, 'plan-generation');
    }
  };
}

function estimateRefinementInputTokens(currentPlan: Plan, instruction: string, originalContext?: string): number {
  const planJsonStr = JSON.stringify(currentPlan, null, 2);
  const contextSection = originalContext
    ? `\n\nOriginal Context (codebase details from initial plan generation):\n${originalContext}\n`
    : '';
  const roughPrompt = `${REFINER_SYSTEM_PROMPT}${contextSection}\n\nCurrent Plan:\n${planJsonStr}\n\nUser Request:\n"${instruction}"`;
  return estimateTokens(roughPrompt);
}

function isValidExpectedRevision(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function validateRefinementRequest(body: Record<string, unknown> | null | undefined): string | undefined {
  if (!isValidExpectedRevision(body?.expectedRevision)) {
    return 'expectedRevision must be a nonnegative integer';
  }
  return validateRefineInput(body ?? {}).error;
}

export function createRefineHandler(db: Knex, deps: PlannerActionAuthorizationDeps = {}) {
  const resolveMetadataToken = deps.resolveMetadataToken ?? resolveGitHubMetadataToken;
  const verifyRepositoryAccess = deps.verifyRepositoryAccess ?? verifyGitHubRepositoryAccess;
  const hasRunningContainer = deps.hasRunningContainer ?? hasRunningPlannerContainer;
  return async function refine(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const validationError = validateRefinementRequest(req.body);
    if (validationError) { res.status(400).json({ error: validationError }); return; }
    const { draftId, plan: currentPlan, instruction, generationModel: requestedModel, expectedRevision } = req.body;

    const correlationId = generateCorrelationId();
    let refinementClaimed = false;
    let preparationClaimed = false;
    let accessToken = '';

    try {
      // Verify ownership
      const ownership = await verifyDraftOwnership(db, draftId, req.user!.id, ['user_id', 'status', 'repository', 'context_config']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      preparationClaimed = claimDraftPreparation(draftId, 'plan-refinement');
      if (!preparationClaimed) {
        res.status(409).json({ error: 'Another planner operation is still preparing this draft' });
        return;
      }
      const draft = await recoverStaleRefinement(db, ownership.draft!);
      if (isDraftOperationActive(draft.status) || await hasRunningContainer(draftId, 'plan-refinement')) {
        res.status(409).json({ error: 'Another operation is already running for this draft' });
        return;
      }
      accessToken = await resolveMetadataToken(req);
      await verifyPlannerRepositoryAccess(
        {
          repository: draft.repository as string,
          context_config: draft.context_config,
        },
        undefined,
        accessToken,
        verifyRepositoryAccess,
      );

      // Calculate estimation early so we can store it before the LLM call starts
      // Fetch original context to include in the token estimate (this is the bulk of the prompt)
      const draftForContext = await db('task_drafts').where({ draft_id: draftId }).select('generated_context', 'context_config').first();
      const originalContext = draftForContext?.generated_context as string | undefined;

      // Refine with the model the plan was generated with (stored on the draft),
      // overridable per-request from the UI model switcher. This keeps refinement
      // consistent with the original plan and respects that model's input limit.
      // Build a close approximation of the full prompt for token estimation
      // This matches the structure in taskPlanningService.refinePlan()
      const estimatedInputTokens = estimateRefinementInputTokens(currentPlan, instruction, originalContext);

      const settings = await loadSettings();
      const generationModel = await resolveConfiguredModel(selectRefinementModel(
        requestedModel, draftForContext?.context_config, settings.planner_generation_model
      ));

      const estimation = await estimateLlmDuration({
        executionType: 'plan-refinement',
        modelName: generationModel,
        inputTokenCount: estimatedInputTokens,
        correlationId
      });

      const startedAt = new Date().toISOString();

      // Set status to 'refining' with initial refinement_result containing estimation data
      // This allows the frontend to show progress immediately while also clearing any previous cancelled state
      const initialRefinementMeta = {
        status: 'in_progress',
        startedAt,
        model: generationModel,
        estimatedDuration: estimation.estimatedDurationMs,
        isHistoricalEstimate: estimation.isHistoricalEstimate,
        sampleCount: estimation.sampleCount,
        runId: correlationId
      };

      refinementClaimed = await claimDraftOperation(db, draftId, 'refining', {
        updates: { refinement_result: JSON.stringify(initialRefinementMeta) }, expectedRevision
      });
      if (!refinementClaimed) {
        res.status(409).json({ error: 'Another operation is already running for this draft' });
        return;
      }

      // Return 202 Accepted immediately - client should poll for status
      res.status(202).json({ success: true, status: 'refining', message: 'Plan refinement started', runId: correlationId });

      // Run refinement in background
      void runBackgroundRefinement({
        db,
        draftId,
        currentPlan: currentPlan as Plan,
        instruction,
        generationModel,
        correlationId,
        accessToken,
        runId: correlationId
      }).catch(error => console.error('[refine] Detached refinement failed', { draftId, error }));
    } catch (error) {
      if (await handleGitHubRepositoryAccessError(req, res, error)) return;
      console.error('Refine plan error:', error);
      if (refinementClaimed && !res.headersSent) {
        try {
          await db('task_drafts').where({ draft_id: draftId, status: 'refining' }).update({
            status: 'review',
            refinement_result: JSON.stringify({
              status: 'failed',
              error: error instanceof Error ? error.message : 'Failed to start plan refinement',
              timestamp: new Date().toISOString()
            }),
            updated_at: db.fn.now()
          });
        } catch (updateError) {
          console.error('Failed to release refinement claim:', updateError);
        }
      }
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to refine plan' });
    } finally {
      if (preparationClaimed) releaseDraftPreparation(draftId, 'plan-refinement');
    }
  };
}

function sendPublicationError(res: Response, error: unknown): boolean {
  if (!(error instanceof DraftPublicationError)) return false;
  res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  return true;
}

export function createFinalizeHandler(db: Knex) {
  return async function finalize(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const { draftId } = req.body ?? {};
    if (!draftId) { res.status(400).json({ error: 'draftId is required' }); return; }

    const correlationId = generateCorrelationId();
    const userId = req.user!.id;

    let claim;
    try {
      const admitted = await claimDraftPublication(db, draftId, userId, { token: correlationId });
      if (admitted.alreadyExecuted) {
        res.status(200).json({ success: true, alreadyExecuted: true, issuesCreated: 0, status: admitted.status, message: 'Plan is already published; no new issues were created' });
        return;
      }
      claim = admitted;
    } catch (error) {
      if (sendPublicationError(res, error)) return;
      console.error('Failed to update draft status:', error);
      res.status(500).json({ error: 'Failed to start execution' });
      return;
    }

    // Return 202 Accepted immediately - execution runs in background
    res.status(202).json({ success: true, status: 'executing', message: 'Plan execution started' });

    // Run execution in background
    (async () => {
      try {
        const result = await executeDraft(draftId, userId, correlationId, claim);
        if (result.alreadyExecuted) {
          console.log(`[finalize] Draft ${draftId} was already executed`);
        } else {
          console.log(`[finalize] Draft ${draftId} execution finished, ${result.results?.length || 0} known GitHub issues`);
        }
      } catch (error) {
        console.error('[finalize] Draft execution failed', { draftId, error });
        // Leave the uncertain attempt recorded and only release its own status.
        try {
          await failDraftPublication(db, draftId, userId, claim);
        } catch (updateError) {
          console.error('[finalize] Failed to update draft status to failed:', updateError);
        }
        try {
          await getEventPublisher().publishDraftUpdate({
            draftId, step: 'execution', status: 'failed',
            data: { error: error instanceof Error ? error.message : 'Execution failed' }
          });
        } catch (eventError) {
          console.error('[finalize] Failed to publish failure event:', eventError);
        }
      }
    })();
  };
}

/**
 * Revise a draft plan - moves it from any active/completed status back to review,
 * detaching existing issues but preserving plan data and chat history.
 */
export function createReviseDraftHandler(db: Knex) {
  return async function reviseDraft(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const draftId = req.params.id;
    if (!draftId) { res.status(400).json({ error: 'Draft ID is required' }); return; }

    try {
      const result = await reviseDraftPublication(db, draftId, req.user!.id);
      console.log(`[revise] Draft ${draftId} revised from '${result.previousStatus}' to 'review', ${result.issuesDetached} issues detached`);
      res.json({ success: true, message: 'Plan revised successfully', ...result });
    } catch (error) {
      if (sendPublicationError(res, error)) return;
      console.error('Revise draft error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to revise draft' });
    }
  };
}
