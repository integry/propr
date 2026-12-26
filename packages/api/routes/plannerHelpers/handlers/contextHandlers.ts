/**
 * Context-related HTTP handlers.
 */

import type { Request, Response } from 'express';
import type { FlatRequest } from '../../../requestTypes.js';
import { Knex } from 'knex';
import crypto from 'crypto';
import {
  parseExistingContextConfig,
  lockEditableContextPreviewDraft,
  DraftPublicationError,
  type TaskDraftConfig,
  generateContextPreview,
  BranchNotFoundError,
  ContextTokenLimitError,
  ensureRepoCloned,
  generateCorrelationId,
  loadSettings,
  getEventPublisher,
  parseGenerationTrace,
  buildDraftUpdateTraceSnapshot,
  resolveConfiguredModel
} from '@propr/core';
import type { Granularity } from '@propr/core';
import type { ContextRepositoryInput, OwnershipResult } from '../types.js';
import { getRepoAuthToken } from '../auth.js';
import { resolveEffectiveContextRepositories, verifyPlannerRepositoryAccess } from '../repositoryAuthorization.js';
import {
  claimDraftPreparation,
  isDraftOperationActive,
  releaseDraftPreparation
} from '../operationGuard.js';
import {
  handleGitHubRepositoryAccessError,
  resolveGitHubMetadataToken,
  verifyGitHubRepositoryAccess,
} from '../../../githubMetadataAuth.js';

interface PreviewContextDeps {
  verifyOwnership: (draftId: string, userId: string, fields: string[]) => Promise<OwnershipResult>;
  validateInput: (body: Record<string, unknown>) => { valid: boolean; error?: string };
  db?: Knex;
  resolveMetadataToken?: typeof resolveGitHubMetadataToken;
  verifyRepositoryAccess?: typeof verifyGitHubRepositoryAccess;
  resolveRepoAuthToken?: typeof getRepoAuthToken;
  cloneRepository?: typeof ensureRepoCloned;
  generatePreview?: typeof generateContextPreview;
}

interface BuildUpdatedConfigOptions {
  existingConfig: Record<string, unknown>;
  baseBranch: string;
  granularity: string | undefined;
  contextLevel: unknown;
  compress: unknown;
  contextRepositories: unknown;
  requestGenerationModel: unknown;
  excludedFiles: unknown;
}

/** Merge the requested preview fields into the freshly locked settings, not the old preparation snapshot. */
function buildUpdatedConfig(options: BuildUpdatedConfigOptions): Record<string, unknown> {
  const { existingConfig, baseBranch, granularity, contextLevel, compress, contextRepositories, requestGenerationModel, excludedFiles } = options;
  const updatedConfig: Record<string, unknown> = {
    ...existingConfig, baseBranch, granularity: granularity || 'balanced', contextLevel, compress,
  };
  // The next preview regenerates this cache and its result. Preserve unrelated settings.
  delete updatedConfig.contextCache;
  delete updatedConfig.lastPreview;
  delete updatedConfig.lastPreviewRequestId;
  delete updatedConfig.lastPreviewError;
  if (contextRepositories) updatedConfig.contextRepositories = contextRepositories;
  if (requestGenerationModel) updatedConfig.generationModel = requestGenerationModel;
  if (excludedFiles !== undefined) updatedConfig.excludedFiles = excludedFiles;
  return updatedConfig;
}

async function checkEditablePreview(db: Knex | undefined, draftId: string, userId: string): Promise<void> {
  if (db) await db.transaction(trx => lockEditableContextPreviewDraft(trx, draftId, userId));
}

interface PreparedPreview extends Omit<BuildUpdatedConfigOptions, 'existingConfig'> {
  draftId: string;
  userId: string;
  repository: string;
  contextRepositories: ContextRepositoryInput[] | undefined;
  verifiedRepositories: ContextRepositoryInput[];
}

/** Preparation may have taken long enough for publication or another edit to win. */
async function savePreparedPreviewConfig(db: Knex | undefined, input: PreparedPreview): Promise<void> {
  if (!db) return;
  const { draftId, userId, repository, contextRepositories, verifiedRepositories, requestGenerationModel, excludedFiles } = input;
  await db.transaction(async trx => {
    const { draft, config } = await lockEditableContextPreviewDraft(trx, draftId, userId);
    const currentRepositories = resolveEffectiveContextRepositories(draft.context_config, contextRepositories);
    if (draft.repository !== repository || config.mode === 'import' || JSON.stringify(currentRepositories) !== JSON.stringify(verifiedRepositories)) {
      throw new DraftPublicationError(409, 'The plan repository configuration changed while preview was preparing. Please retry.', 'PLAN_PREVIEW_CONFIGURATION_CHANGED');
    }
    if (contextRepositories || requestGenerationModel || excludedFiles !== undefined) {
      const updatedConfig = buildUpdatedConfig({ ...input, existingConfig: config });
      await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(updatedConfig), updated_at: trx.fn.now() });
    }
  });
}

async function storePreviewFailure(db: Knex | undefined, input: { draftId: string; userId: string; previewRequestId: string; error: string }): Promise<boolean> {
  if (!db) return true;
  const { draftId, userId, previewRequestId, error } = input;
  try {
    await db.transaction(async trx => {
      const { config } = await lockEditableContextPreviewDraft(trx, draftId, userId);
      await trx('task_drafts').where({ draft_id: draftId }).update({
        context_config: JSON.stringify({ ...config, lastPreviewRequestId: previewRequestId, lastPreviewError: error }), updated_at: trx.fn.now(),
      });
    });
    return true;
  } catch (failure) {
    if (failure instanceof DraftPublicationError) return false;
    throw failure;
  }
}

function sendPreviewError(res: Response, error: unknown): void {
  if (error instanceof DraftPublicationError) {
    res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) }); return;
  }
  if (error instanceof BranchNotFoundError) {
    res.status(400).json({ error: error.message });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to preview context' });
}

async function respondPreviewError(req: Request, res: Response, error: unknown): Promise<void> {
  if (!(error instanceof DraftPublicationError) && await handleGitHubRepositoryAccessError(req, res, error)) return;
  console.error('Preview context error:', error);
  sendPreviewError(res, error);
}

export function createPreviewContextHandler(deps: PreviewContextDeps) {
  const resolveMetadataToken = deps.resolveMetadataToken ?? resolveGitHubMetadataToken;
  const verifyRepositoryAccess = deps.verifyRepositoryAccess ?? verifyGitHubRepositoryAccess;
  const resolveRepoAuthToken = deps.resolveRepoAuthToken ?? getRepoAuthToken;
  const cloneRepository = deps.cloneRepository ?? ensureRepoCloned;
  const generatePreview = deps.generatePreview ?? generateContextPreview;
  // Keep the field validator's object contract even when Express did not parse a body.
  const validatePreviewRequest = (body: Record<string, unknown> | null | undefined) => deps.validateInput(body ?? {});
  return async function previewContext(req: Request, res: Response): Promise<void> {
    const validation = validatePreviewRequest(req.body);
    if (!validation.valid) { res.status(400).json({ error: validation.error }); return; }

    const { draftId, prompt, baseBranch, granularity, contextLevel, compress, files, contextRepositories, generationModel: requestGenerationModel, excludedFiles } = req.body;
    const correlationId = generateCorrelationId();
    const previewRequestId = crypto.randomUUID();
    let preparationClaimed = false;
    let backgroundStarted = false;

    try {
      const ownership = await deps.verifyOwnership(draftId, req.user!.id, ['user_id', 'repository', 'context_config', 'status']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const draft = ownership.draft!;
      if (parseExistingContextConfig(draft.context_config as TaskDraftConfig | string | null)?.mode === 'import') {
        res.status(400).json({ error: 'Plan imports do not use a context preview' }); return;
      }
      preparationClaimed = claimDraftPreparation(draftId, 'context-preview');
      if (!preparationClaimed) {
        res.status(409).json({ error: 'Another planner operation is still running for this draft' });
        return;
      }
      if (isDraftOperationActive(draft.status)) {
        res.status(409).json({ error: 'Another operation is already running for this draft' });
        return;
      }
      const [owner, repoName] = (draft.repository as string).split('/');
      if (!owner || !repoName) { res.status(400).json({ error: 'Invalid repository format' }); return; }

      const accessToken = await resolveMetadataToken(req);
      const effectiveContextRepositories = await verifyPlannerRepositoryAccess(
        {
          repository: draft.repository as string,
          context_config: draft.context_config,
        },
        contextRepositories,
        accessToken,
        verifyRepositoryAccess,
      );

      await checkEditablePreview(deps.db, draftId, req.user!.id);
      const authToken = await resolveRepoAuthToken(accessToken);
      const worktreePath = await cloneRepository({ repoUrl: `https://github.com/${owner}/${repoName}.git`, owner, repoName, authToken });

      // Load settings to get the configured context model for semantic scoring and generation model for limits
      const settings = await loadSettings();
      const contextModel = await resolveConfiguredModel(settings.planner_context_model);
      const generationModel = await resolveConfiguredModel(requestGenerationModel || settings.planner_generation_model);

      await savePreparedPreviewConfig(deps.db, { draftId, userId: req.user!.id, repository: String(draft.repository),
        verifiedRepositories: effectiveContextRepositories, baseBranch, granularity, contextLevel, compress, contextRepositories, requestGenerationModel, excludedFiles });

      const backgroundPreview = generatePreview({ draftId, userId: req.user!.id, prompt, baseBranch, granularity: (granularity || 'balanced') as Granularity, contextLevel, compress, files, worktreePath, correlationId, contextModel, generationModel, contextRepositories: effectiveContextRepositories, githubToken: authToken, excludedFiles, previewRequestId })
        .then(async (result) => {
          await checkEditablePreview(deps.db, draftId, req.user!.id);
          const eventPublisher = getEventPublisher();
          const draftWithTrace = deps.db ? await deps.db('task_drafts').where({ draft_id: draftId }).select('generation_trace', 'context_config').first() : null;
          const generationTrace = buildDraftUpdateTraceSnapshot(parseGenerationTrace(draftWithTrace?.generation_trace));
          await eventPublisher.publishDraftUpdate({
            draftId,
            step: 'context',
            status: 'completed',
            data: {
              previewReady: true,
              previewRequestId,
              totalTokens: result.stats.totalTokens,
              fileCount: result.stats.fileCount
            },
            draftStatus: 'generating',
            generationTrace
          });
        })
        .catch(async (error) => {
          if (error instanceof DraftPublicationError) return;
          console.error('Preview context background error:', error);
          const isCapacityError = error instanceof ContextTokenLimitError;
          const errorMessage = isCapacityError
            ? `${error.message}. Exclude unusually large generated or minified files, or choose a model with a larger context window.`
            : error instanceof Error ? error.message : 'Failed to preview context';
          if (!(await storePreviewFailure(deps.db, { draftId, userId: req.user!.id, previewRequestId, error: errorMessage }))) return;
          const eventPublisher = getEventPublisher();
          await eventPublisher.publishDraftUpdate({
            draftId,
            step: 'context',
            status: 'failed',
            data: {
              error: errorMessage,
              previewRequestId,
              ...(isCapacityError ? {
                errorCode: error.code,
                requestedTokenLimit: error.requestedTokenLimit,
                tiktokenLimit: error.tiktokenLimit,
              } : {}),
            },
            draftStatus: 'generating'
          });
        });
      backgroundStarted = true;
      void backgroundPreview
        .finally(() => {
          releaseDraftPreparation(draftId, 'context-preview');
        })
        .catch((error) => {
          console.error('Preview context completion error:', error);
        });

      res.status(202).json({ pending: true, draftId, previewRequestId });
    } catch (error) {
      await respondPreviewError(req, res, error);
    } finally {
      if (preparationClaimed && !backgroundStarted) {
        releaseDraftPreparation(draftId, 'context-preview');
      }
    }
  };
}

interface ContextStatsDeps {
  verifyOwnership: (draftId: string, userId: string, fields?: string[]) => Promise<OwnershipResult>;
}

export function createGetContextStatsHandler(deps: ContextStatsDeps) {
  return async function getContextStats(req: Request, res: Response): Promise<void> {
    const { draftId, level } = req.body ?? {};
    if (!draftId) { res.status(400).json({ error: 'draftId is required' }); return; }

    try {
      const ownership = await deps.verifyOwnership(draftId, req.user!.id);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const levelMultipliers: Record<string, number> = { low: 1, medium: 3, high: 10 };
      const multiplier = levelMultipliers[level] || levelMultipliers.medium;
      const baseTokens = 5000;
      const tokenCount = baseTokens * multiplier;
      const costEstimate = (tokenCount / 1_000_000) * 3;
      const smartFiles = level === 'low' ? 0 : level === 'medium' ? 15 : 50;

      res.json({ tokenCount, costEstimate, smartFiles });
    } catch (error) {
      console.error('Get context stats error:', error);
      res.status(500).json({ error: 'Failed to get context stats' });
    }
  };
}

interface DownloadContextDeps {
  verifyOwnership: (draftId: string, userId: string, fields: string[]) => Promise<OwnershipResult>;
}

export function createDownloadContextHandler(deps: DownloadContextDeps) {
  return async function downloadContext(req: FlatRequest, res: Response): Promise<void> {
    const { draftId } = req.params;
    if (!draftId) {
      res.status(400).json({ error: 'draftId is required' });
      return;
    }

    try {
      const ownership = await deps.verifyOwnership(draftId, req.user!.id, ['user_id', 'generated_context']);
      if (!ownership.authorized) {
        res.status(ownership.status!).json({ error: ownership.error });
        return;
      }

      const generatedContext = ownership.draft?.generated_context;
      if (!generatedContext) {
        res.status(400).json({ error: 'No context has been generated yet. Please preview the context first.' });
        return;
      }

      res.setHeader('Content-Type', 'application/xml');
      res.setHeader('Content-Disposition', `attachment; filename="context-${draftId}.xml"`);
      res.send(generatedContext);

    } catch (error) {
      console.error('Download context error:', error);
      res.status(500).json({ error: 'Failed to download context' });
    }
  };
}
