import type { Request, Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import { Knex } from 'knex';
import multer from 'multer';
import { ALL_REPOSITORIES, repositoryScopeOrRespond, resolveRepositoryScope, type RepositoryScopeResolver } from '../repositoryScope.js';
import { createListBlockedEventsHandler, createRetryQueueIssueHandler, createSkipQueueIssueHandler } from './planExecutionQueueActionHandlers.js';
import path from 'path';
import fs from 'fs-extra';
import crypto from 'crypto';
import { validatePagination, validateRepository, validateEnum, validateUUID, ALLOWED_EXTENSIONS } from './validation.js';
import {
  checkDbAndAuth,
  sendCheckError,
  verifyDraftOwnership,
  createDownloadContextHandler,
  createGetRepositoryInfoHandler,
  createGetAttachmentContentHandler,
  createPreviewContextHandler,
  createDeleteAttachmentHandler,
  createUploadAttachmentHandler,
  createGetContextStatsHandler,
  createGetIssuesHandler,
  createImplementIssueHandler,
  createGetExecutionQueueHandler,
  createQueueRemainingHandler,
  createCancelPendingStartHandler,
  createUpdateIssueHandler,
  validatePreviewInput,
  recoverStaleRefinement,
  withAuthCheck,
  createValidateContextRepositoryHandler,
  createListPlanRevisionsHandler,
  createGetPlanRevisionHandler,
  createRestorePlanRevisionHandler,
  preparePlanForStorage,
  planStorageUpdates,
} from './plannerHelpers/index.js';
import { parseSearchWords, scoreDrafts, sortDraftsByScore, removeSearchScore } from './plannerSearchHelpers.js';
import { buildIssueSummaryMap, parseDraftJsonFields, attachIssueSummaries } from './plannerDraftHelpers.js';
import { readPlanSpendForResponse } from './planSpendRead.js';
import { readPlanPauseAndCeiling } from './planSpendCeilingGate.js';
import { createGenerateHandler, createRefineHandler, createFinalizeHandler, createReviseDraftHandler } from './plannerActionHandlers.js';
import { createAbortGenerationHandler, createAbortRefinementHandler } from './plannerAbortHandlers.js';
import {
  buildUpdatedExecutionConfig,
  ExecutionSettingsContextConfigError,
  ExecutionSettingsValidationError,
  mergeExecutionContextConfig,
  parseExistingExecutionConfig,
  type DraftExecutionConfig
} from './plannerExecutionSettings.js';
export { buildUpdatedExecutionConfig, mergeExecutionContextConfig } from './plannerExecutionSettings.js';
import { resolveEpicOnComplete } from '@propr/shared';
import { linkTodosToDraft, pauseDraft, resumeDraft, reconcilePlanIssueRefinement, readPlanPreflight, storedEpicTrackingIssue, listPlanPrerequisites, readPlanWaitingState, setPlanPrerequisites, assertPlanDeletable, PlanPrerequisiteError, PlanDeferredGenerationError } from '@propr/core';
import { restStartRequester } from './planWaitingStartGate.js';
import { deferredGenerationFields, parseDeferredGenerationUpdate } from './planDeferredGenerationUpdate.js';
import { isDemoMode } from '../demoMode.js';
import { timeApiStage } from '../apiPerformanceTiming.js';
import { attachCreator, projectCreator, rememberCreator } from '../services/creatorProjection.js';

const uploadDir = path.join(process.cwd(), 'temp_uploads');
fs.ensureDirSync(uploadDir);

const ALLOWED_MIME_TYPES = ['text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.originalname.includes('..') || file.originalname.includes('/') || file.originalname.includes('\\'))
      return cb(new Error('Invalid filename'));
    if (file.originalname.length > 255)
      return cb(new Error('Filename is too long (max 255 characters)'));
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext && !ALLOWED_EXTENSIONS.includes(ext as typeof ALLOWED_EXTENSIONS[number]))
      return cb(new Error(`File type not allowed. Allowed types: ${ALLOWED_EXTENSIONS.join(', ')}`));
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype))
      return cb(new Error(`MIME type not allowed. Allowed types: ${ALLOWED_MIME_TYPES.join(', ')}`));
    cb(null, true);
  },
});

export const attachmentUpload = upload.single('file');
export const goalAttachmentUpload = upload.array('files', 10);

/** `dependsOnPlans` of a plan update: plan ids, or undefined when the field is absent; an Error when it is malformed. */
function parsePrerequisiteIds(value: unknown): string[] | undefined | Error {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !validateUUID(id, 'Plan ID').valid)) {
    return new Error('dependsOnPlans must be an array of plan ids');
  }
  return value as string[];
}

/** Answers a refused prerequisite change or deletion with its status, code and details; false for any other error. */
function sendPrerequisiteError(res: Response, error: unknown): boolean {
  if (error instanceof PlanDeferredGenerationError) { res.status(error.status).json({ error: error.message, code: error.code }); return true; }
  if (!(error instanceof PlanPrerequisiteError)) return false;
  res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
  return true;
}

interface PlannerRoutesDeps {
  db: Knex; enqueueEpics?: boolean;
  /** Resolves the `repository` filter to a configured, visible repository. */
  repositoryScope?: RepositoryScopeResolver;
}

export function createPlannerRoutes(deps: PlannerRoutesDeps) {
  const { db } = deps;
  const repositoryScope = deps.repositoryScope ?? resolveRepositoryScope;
  const ownershipVerifier = (draftId: string, userId: string, fields?: string[]) => verifyDraftOwnership(db!, draftId, userId, fields);
  const sendExecutionSettingsResponse = (res: Response, updatedConfig: DraftExecutionConfig): void => { res.json({ success: true, useEpic: updatedConfig.useEpic ?? false, autoMerge: updatedConfig.autoMerge ?? false, epicOnComplete: resolveEpicOnComplete(updatedConfig.epicOnComplete), runUltrafix: updatedConfig.runUltrafix ?? false, ultrafixGoal: updatedConfig.ultrafixGoal ?? null, ultrafixMaxCycles: updatedConfig.ultrafixMaxCycles ?? null, ultrafixValidation: updatedConfig.ultrafixValidation ?? null, maxPlanCostUsd: updatedConfig.maxPlanCostUsd ?? null }); };
  async function listRepositories(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    try {
      let query = db!('task_drafts').select('repository').count('* as count');
      if (!isDemoMode()) query = query.where({ user_id: req.user!.id });
      const results = await query.groupBy('repository').orderBy('repository') as { repository: string; count: number | string }[];
      const repositories = results.map((row) => ({
        repo: row.repository, count: typeof row.count === 'string' ? parseInt(row.count, 10) : row.count
      }));
      res.json({ repositories, total: repositories.reduce((sum: number, r: { count: number }) => sum + r.count, 0) });
    } catch (error) {
      console.error('List repositories error:', error);
      res.status(500).json({ error: 'Failed to fetch repositories' });
    }
  }

  async function listDrafts(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    try {
      const paginationResult = validatePagination(req.query.page, req.query.limit, { maxLimit: 100, defaultLimit: 10 });
      if (!paginationResult.valid) { res.status(400).json({ error: paginationResult.error }); return; }
      const { page, limit, offset } = paginationResult.params!;

      const validStatuses = ['draft', 'review', 'generating', 'refining', 'executed', 'approved', 'merged', 'pr_created'] as const;
      const statusValidation = validateEnum(req.query.status, ['all', ...validStatuses], 'Status');
      if (!statusValidation.valid) { res.status(400).json({ error: statusValidation.error }); return; }

      const repository = await repositoryScopeOrRespond(req, res, req.query.repository, { resolver: repositoryScope, context: '/api/planner/drafts' });
      if (repository === null) return;
      const search = req.query.search as string | undefined;
      const status = req.query.status as string | undefined;
      const excludeStatuses = req.query.excludeStatuses as string | undefined;
      let query = db!('task_drafts');
      if (!isDemoMode()) query = query.where({ user_id: req.user!.id });

      // Drafts keep the spelling they were created with.
      if (repository !== ALL_REPOSITORIES) query = query.andWhereRaw('repository = ? COLLATE NOCASE', [repository]);
      if (status && status !== 'all' && (validStatuses as readonly string[]).includes(status)) query = query.andWhere('status', status);

      if (excludeStatuses) {
        const statusesToExclude = excludeStatuses.split(',').filter(s => (validStatuses as readonly string[]).includes(s.trim()));
        if (statusesToExclude.length > 0) query = query.whereNotIn('status', statusesToExclude);
      }

      const searchWords = parseSearchWords(search);
      if (searchWords.length > 0) {
        query = query.andWhere(function() {
          for (const word of searchWords) {
            const wordPattern = `%${word}%`;
            this.orWhere('name', 'like', wordPattern)
              .orWhere('initial_prompt', 'like', wordPattern);
          }
        });
      }

      let drafts = await timeApiStage('sql.drafts.list', () => query
        .select('draft_id', 'user_id', 'name', 'repository', 'status', 'updated_at', 'created_at', 'initial_prompt', 'paused', 'paused_at')
        .orderBy('updated_at', 'desc'));

      if (searchWords.length > 0) { const exactPhrase = search!.trim().toLowerCase(); const scoredDrafts = scoreDrafts(drafts, searchWords, exactPhrase); sortDraftsByScore(scoredDrafts); drafts = removeSearchScore(scoredDrafts); }

      const attributedDrafts = await attachCreator(drafts.slice(offset, offset + limit) as Array<Record<string, unknown> & { draft_id: string; user_id: string }>, 'user_id', 'created_by');
      // `user_id` is read only to resolve `created_by`; the list does not expose the raw id.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const paginatedDrafts = attributedDrafts.map(({ user_id: _userId, ...draft }) => draft);
      const draftIds = paginatedDrafts.map((d: { draft_id: string }) => d.draft_id);
      if (draftIds.length > 0) {
        const issues = await timeApiStage('sql.drafts.issue-status', () =>
          db!('plan_issues').whereIn('draft_id', draftIds).select('id', 'draft_id', 'repository', 'pr_number', 'status')
        );
        // Counts must not claim refinement whose follow-up work already ended.
        const issueSummaries = buildIssueSummaryMap(await reconcilePlanIssueRefinement(issues));
        attachIssueSummaries(paginatedDrafts as Array<Record<string, unknown> & { draft_id: string }>, issueSummaries);
      }

      res.json({
        drafts: paginatedDrafts,
        total: drafts.length,
        page,
        limit,
        hasMore: offset + paginatedDrafts.length < drafts.length
      });
    } catch (error) {
      console.error('List drafts error:', error);
      res.status(500).json({ error: 'Failed to fetch drafts' });
    }
  }

  async function createDraft(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const { repository, prompt, todoIds, mode } = req.body;

    if (mode !== undefined && mode !== 'generate' && mode !== 'import') {
      res.status(400).json({ error: 'Mode must be generate or import' }); return;
    }
    const repoValidation = validateRepository(repository);
    if (!repoValidation.valid) { res.status(400).json({ error: repoValidation.error }); return; }
    if (prompt !== undefined && typeof prompt !== 'string') { res.status(400).json({ error: 'Prompt must be a string' }); return; }
    if (todoIds !== undefined && (!Array.isArray(todoIds) || !todoIds.every(id => typeof id === 'string'))) {
      res.status(400).json({ error: 'todoIds must be an array of strings' }); return;
    }

    try {
      const draftId = crypto.randomUUID();
      const name = mode === 'import' ? 'Imported plan' : prompt || 'Untitled Plan';
      await db!('task_drafts')
        .insert({
          draft_id: draftId, user_id: req.user!.id, repository, initial_prompt: prompt, name,
          ...(mode !== undefined && { context_config: JSON.stringify({ mode }) }),
        });

      if (Array.isArray(todoIds) && todoIds.length > 0) await linkTodosToDraft(todoIds, draftId, req.user!.id);

      await rememberCreator(req.user);
      const draft = await db!('task_drafts').where({ draft_id: draftId }).first();
      res.status(201).json(draft);
    } catch (error) {
      console.error('Create draft error:', error);
      res.status(500).json({ error: 'Failed to create draft' });
    }
  }

  async function getDraft(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) { res.status(400).json({ error: idValidation.error }); return; }

    try {
      const draftQuery = db!('task_drafts').where({ draft_id: req.params.id });
      let draft = await draftQuery.first();
      if (!draft) { res.status(404).json({ error: 'Draft not found' }); return; }
      if (!isDemoMode() && draft.user_id !== req.user!.id) { res.status(403).json({ error: 'Unauthorized access to draft' }); return; }

      draft = await recoverStaleRefinement(db!, draft);

      const parsedDraft = parseDraftJsonFields(draft) as Record<string, unknown> & { task_title?: string };
      parsedDraft.task_title = draft.name;
      parsedDraft.created_by = await projectCreator(draft.user_id);
      parsedDraft.spend = await readPlanSpendForResponse(draft.draft_id, db!);
      Object.assign(parsedDraft, await readPlanPauseAndCeiling(draft, db!, (parsedDraft.spend as { totalUsd?: number } | null)?.totalUsd));
      parsedDraft.preflight = await readPlanPreflight(req.params.id, draft.status, db!);
      parsedDraft.landedAt = draft.landed_at ?? null;
      parsedDraft.epicTrackingIssue = storedEpicTrackingIssue(draft.context_config);
      parsedDraft.dependsOnPlans = await listPlanPrerequisites(draft.draft_id, { database: db! });
      parsedDraft.waitingStart = await readPlanWaitingState(draft.draft_id, { database: db! });
      Object.assign(parsedDraft, deferredGenerationFields(draft.context_config));

      res.json(parsedDraft);
    } catch (error) {
      console.error('Get draft error:', error);
      res.status(500).json({ error: 'Failed to fetch draft' });
    }
  }

  async function updateDraft(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) { res.status(400).json({ error: idValidation.error }); return; }

    try {
      const ownership = await verifyDraftOwnership(db!, req.params.id, req.user!.id);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const { plan_json, context_config, status, name, chat_history, initial_prompt, dependsOnPlans } = req.body;
      const prerequisiteIds = parsePrerequisiteIds(dependsOnPlans);
      if (prerequisiteIds instanceof Error) { res.status(400).json({ error: prerequisiteIds.message }); return; }
      const applyDeferredGeneration = parseDeferredGenerationUpdate(req.body, { source: 'rest', ...restStartRequester(req) });
      const updateData: Record<string, unknown> = { updated_at: db!.fn.now() };
      if (Array.isArray(plan_json)) {
        const prepared = preparePlanForStorage(plan_json);
        if (!prepared.valid) { res.status(400).json({ error: prepared.error, code: 'PLAN_INVALID', details: { errors: prepared.errors } }); return; }
        Object.assign(updateData, planStorageUpdates(db!, prepared, 'manual_edit'));
      } else if (plan_json === null) {
        updateData.plan_json = null;
      } else if (plan_json !== undefined) {
        res.status(400).json({ error: 'plan_json must be an array of plan items' }); return;
      }
      if (context_config !== undefined) updateData.context_config = JSON.stringify(context_config);
      if (status !== undefined) updateData.status = status;
      if (name !== undefined) updateData.name = name;
      if (chat_history !== undefined) updateData.chat_history = JSON.stringify(chat_history);
      if (initial_prompt !== undefined) updateData.initial_prompt = initial_prompt;

      await db!.transaction(async trx => {
        await trx('task_drafts').where({ draft_id: req.params.id }).update(updateData);
        // A caller may add only plans it can read: its own.
        if (prerequisiteIds) await setPlanPrerequisites(req.params.id, prerequisiteIds, { database: trx, canRead: candidate => candidate.user_id === req.user!.id });
        // The setting, or a check of the prerequisite change against the stored one (a deferred plan keeps a prerequisite).
        await applyDeferredGeneration(trx, req.params.id, Boolean(prerequisiteIds));
      });
      const updated = await db!('task_drafts').where({ draft_id: req.params.id }).first();
      if (updated) {
        const responseData: Record<string, unknown> & { task_title?: string } = { ...updated }; responseData.task_title = updated.name;
        responseData.dependsOnPlans = await listPlanPrerequisites(req.params.id, { database: db! });
        Object.assign(responseData, deferredGenerationFields(updated.context_config));
        res.json(responseData);
      } else { res.json(updated); }
    } catch (error) {
      if (sendPrerequisiteError(res, error)) return;
      console.error('Update draft error:', error);
      res.status(500).json({ error: 'Failed to update draft' });
    }
  }

  async function deleteDraft(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) { res.status(400).json({ error: idValidation.error }); return; }
    try {
      const ownership = await verifyDraftOwnership(db!, req.params.id, req.user!.id);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      await assertPlanDeletable(req.params.id, { database: db! });
      await db!('task_drafts').where({ draft_id: req.params.id }).delete();
      res.status(204).send();
    } catch (error) {
      if (sendPrerequisiteError(res, error)) return;
      console.error('Delete draft error:', error);
      res.status(500).json({ error: 'Failed to delete draft' });
    }
  }

  const uploadAttachment = withAuthCheck(db, createUploadAttachmentHandler({
    verifyOwnership: ownershipVerifier,
    tempRoot: uploadDir,
  }));
  const getContextStats = withAuthCheck(db, createGetContextStatsHandler({ verifyOwnership: ownershipVerifier }));
  const previewContext = withAuthCheck(db, createPreviewContextHandler({ verifyOwnership: ownershipVerifier, validateInput: validatePreviewInput, db }));
  const deleteAttachment = withAuthCheck(db, createDeleteAttachmentHandler({ verifyOwnership: ownershipVerifier }));

  async function resetDraftToSetup(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) { res.status(400).json({ error: idValidation.error }); return; }
    try {
      const ownership = await verifyDraftOwnership(db!, req.params.id, req.user!.id, ['user_id', 'status', 'context_config']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      if (ownership.draft!.status !== 'review') { res.status(400).json({ error: 'Can only reset drafts that are in review status' }); return; }
      await db!('task_drafts').where({ draft_id: req.params.id }).update({ status: 'draft', plan_json: null, chat_history: null, updated_at: db!.fn.now() });
      const updated = await db!('task_drafts').where({ draft_id: req.params.id }).first();
      const parsedDraft = parseDraftJsonFields(updated) as Record<string, unknown> & { task_title?: string };
      parsedDraft.task_title = updated.name;
      res.json(parsedDraft);
    } catch (error) {
      console.error('Reset draft to setup error:', error);
      res.status(500).json({ error: 'Failed to reset draft' });
    }
  }

  const getAttachmentContent = withAuthCheck(db, createGetAttachmentContentHandler({ verifyOwnership: ownershipVerifier }));
  const listPlanRevisions = withAuthCheck(db, createListPlanRevisionsHandler({ db, verifyOwnership: ownershipVerifier }));
  const getPlanRevision = withAuthCheck(db, createGetPlanRevisionHandler({ db, verifyOwnership: ownershipVerifier }));
  const restorePlanRevision = withAuthCheck(db, createRestorePlanRevisionHandler({ db, verifyOwnership: ownershipVerifier }));
  const getRepositoryInfo = withAuthCheck(db, createGetRepositoryInfoHandler({ verifyOwnership: ownershipVerifier }));
  const downloadContext = withAuthCheck(db, createDownloadContextHandler({ verifyOwnership: ownershipVerifier }));
  const getIssues = withAuthCheck(db, createGetIssuesHandler({ verifyOwnership: ownershipVerifier }));
  const implementIssue = withAuthCheck(db, createImplementIssueHandler({ verifyOwnership: ownershipVerifier }, { enqueueEpics: deps.enqueueEpics }));
  const updateIssue = withAuthCheck(db, createUpdateIssueHandler({ verifyOwnership: ownershipVerifier }));
  const getExecutionQueue = withAuthCheck(db, createGetExecutionQueueHandler({ verifyOwnership: ownershipVerifier }));
  const queueRemaining = withAuthCheck(db, createQueueRemainingHandler({ verifyOwnership: ownershipVerifier }));
  const cancelPendingStart = withAuthCheck(db, createCancelPendingStartHandler({ verifyOwnership: ownershipVerifier }));
  const listBlockedEvents = withAuthCheck(db, createListBlockedEventsHandler({ verifyOwnership: ownershipVerifier }));
  const skipQueueIssue = withAuthCheck(db, createSkipQueueIssueHandler({ verifyOwnership: ownershipVerifier }));
  const retryQueueIssue = withAuthCheck(db, createRetryQueueIssueHandler({ verifyOwnership: ownershipVerifier }));
  const validateContextRepository = withAuthCheck(db, createValidateContextRepositoryHandler());

  const generate = createGenerateHandler(db);
  const refine = createRefineHandler(db);
  const finalize = createFinalizeHandler(db);
  const abortGeneration = createAbortGenerationHandler(db);
  const abortRefinement = createAbortRefinementHandler(db);
  const reviseDraft = createReviseDraftHandler(db);

  async function draftPauseAction(req: FlatRequest, res: Response, action: 'pause' | 'resume'): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    try {
      const ownership = await verifyDraftOwnership(db!, req.params.id, req.user!.id);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      const result = action === 'pause' ? await pauseDraft(req.params.id) : await resumeDraft(req.params.id);
      if (!result.success) {
        // A spend-ceiling pause stays while spend is at or above the ceiling: 409 names both amounts.
        if (result.code) { res.status(409).json({ error: result.error, code: result.code, pauseReason: result.pauseReason ?? null, pauseDetails: result.pauseDetails ?? null }); return; }
        res.status(400).json({ error: result.error }); return;
      }
      res.json({ paused: result.paused, pausedAt: result.pausedAt, pauseReason: result.pauseReason ?? null, pauseDetails: result.pauseDetails ?? null });
    } catch (error) {
      console.error(`${action} draft error:`, error);
      res.status(500).json({ error: `Failed to ${action} draft execution` });
    }
  }
  const pauseDraftExecution = (req: FlatRequest, res: Response) => draftPauseAction(req, res, 'pause');
  const resumeDraftExecution = (req: FlatRequest, res: Response) => draftPauseAction(req, res, 'resume');

  async function updateExecutionSettings(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) { res.status(400).json({ error: idValidation.error }); return; }

    try {
      const ownership = await verifyDraftOwnership(db!, req.params.id, req.user!.id, ['user_id', 'context_config']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      const existingConfig = parseExistingExecutionConfig(ownership.draft!.context_config);
      const updatedConfig = buildUpdatedExecutionConfig(existingConfig, req.body as Record<string, unknown>);
      const persistedConfig = mergeExecutionContextConfig(ownership.draft!.context_config, updatedConfig);

      await db!('task_drafts').where({ draft_id: req.params.id }).update({ context_config: JSON.stringify(persistedConfig), updated_at: db!.fn.now() });
      sendExecutionSettingsResponse(res, updatedConfig);
    } catch (error) {
      if (error instanceof ExecutionSettingsValidationError) {
        res.status(400).json({ error: error.message });
        return;
      }
      if (error instanceof ExecutionSettingsContextConfigError) {
        res.status(409).json({ error: error.message });
        return;
      }
      console.error('Update execution settings error:', error);
      res.status(500).json({ error: 'Failed to update execution settings' });
    }
  }

  return {
    listRepositories, listDrafts, createDraft, getDraft, updateDraft, deleteDraft,
    uploadAttachment, deleteAttachment, getAttachmentContent, getRepositoryInfo,
    getContextStats, previewContext, downloadContext, generate, refine, finalize,
    resetDraftToSetup, getIssues, implementIssue, updateIssue, getExecutionQueue, queueRemaining, cancelPendingStart,
    listBlockedEvents, skipQueueIssue, retryQueueIssue,
    validateContextRepository, abortGeneration, abortRefinement, reviseDraft,
    pauseDraftExecution, resumeDraftExecution, updateExecutionSettings,
    listPlanRevisions, getPlanRevision, restorePlanRevision,
  };
}
