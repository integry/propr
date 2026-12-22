/**
 * Action handlers for planner routes (generate, refine, finalize, abort)
 */
import { validatePlanItemGraph } from '@propr/shared';
import type { Request, Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import { Knex } from 'knex';
import {
  executeDraft,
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
  updateDraftContextConfig,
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
import { checkGenerationTextInputs, generationErrorStatus } from './plannerHelpers/generationTextInputs.js';
import {
  handleGitHubRepositoryAccessError,
  resolveGitHubMetadataToken,
  verifyGitHubRepositoryAccess,
} from '../githubMetadataAuth.js';

function validateGenerateRequest(body: GenerateRequestBody | null | undefined): string | undefined {
  const { draftId, contextRepositories, excludedFiles } = body ?? {};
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
  if (baseBranch || savedBaseBranch) return { baseBranch, generationModel };

  const repositoryName = repository.toLowerCase();
  const configured = (await loadMonitoredReposRaw()).find(repo => repo.enabled && repo.name.toLowerCase() === repositoryName);
  return { baseBranch: configured?.baseBranch || configured?.defaultBranch, generationModel };
}

const generationErrorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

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
      await verifyPlannerRepositoryAccess(
        {
          repository: draft.repository as string,
          context_config: draft.context_config,
        },
        importing ? [] : contextRepositories,
        accessToken,
        verifyRepositoryAccess,
      );

      await checkGenerationTextInputs(body, draft, savedConfig);
      const { worktreePath, authToken } = importing
        ? { worktreePath: undefined, authToken: '' }
        : await setupRepository({ repository: draft.repository as string }, accessToken);

      const config = importing ? await getImportGenerationConfig(body, String(draft.repository), savedConfig?.baseBranch) : body;
      await updateDraftContextConfig(db, draftId, draft, config);

      generationClaimed = await claimDraftOperation(db, draftId, 'generating', {
        updates: { generation_trace: JSON.stringify({
          steps: importing ? [{ name: 'import', status: 'pending' }] : [],
          startedAt: new Date().toISOString(),
          runId: correlationId,
        }) }
      });
      if (!generationClaimed) { res.status(409).json({ error: 'Another operation is already running for this draft' }); return; }

      res.status(202).json({ success: true, status: 'generating', message: 'Plan generation started', runId: correlationId });

      void runGeneration({ db, draftId, worktreePath, authToken, correlationId, runId: correlationId });
    } catch (error) {
      if (await handleGitHubRepositoryAccessError(req, res, error)) return;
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

/** The first id or dependsOn error of a stored plan, or null when it has none (ids may still be missing). */
function invalidPlanDependencies(planJson: unknown): string | null {
  let plan: unknown = planJson;
  if (typeof planJson === 'string') {
    try { plan = JSON.parse(planJson); } catch { return null; }
  }
  if (!Array.isArray(plan)) return null;
  const result = validatePlanItemGraph(plan, { requireIds: false });
  return result.valid ? null : result.message;
}

export function createFinalizeHandler(db: Knex) {
  return async function finalize(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const { draftId } = req.body ?? {};
    if (!draftId) { res.status(400).json({ error: 'draftId is required' }); return; }

    const correlationId = generateCorrelationId();
    const userId = req.user!.id;

    // Atomically update draft status to 'executing' only if it's in a valid state
    // This prevents race conditions from duplicate finalize requests
    const RE_FINALIZABLE_STATUSES = ['review', 'approved', 'executed', 'pr_created', 'merged', 'failed'];
    try {
      // Refuse invalid dependencies before claiming, so the draft keeps its status.
      const stored = await db('task_drafts').where({ draft_id: draftId, user_id: userId }).first('plan_json');
      const invalid = stored ? invalidPlanDependencies(stored.plan_json) : null;
      if (invalid) { res.status(400).json({ error: invalid, code: 'PLAN_INVALID' }); return; }
      const updated = await db('task_drafts')
        .where({ draft_id: draftId, user_id: userId })
        .whereIn('status', RE_FINALIZABLE_STATUSES)
        .update({
          status: 'executing',
          updated_at: db.fn.now()
        });

      if (updated === 0) {
        // Check why - either draft doesn't exist, unauthorized, or already executing
        const draft = await db('task_drafts').where({ draft_id: draftId }).first();
        if (!draft) {
          res.status(404).json({ error: 'Draft not found' });
          return;
        }
        if (draft.user_id !== userId) {
          res.status(403).json({ error: 'Unauthorized' });
          return;
        }
        if (draft.status === 'executing') {
          res.status(409).json({ error: 'Draft is already being executed' });
          return;
        }
        res.status(400).json({ error: `Cannot execute draft with status: ${draft.status}` });
        return;
      }
    } catch (error) {
      console.error('Failed to update draft status:', error);
      res.status(500).json({ error: 'Failed to start execution' });
      return;
    }

    // Return 202 Accepted immediately - execution runs in background
    res.status(202).json({ success: true, status: 'executing', message: 'Plan execution started' });

    // Run execution in background
    (async () => {
      try {
        const result = await executeDraft(draftId, userId, correlationId);
        if (result.alreadyExecuted) {
          console.log(`[finalize] Draft ${draftId} was already executed`);
        } else {
          console.log(`[finalize] Draft ${draftId} execution completed, ${result.results?.length || 0} issues created`);
        }
      } catch (error) {
        console.error('[finalize] Draft execution failed', { draftId, error });
        // Emit failure event via WebSocket
        const eventPublisher = getEventPublisher();
        await eventPublisher.publishDraftUpdate({
          draftId,
          step: 'execution',
          status: 'failed',
          data: {
            error: error instanceof Error ? error.message : 'Execution failed'
          }
        });
        // Update status to failed on error
        try {
          await db('task_drafts').where({ draft_id: draftId }).update({
            status: 'failed',
            updated_at: db.fn.now()
          });
        } catch (updateError) {
          console.error(`[finalize] Failed to update draft status to failed:`, updateError);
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
  const ALLOWED_STATUSES = ['approved', 'executed', 'pr_created', 'merged', 'failed'];

  return async function reviseDraft(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const draftId = req.params.id;
    if (!draftId) { res.status(400).json({ error: 'Draft ID is required' }); return; }

    try {
      // Verify ownership and get current status
      const ownership = await verifyDraftOwnership(db, draftId, req.user!.id, ['user_id', 'status']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const currentStatus = ownership.draft!.status as string;

      // Validate that the draft is in an allowed status
      if (!ALLOWED_STATUSES.includes(currentStatus)) {
        res.status(400).json({
          error: `Cannot revise draft with status '${currentStatus}'. Allowed statuses: ${ALLOWED_STATUSES.join(', ')}`
        });
        return;
      }

      // Delete associated plan_issues (detach from GitHub issues)
      const deletedCount = await db('plan_issues').where({ draft_id: draftId }).delete();

      // Update draft status to 'review' while preserving plan_json and chat_history
      await db('task_drafts').where({ draft_id: draftId }).update({
        status: 'review',
        updated_at: db.fn.now()
      });

      console.log(`[revise] Draft ${draftId} revised from '${currentStatus}' to 'review', ${deletedCount} issues detached`);
      res.json({
        success: true,
        message: 'Plan revised successfully',
        previousStatus: currentStatus,
        issuesDetached: deletedCount
      });
    } catch (error) {
      console.error('Revise draft error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to revise draft' });
    }
  };
}
