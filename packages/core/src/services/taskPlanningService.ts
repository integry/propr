/**
 * Task planning service - facade module that re-exports from the taskPlanning/ subdirectory.
 * This maintains backwards compatibility with existing imports.
 */

import { duplicatePlanItemIdErrors, preparePlanItemsFromModel } from '@propr/shared';
import { loadPlannerTextSources } from './planning/plannerTextSources.js';
import { db } from '../db/connection.js';
import { loadSummaryContextRows, summaryFallbackNotice } from './relevance/contextBuilder.js';
import logger from '../utils/logger.js';
import { PathValidationService } from './pathValidationService.js';
import type { Knex } from 'knex';
import {
  updateTraceForRun, parseGenerationTrace, buildDraftUpdateTraceSnapshot, findFilesForPlan, getModelHardLimit, parseContextConfig, checkoutBaseBranch, truncateToSentences, PlanningFailedError
} from './planning/index.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { planDigest } from './taskPlanning/planAuthorship.js';
import { reviewPlanPanel, validateImportedPlan, parseRoutingModel } from './taskPlanning/planPeerReview.js';
export { reviewPlanPanel } from './taskPlanning/planPeerReview.js';
export { combinePlanAuthors, planDigest, planAuthorModels } from './taskPlanning/planAuthorship.js';
import { loadSettings } from '../config/configManager.js';
import { resolveConfiguredModel } from '../config/configuredModel.js';
import { buildPlanImportSource } from './taskPlanning/planImport.js';
import { AgentRegistry } from '../agents/AgentRegistry.js';
import { recordCompletedGenerationStop } from './taskPlanning/plannerOperationFence.js';
import { lockPlanRow } from './taskPlanning/planStartAdmission.js';
import { withCurrentDeferredConfig } from './taskPlanning/planDeferredGenerationSetting.js';

// Re-export everything from the taskPlanning module
export * from './taskPlanning/index.js';

// Re-export from planning module
export { BranchNotFoundError, PlanningFailedError, PlanImportInputError, buildFullContext } from './planning/index.js';
export type { SmartFileSelection, PreviewStats, PreviewResult, GenerateContextPreviewOptions } from './planning/index.js';
export { generateContextPreview } from './planning/index.js';
export { checkoutBranch } from './planning/index.js';
export type { Granularity, TaskDraftConfig, ContextRepository } from './planning/index.js';

// Import from taskPlanning for internal use
import {
  parseAttachments, loadImageAttachmentsAsBase64, parseDraftContextConfig,
  calculateTokenBudgets, generateContextWithRetry, callLLMForPlan, buildInitialChatHistory,
  type GeneratePlanOptions, type GranularityEnforcementMetadata, type Plan, type TaskDraft
} from './taskPlanning/index.js';

const MAX_ATTACHMENT_PERCENT = 0.25;
const BUDGET_SAFETY_FACTOR = 0.85;

function updateGenerationTrace(
  draftId: string,
  step: string,
  status: Parameters<typeof updateTraceForRun>[2],
  options: { runId: string; data?: Record<string, unknown> },
) {
  return updateTraceForRun(draftId, step, status, { expectedRunId: options.runId, data: options.data });
}

interface GenerationCompletionOptions {
  database: Knex;
  draftId: string;
  runId: string;
  initialPlan?: Plan;
  expectedTrace: string;
  updates: Record<string, unknown>;
}

export async function persistGenerationCompletion(options: GenerationCompletionOptions): Promise<boolean> {
  const { database, draftId, runId, expectedTrace, updates } = options;
  if (parseGenerationTrace(expectedTrace).runId !== runId) return false;

  const complete = async (trx: Knex, values: Record<string, unknown>) => Number(await trx('task_drafts').where({
    draft_id: draftId,
    status: 'generating',
    generation_trace: expectedTrace,
  }).update({ ...values, plan_cause: options.initialPlan && values.status === 'review' ? 'refinement' : 'generation' })) === 1;
  const finish = async (trx: Knex, values: Record<string, unknown>) => {
    const committed = await complete(trx, values);
    if (committed && values.status === 'review') await recordCompletedGenerationStop(trx, draftId, runId);
    return committed;
  };
  if (typeof updates.context_config !== 'string') return database.transaction(trx => finish(trx, updates));
  // The context was read when the generation began: a deferred-generation setting saved meanwhile
  // (turning the automation off) and the chain's marker are kept as they are now, not restored from it.
  return database.transaction(async trx => {
    const row = await lockPlanRow<{ context_config?: unknown }>(trx, draftId, ['context_config']);
    if (!row) return false;
    let next: Record<string, unknown>;
    try {
      next = JSON.parse(updates.context_config as string) as Record<string, unknown>;
    } catch {
      return finish(trx, updates);
    }
    if (options.initialPlan) {
      const claimed = await complete(trx, { plan_json: JSON.stringify(options.initialPlan) });
      if (!claimed) return false;
    }
    return finish(trx, { ...updates, context_config: JSON.stringify(withCurrentDeferredConfig(next, row.context_config)) });
  });
}

function calculateMaxImageBytesForPlanning(tokenLimit: number, imageCount: number): number | undefined {
  if (imageCount <= 0) {
    return undefined;
  }
  const attachmentBudgetTokens = Math.floor(tokenLimit * BUDGET_SAFETY_FACTOR * MAX_ATTACHMENT_PERCENT);
  const perImageTokens = Math.max(1, Math.floor(attachmentBudgetTokens / imageCount));
  return Math.floor((perImageTokens * 3) / 1.1);
}

function isImportGeneration(config: ReturnType<typeof parseDraftContextConfig>): boolean { return config?.mode === 'import'; }
async function configuredGenerationRoute(config: ReturnType<typeof parseDraftContextConfig>, settings: Awaited<ReturnType<typeof loadSettings>>): Promise<string> {
  return configModelFromDraft(config) || await resolveConfiguredModel(settings.planner_generation_model);
}
function peerReviewEnabled(overrides: NonNullable<ReturnType<typeof parseDraftContextConfig>>['peerReview'], settings: Awaited<ReturnType<typeof loadSettings>>): boolean | undefined {
  return overrides?.enabled ?? settings.planner_peer_review_enabled;
}

export async function generatePlan(options: GeneratePlanOptions): Promise<Plan> {
  const { draftId, worktreePath, githubToken, correlationId, runId } = options;
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;

  if (!db) throw new Error('Database not available');

  const draft = await db<TaskDraft>('task_drafts').where({ draft_id: draftId }).first();
  if (!draft) throw new Error(`Draft not found: ${draftId}`);

  const parsedContextConfig = parseDraftContextConfig(draft.context_config, draftId, correlatedLogger);
  const importing = isImportGeneration(parsedContextConfig);
  const importedSource = importing
    ? await buildPlanImportSource(draft.initial_prompt, parseAttachments(draft.attachments))
    : undefined;

  const settings = await loadSettings();
  const requestedGenerationModel = await configuredGenerationRoute(parsedContextConfig, settings);
  const registry = AgentRegistry.getInstance();
  await registry.ensureInitialized();
  const generationRoute = registry.beginRoutingSession(parseRoutingModel(requestedGenerationModel));
  const generationSelection = await generationRoute.select();
  const generationModel = `${generationSelection.physicalAgentAlias}:${generationSelection.physicalModel}`;
  const llmOptions = {
    draftId, runId, githubToken, repository: draft.repository,
    correlationId, model: generationModel, routingSession: generationRoute,
  };

  const generated = await buildInitialGeneratedPlan({ options, draft, parsedContextConfig, importedSource, settings, registry, generationModel, llmOptions, correlatedLogger });
  const { fullContext, enforcementMetadata } = generated;
  let { validatedPlan, authorModels } = generated;
  correlatedLogger.info({ taskCount: validatedPlan.length }, 'Plan generated successfully');

  // Add trace step for granularity enforcement if tasks were merged
  if (enforcementMetadata?.enforced) {
    await updateGenerationTrace(draftId, 'granularity_enforcement', 'completed', {
      runId,
      data: {
        originalTaskCount: enforcementMetadata.originalTaskCount, finalTaskCount: enforcementMetadata.finalTaskCount,
        granularity: enforcementMetadata.granularity, message: enforcementMetadata.message
      }
    });
    correlatedLogger.info({ originalTaskCount: enforcementMetadata.originalTaskCount, finalTaskCount: enforcementMetadata.finalTaskCount }, 'Granularity enforcement applied - added trace step');
  }

  let finalTrace = await updateGenerationTrace(draftId, importing ? 'import' : 'llm', 'completed', { runId, data: { generationModel: authorModels?.[0], authorModels, planDigest: planDigest(validatedPlan) } });
  const originalPlan = validatedPlan;
  const overrides = parsedContextConfig?.peerReview;
  if (peerReviewEnabled(overrides, settings)) {
    await updateGenerationTrace(draftId, 'peer_review', 'in_progress', { runId });
    const reviewed = await reviewPlanPanel({
      draftId, worktreePath: worktreePath ?? '', githubToken, correlationId, generationModel: requestedGenerationModel,
      authorModels, assertCurrent: async () => {
        const current = await db('task_drafts').where({ draft_id: draftId, status: 'generating' }).first('generation_trace');
        if (!current || parseGenerationTrace(current.generation_trace).runId !== runId) throw new Error('Plan generation is no longer active');
      },
      brief: draft.initial_prompt, repository: draft.repository, context: fullContext ?? '',
      plan: validatedPlan, settings, overrides,
    });
    validatedPlan = reviewed.plan;
    authorModels = reviewed.authorModels;
    finalTrace = await updateGenerationTrace(draftId, 'peer_review', 'completed', { runId, data: { authorModels, planDigest: planDigest(validatedPlan), cycles: reviewed.cycles } });
  }


  // Persist the virtual request, never the implementation detail selected for this call.
  const updatedContextConfig = { ...parsedContextConfig, generationModel: requestedGenerationModel, granularityEnforcement: enforcementMetadata };

  // Build initial chat history with user prompt summary and assistant confirmation
  const planTitle = importedSource?.title ?? truncateToSentences(draft.initial_prompt);
  const chatHistory = buildInitialChatHistory(importedSource ? planTitle : draft.initial_prompt, validatedPlan.length);
  correlatedLogger.info({ taskCount: validatedPlan.length, messageCount: chatHistory.length }, 'Built initial chat history for refinement');

  const chatHistoryJson = serializeInitialChatHistory(chatHistory, correlatedLogger);
  const completed = await persistGenerationCompletion({
    database: db,
    draftId,
    runId,
    initialPlan: originalPlan !== validatedPlan ? originalPlan : undefined,
    expectedTrace: JSON.stringify(finalTrace),
    updates: {
      plan_json: JSON.stringify(validatedPlan), context_config: JSON.stringify(updatedContextConfig),
      generated_context: fullContext, chat_history: chatHistoryJson, status: 'review',
      name: planTitle, updated_at: db.fn.now()
    }
  });
  if (!completed) {
    throw new Error(`Planner generation run ${runId} is no longer active`);
  }

  // Emit final completion event so the UI can transition without polling
  const eventPublisher = getEventPublisher();
  const published = await eventPublisher.publishDraftUpdate({
    draftId,
    runId,
    step: 'complete',
    status: 'completed',
    draftStatus: 'review',
    generationTrace: buildDraftUpdateTraceSnapshot(finalTrace)
  });
  if (!published) {
    correlatedLogger.warn('Failed to publish completion event — client will resync via safety-net poll');
  }

  return validatedPlan;
}

async function buildInitialGeneratedPlan(input: { options: GeneratePlanOptions; draft: TaskDraft; parsedContextConfig: ReturnType<typeof parseDraftContextConfig>;
  importedSource: Awaited<ReturnType<typeof buildPlanImportSource>> | undefined; settings: Awaited<ReturnType<typeof loadSettings>>;
  registry: AgentRegistry; generationModel: string; llmOptions: Pick<Parameters<typeof callLLMForPlan>[0], 'draftId' | 'runId' | 'githubToken' | 'repository' | 'correlationId' | 'model' | 'routingSession'>;
  correlatedLogger: Pick<typeof logger, 'info' | 'warn' | 'error' | 'debug'>;
}) {
  const { draftId, runId, worktreePath, githubToken, correlationId } = input.options;
  const { draft, parsedContextConfig, importedSource, settings, registry, generationModel, llmOptions, correlatedLogger } = input;
  let fullContext: string | null = null;
  let validatedPlan: Plan;
  let authorModels: string[] | undefined;
  let enforcementMetadata: GranularityEnforcementMetadata | undefined;
  if (importedSource) {
    const result = await callLLMForPlan({
      ...llmOptions, mode: 'import', fullContext: importedSource.text, tokenLimit: getModelHardLimit(generationModel),
    });
    validatedPlan = validateImportedPlan(result.plan);
    authorModels = result.authorModels;
  } else {
    if (!worktreePath) throw new Error('Repository workspace is required for plan generation');
    const config = parseContextConfig(parsedContextConfig && { ...parsedContextConfig, generationModel }, generationModel);
    fullContext = await generateRepositoryContext({
      draft, draftId, runId, worktreePath, githubToken, correlationId, generationModel,
      config, rawContextLevel: parsedContextConfig?.contextLevel, correlatedLogger, registry,
      contextModelSetting: settings.planner_context_model,
    });
    // The coding model handles JSON repair independently of the generation model.
    // Keep routing lazy so successful plans consume no repair capacity.
    const repairModel = await resolveConfiguredModel();
    const repairRoute = registry.beginRoutingSession(parseRoutingModel(repairModel));
    const result = await callLLMForPlan({
      ...llmOptions, mode: 'generate', fullContext, worktreePath, tokenLimit: config.tokenLimit,
      granularity: config.granularity, repairModel, repairRoutingSession: repairRoute,
    });
    authorModels = result.authorModels;
    enforcementMetadata = result.enforcementMetadata;
    // Duplicate ids are ambiguous because either copy could own the dependents.
    const duplicateIds = duplicatePlanItemIdErrors(result.plan);
    if (duplicateIds.length) throw new PlanningFailedError(`The generated plan has duplicate task ids, so nothing was saved. ${duplicateIds[0].message} Regenerate the plan.`);
    validatedPlan = preparePlanItemsFromModel(await PathValidationService.validateAndRepair(worktreePath, result.plan, { correlationId }));
  }
  return { fullContext, validatedPlan, authorModels, enforcementMetadata };
}

function serializeInitialChatHistory(
  chatHistory: ReturnType<typeof buildInitialChatHistory>,
  correlatedLogger: Pick<typeof logger, 'warn'>,
): string {
  try {
    return JSON.stringify(chatHistory);
  } catch (error) {
    correlatedLogger.warn({ error: (error as Error).message }, 'Failed to serialize chat history, using empty array');
    return '[]';
  }
}

async function generateRepositoryContext(options: GeneratePlanOptions & {
  worktreePath: string;
  draft: TaskDraft;
  config: ReturnType<typeof parseContextConfig>;
  generationModel: string;
  rawContextLevel: TaskDraft['context_config']['contextLevel'];
  correlatedLogger: Pick<typeof logger, 'info' | 'warn' | 'error' | 'debug'>;
  registry: AgentRegistry;
  contextModelSetting?: string;
}): Promise<string> {
  const {
    draft, draftId, runId, worktreePath, githubToken, correlationId, config, rawContextLevel,
    generationModel, correlatedLogger, registry, contextModelSetting,
  } = options;
  if (!draft.initial_prompt) throw new Error('Draft has no initial prompt');
  const requestedContextModel = await resolveConfiguredModel(contextModelSetting);
  const contextRoute = registry.beginRoutingSession(parseRoutingModel(requestedContextModel));
  const contextSelection = await contextRoute.select();
  const contextModel = `${contextSelection.physicalAgentAlias}:${contextSelection.physicalModel}`;
  // Use the effective generation model: draft config > global setting
  correlatedLogger.info({ draftId, granularity: config.granularity, contextLevel: config.contextLevel, tokenLimit: config.tokenLimit, rawContextLevel, generationModel, draftGenerationModel: config.generationModel }, 'Parsed context config for plan generation');

  // Parse and load attachments after context config so images can be sized for the selected token budget.
  const attachments = parseAttachments(draft.attachments);
  const imageAttachmentCount = attachments.filter(a => a.type === 'image').length;
  const maxImageBytes = calculateMaxImageBytesForPlanning(config.tokenLimit, imageAttachmentCount);
  const { images: base64Images, totalTokens: imageTokens } = await loadImageAttachmentsAsBase64(attachments, correlatedLogger, { maxImageBytes });
  const { section: textSourceSection, tokens: textAttachmentTokens } = await loadPlannerTextSources(attachments, config.tokenLimit, generationModel, draft.initial_prompt);
  const attachmentTokens = imageTokens + textAttachmentTokens;
  correlatedLogger.info({ attachmentCount: attachments.length, imageCount: base64Images.length, maxImageBytes, imageTokens, textAttachmentTokens, attachmentTokens }, 'Loaded attachments from draft');

  await checkoutBaseBranch(worktreePath, config.baseBranch, correlatedLogger);

  const relevantFilePaths = await findFilesForPlan({ draftId, worktreePath, draft, manualFiles: config.manualFiles, autoFiles: config.autoFiles, correlationId, contextModel, routingSession: contextRoute, branch: config.baseBranch });

  // Calculate estimated duration for context gathering based on file count
  const estimatedContextDuration = Math.min(5000 + (relevantFilePaths.length * 50), 30000);
  const contextStartedAt = new Date().toISOString();

  // Update trace with in_progress status and estimated duration
  await updateGenerationTrace(draftId, 'context', 'in_progress', {
    runId,
    data: {
      estimatedDuration: estimatedContextDuration,
      startedAt: contextStartedAt,
      fileCount: relevantFilePaths.length
    }
  });
  correlatedLogger.info({ fileCount: relevantFilePaths.length, compress: config.compress, estimatedDurationMs: estimatedContextDuration }, 'Generating context');

  // Resolve once for both candidate enrichment and the smart context (including retries).
  const summarySnapshot = await loadSummaryContextRows({ repoName: draft.repository, branch: config.baseBranch });
  const summaryMap = new Map(summarySnapshot.fileSummaries.map(s => [s.path, s.summary]));
  const candidateSummaries = relevantFilePaths.map(p => { const summary = summaryMap.get(p); return summary ? { path: p, summary } : null; }).filter((item): item is { path: string; summary: string } => item !== null);
  const fullSummaryText = (candidateSummaries.length ? summaryFallbackNotice(summarySnapshot) : '') + candidateSummaries.map(s => `FILE ${s.path}: ${s.summary}`).join('\n');

  // Calculate token budgets
  const budgets = calculateTokenBudgets({
    tokenLimit: config.tokenLimit, contextLevel: config.contextLevel, attachmentTokens, fullSummaryText,
    hasContextRepositories: !!(config.contextRepositories && config.contextRepositories.length > 0), correlatedLogger
  });

  // Generate context with retry logic
  const { fullContext, contextResult } = await generateContextWithRetry({
    worktreePath, config, relevantFilePaths, candidateSummaries, summarySnapshot, budgets, base64Images, textSourceSection,
    draft, draftId, runId, githubToken, correlationId, generationModel, contextModel, correlatedLogger
  });

  await updateGenerationTrace(draftId, 'context', 'completed', {
    runId,
    data: { includedFiles: contextResult.includedFiles, tokenCount: contextResult.totalTokens }
  });

  return fullContext;
}

function configModelFromDraft(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const model = (value as { generationModel?: unknown }).generationModel;
  return typeof model === 'string' && model.trim() ? model.trim() : undefined;
}
