/**
 * Context preview generation service.
 * Main entry point for generating context previews.
 */

import { db } from '../../db/connection.js';
import { TIKTOKEN_TO_CLAUDE_RATIO, getEffectiveTokenLimit, DEFAULT_CONTEXT_LEVEL, MAX_CONTEXT_LEVEL } from '../../config/modelLimits.js';
import { selectFilesWithinLimit, generateAdditionalContext } from '../context/index.js';
import logger from '../../utils/logger.js';

import { PlanningFailedError } from './planningErrors.js';
import { updateTrace } from './traceService.js';
import { loadPlannerTextSources } from './plannerTextSources.js';
import { buildFullContext, buildSmartSelection, getModelDisplayInfo } from './contextBuilders.js';
import { regenerateContext } from './contextRegeneration.js';
import { estimateUsagePercent } from '../../utils/llmEstimation.js';
import { getOpenRouterId } from '../../config/modelAliases.js';
import { truncateToSentences } from './sentenceTruncation.js';
import { lockEditableContextPreviewDraft } from './previewPersistence.js';
import {
  computeContentHash,
  parseDraftAttachments,
  parseExistingContextConfig,
  loadImagesFromAttachments,
  extractContextFromCache,
  getCacheInvalidationReason,
  calculateAdditionalContextBudget
} from './previewUtils.js';
import type {
  GenerateContextPreviewOptions,
  PreviewResult,
  TaskDraft,
  ContextCache,
  ContextData,
  ContextRepository,
  SmartFileSelection,
  MinimalLogger,
  AdditionalContextLoadResult
} from './planningTypes.js';

const DEFAULT_OUTPUT_TOKENS = 4000;

/**
 * In-flight context preview requests.
 * Used to coalesce duplicate requests for the same draft.
 * Key is draftId + contentHash, value is the pending promise.
 */
const inFlightPreviews = new Map<string, Promise<PreviewResult>>();

/**
 * Generate a unique key for tracking in-flight requests.
 * Based on draftId and content-affecting parameters.
 */
function getInFlightKey(params: { draftId: string; prompt: string; baseBranch: string; compress: boolean; files: string[] | undefined }): string {
  const { draftId, prompt, baseBranch, compress, files } = params;
  // Use a simplified hash of content-affecting parameters
  const filesKey = files?.sort().join(',') || '';
  return `${draftId}:${prompt.length}:${baseBranch}:${compress}:${filesKey.length}`;
}

interface FilteredFileData {
  filteredAutoFilePaths: string[];
  combinedFiles: string[];
  filteredFileTokenCounts: Record<string, number>;
}

/**
 * Filter files to exclude any paths in the excludedFiles set.
 */
function filterExcludedFiles(
  autoFilePaths: string[],
  manualFiles: string[],
  fileTokenCounts: Record<string, number>,
  excludedFiles?: string[]
): FilteredFileData {
  const excludedFilesSet = new Set(excludedFiles || []);
  const filteredAutoFilePaths = autoFilePaths.filter(f => !excludedFilesSet.has(f));
  const combinedFiles = [...new Set([...manualFiles, ...filteredAutoFilePaths])].filter(f => !excludedFilesSet.has(f));

  const filteredFileTokenCounts: Record<string, number> = {};
  for (const [path, tokens] of Object.entries(fileTokenCounts)) {
    if (!excludedFilesSet.has(path)) {
      filteredFileTokenCounts[path] = tokens;
    }
  }

  return { filteredAutoFilePaths, combinedFiles, filteredFileTokenCounts };
}

interface BuildPreviewResultParams {
  simulatedTokens: number;
  attachmentTokens: number;
  smartSummaryTokens: number;
  additionalContextTokens: number;
  additionalContextFiles: number;
  additionalContextFilesIncluded: Array<{ repository: string; path: string; score?: number; reason?: string }>;
  targetTokenLimit: number;
  generationModel?: string;
  repomixContextLength: number;
  simulatedIncludedFiles: string[];
  smartSelection: SmartFileSelection[];
  costEstimate: number;
  warnings: string[];
  correlatedLogger: MinimalLogger;
  canUseCache: boolean;
  /** Token counts per file for client-side context level simulation */
  fileTokenCounts: Record<string, number>;
}

/**
 * Build the final preview result with token calculations and stats.
 */
function buildPreviewResult(params: BuildPreviewResultParams): PreviewResult {
  const {
    simulatedTokens, attachmentTokens, smartSummaryTokens, additionalContextTokens,
    additionalContextFiles, additionalContextFilesIncluded, targetTokenLimit, generationModel,
    repomixContextLength, simulatedIncludedFiles, smartSelection, costEstimate, warnings,
    correlatedLogger, canUseCache, fileTokenCounts
  } = params;

  const estimatedActualTokens = Math.ceil(simulatedTokens * TIKTOKEN_TO_CLAUDE_RATIO);
  const additionalContextTokensEstimated = Math.ceil(additionalContextTokens * TIKTOKEN_TO_CLAUDE_RATIO);
  const totalTokens = estimatedActualTokens + attachmentTokens + smartSummaryTokens + additionalContextTokensEstimated;
  const maxTokensEstimated = Math.ceil(targetTokenLimit * TIKTOKEN_TO_CLAUDE_RATIO);
  const { modelName, modelMaxContextTokens } = getModelDisplayInfo(generationModel);

  const contextRepoSelection: SmartFileSelection[] = additionalContextFilesIncluded.map(f => ({
    path: f.path,
    reason: f.reason ?? 'Reference context',
    source: 'context-repo' as const,
    repository: f.repository,
    score: f.score ?? 0
  }));
  const fullSmartSelection = [...smartSelection, ...contextRepoSelection];

  correlatedLogger.info({
    usedCache: canUseCache, tiktokenCount: simulatedTokens, estimatedActualTokens, attachmentTokens,
    smartSummaryTokens, additionalContextTokens: additionalContextTokensEstimated, additionalContextFiles,
    totalTokens, maxTokensEstimated, costEstimate, fileCount: simulatedIncludedFiles.length, modelName, modelMaxContextTokens
  }, 'Context preview completed');

  const usageEstimatePercent = estimateUsagePercent(totalTokens);

  return {
    success: true,
    stats: {
      totalTokens, tiktokenCount: simulatedTokens, costEstimate, contextLength: repomixContextLength,
      fileCount: simulatedIncludedFiles.length, contextRepoFileCount: additionalContextFiles,
      attachmentTokens, maxTokens: maxTokensEstimated, modelName, modelMaxContextTokens,
      usageEstimatePercent
    },
    smartSelection: fullSmartSelection,
    warnings,
    fileTokenCounts
  };
}

interface LoadAdditionalContextOptions {
  contextRepositories: ContextRepository[];
  prompt: string;
  contextModel?: string;
  tokenBudget: number;
  githubToken: string;
  correlationId?: string;
  useFullBudget?: boolean;
  correlatedLogger: MinimalLogger;
}

/**
 * Load additional context from context repositories.
 */
async function loadAdditionalContextFromRepos(opts: LoadAdditionalContextOptions): Promise<AdditionalContextLoadResult> {
  const { contextRepositories, prompt, contextModel, tokenBudget, githubToken, correlationId, useFullBudget = false, correlatedLogger } = opts;
  const warnings: string[] = [];
  let additionalContext: string | undefined;
  let additionalContextTokens = 0;
  let additionalContextFiles = 0;
  let additionalContextFilesIncluded: Array<{ repository: string; path: string; score?: number; reason?: string }> = [];

  correlatedLogger.info({
    repositoryCount: contextRepositories.length,
    repositories: contextRepositories.map(r => r.repository),
    budgetTokens: tokenBudget
  }, 'Loading additional context from context repositories for preview');

  try {
    const additionalContextResult = await generateAdditionalContext({
      repositories: contextRepositories,
      prompt,
      contextModel,
      tokenBudget,
      authToken: githubToken,
      correlationId,
      useFullBudget,
      fastRelevance: true
    });

    if (additionalContextResult.repositoriesIncluded.length > 0) {
      additionalContext = additionalContextResult.context;
      additionalContextTokens = additionalContextResult.totalTokens;
      additionalContextFiles = additionalContextResult.totalFiles;
      additionalContextFilesIncluded = additionalContextResult.filesIncluded;
      correlatedLogger.info({
        repositoriesIncluded: additionalContextResult.repositoriesIncluded,
        totalTokens: additionalContextResult.totalTokens,
        totalFiles: additionalContextResult.totalFiles,
        errors: additionalContextResult.errors
      }, 'Loaded additional context for preview');
    }

    for (const err of additionalContextResult.errors) {
      warnings.push(`Failed to load context from ${err.repository}: ${err.error}`);
    }
  } catch (error) {
    correlatedLogger.warn({ error: (error as Error).message }, 'Failed to load additional context repositories');
    warnings.push(`Failed to load context repositories: ${(error as Error).message}`);
  }

  return { additionalContext, additionalContextTokens, additionalContextFiles, additionalContextFilesIncluded, warnings };
}

/**
 * Calculate cost estimate for tokens
 */
async function calculateCostEstimate(
  tokens: number,
  warnings: string[],
  correlatedLogger: MinimalLogger,
  modelId?: string,
): Promise<number> {
  try {
    const { getModelPricing } = await import('../pricingService.js');
    if (modelId) {
      const routedModelId = modelId.includes(':') ? modelId.substring(modelId.indexOf(':') + 1) : modelId;
      const pricing = await getModelPricing(getOpenRouterId(routedModelId));
      if (pricing) {
        return tokens * pricing.prompt + DEFAULT_OUTPUT_TOKENS * pricing.completion;
      }
    }
    warnings.push('Using fallback pricing - could not fetch current model pricing');
  } catch (err) {
    correlatedLogger.warn({ error: (err as Error).message }, 'Failed to get pricing');
    warnings.push('Using fallback pricing - pricing service error');
  }
  return (tokens / 1_000_000) * 3 + (DEFAULT_OUTPUT_TOKENS / 1_000_000) * 15;
}

interface GetContextDataParams {
  canUseCache: boolean;
  cache: ContextCache | undefined;
  draftId: string;
  baseBranch: string;
  worktreePath: string;
  prompt: string;
  manualFiles: string[];
  draft: TaskDraft;
  contextModel?: string;
  generationModel?: string;
  compress: boolean;
  maxTokenLimit: number;
  correlationId?: string;
  correlatedLogger: MinimalLogger;
  contentHash: string;
  cacheHasSufficientLimit: boolean;
  excludedFiles?: string[];
}

/**
 * Get context data from cache or regenerate it.
 */
async function getContextData(params: GetContextDataParams): Promise<{ contextData: ContextData; warnings: string[] }> {
  const { canUseCache, cache, draftId, correlatedLogger, contentHash, cacheHasSufficientLimit, maxTokenLimit, excludedFiles, ...regenParams } = params;
  const warnings: string[] = [];

  if (canUseCache && cache) {
    correlatedLogger.info({ contentHash }, 'Using cached context (only settings changed)');
    await updateTrace(draftId, 'relevance', 'completed', { source: 'cache' });
    await updateTrace(draftId, 'context', 'completed', { source: 'cache' });
    return { contextData: extractContextFromCache(cache), warnings };
  }

  const reason = getCacheInvalidationReason(cache, contentHash, cacheHasSufficientLimit, maxTokenLimit);
  correlatedLogger.info({ contentHash, hadCache: !!cache, reason }, 'Regenerating context at MAX_CONTEXT_LEVEL');
  const result = await regenerateContext({
    draftId,
    baseBranch: regenParams.baseBranch,
    worktreePath: regenParams.worktreePath,
    prompt: regenParams.prompt,
    manualFiles: regenParams.manualFiles,
    draft: regenParams.draft,
    contextModel: regenParams.contextModel,
    generationModel: regenParams.generationModel,
    compress: regenParams.compress,
    previewTokenLimit: maxTokenLimit,
    correlationId: regenParams.correlationId,
    correlatedLogger,
    excludedFiles
  });
  const contextData: ContextData = {
    repomixContext: result.repomixContext,
    smartSummaries: result.smartSummaries,
    autoFilePaths: result.autoFilePaths,
    includedFiles: result.includedFiles,
    repomixTokens: result.repomixTokens,
    smartSummaryTokens: result.smartSummaryTokens,
    fileTokenCounts: result.fileTokenCounts,
    fileScores: result.fileScores
  };
  warnings.push(...result.securityWarnings);
  return { contextData, warnings };
}

export { truncateToSentences };

/**
 * Determine if the existing context cache can be reused.
 */
function isCacheValid(cache: ContextCache | undefined, contentHash: string, maxTokenLimit: number): boolean {
  if (!cache) return false;
  if (cache.contentHash !== contentHash) return false;
  if (!cache.fileTokenCounts || !cache.repomixContext) return false;
  if (cache.cachedMaxTokenLimit && cache.cachedMaxTokenLimit < maxTokenLimit) return false;
  return true;
}

/**
 * Generate a context preview for a draft.
 * Main entry point for the preview service.
 *
 * Uses promise coalescing to prevent duplicate context analysis when
 * multiple requests come in for the same draft with the same content.
 */
export async function generateContextPreview(options: GenerateContextPreviewOptions): Promise<PreviewResult> {
  const { draftId, prompt, baseBranch, compress = false, files, correlationId } = options;
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;

  // Generate key for in-flight tracking
  const inFlightKey = `${options.userId ?? ''}:${getInFlightKey({ draftId, prompt, baseBranch, compress, files })}`;

  // Check if there's already an in-flight request for this draft with same content
  const existingRequest = inFlightPreviews.get(inFlightKey);
  if (existingRequest) {
    correlatedLogger.info({ draftId, inFlightKey }, 'Coalescing duplicate context preview request - reusing in-flight promise');
    return existingRequest;
  }

  // Create and track the new request
  const requestPromise = generateContextPreviewInternal(options);
  inFlightPreviews.set(inFlightKey, requestPromise);

  // Clean up the in-flight entry when done (success or failure)
  const clearInFlight = () => {
    inFlightPreviews.delete(inFlightKey);
    correlatedLogger.debug({ draftId, inFlightKey }, 'Removed in-flight context preview entry');
  };
  void requestPromise.then(clearInFlight, clearInFlight);

  return requestPromise;
}

/**
 * Internal implementation of context preview generation.
 * Called by generateContextPreview after coalescing check.
 */
async function generateContextPreviewInternal(options: GenerateContextPreviewOptions): Promise<PreviewResult> {
  const { draftId, prompt, baseBranch, granularity, contextLevel = DEFAULT_CONTEXT_LEVEL, compress = false, files, worktreePath, correlationId, contextModel, generationModel, contextRepositories, githubToken, excludedFiles, previewRequestId } = options;
  const targetTokenLimit = getEffectiveTokenLimit(generationModel, contextLevel);
  const maxTokenLimit = getEffectiveTokenLimit(generationModel, MAX_CONTEXT_LEVEL);
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;
  const warnings: string[] = [];

  if (!db) throw new PlanningFailedError('Database not available');
  correlatedLogger.info({ draftId, baseBranch, granularity, contextModel, generationModel, targetTokenLimit, maxTokenLimit }, 'Starting context preview generation');

  const draft = await db.transaction(async trx => {
    const owner = await trx('task_drafts').where({ draft_id: draftId }).first('user_id');
    if (!owner) throw new PlanningFailedError(`Draft not found: ${draftId}`);
    return (await lockEditableContextPreviewDraft(trx, draftId, options.userId ?? owner.user_id)).draft;
  });

  await updateTrace(draftId, 'relevance', 'pending');
  await updateTrace(draftId, 'context', 'pending');

  const attachments = parseDraftAttachments(draft.attachments);
  const existingConfig = parseExistingContextConfig(draft.context_config);
  const manualFiles = [...new Set([...(files || [])])];
  const contentHash = computeContentHash({
    prompt, baseBranch, compress, manualFiles,
    attachmentsJson: JSON.stringify(attachments.map(a => ({ id: a.id, storedPath: a.storedPath })))
  });

  const cache = existingConfig?.contextCache;
  const cacheHasSufficientLimit = !cache?.cachedMaxTokenLimit || cache.cachedMaxTokenLimit >= maxTokenLimit;
  const canUseCache = isCacheValid(cache, contentHash, maxTokenLimit);


  const { base64Images, imageTokens } = await loadImagesFromAttachments(attachments, correlatedLogger);
  const { section: textSourceSection, tokens: textTokens } = await loadPlannerTextSources(attachments, targetTokenLimit, generationModel, prompt);
  const attachmentTokens = imageTokens + textTokens;

  const { contextData, warnings: contextWarnings } = await getContextData({
    canUseCache: !!canUseCache, cache, draftId, baseBranch, worktreePath, prompt, manualFiles, draft, contextModel,
    generationModel, compress, maxTokenLimit, correlationId, correlatedLogger, contentHash, cacheHasSufficientLimit, excludedFiles
  });
  warnings.push(...contextWarnings);

  const { repomixContext, smartSummaries, autoFilePaths, includedFiles, smartSummaryTokens, fileTokenCounts, fileScores } = contextData;

  // Filter out excluded files from the file lists before token limits and smart selection
  const { filteredAutoFilePaths, combinedFiles, filteredFileTokenCounts } = filterExcludedFiles(
    autoFilePaths, manualFiles, fileTokenCounts, excludedFiles
  );

  const reservedOverheadTiktokens = Math.ceil((attachmentTokens + smartSummaryTokens) / TIKTOKEN_TO_CLAUDE_RATIO);
  const fileSelectionLimit = Math.max(0, targetTokenLimit - reservedOverheadTiktokens);

  // Use priority-based selection: relevance-detected files first, then fill remaining
  // budget with other repo files. This lets token budget dictate the file count.
  const simulatedSelection = selectFilesWithinLimit(
    filteredFileTokenCounts, fileSelectionLimit,
    undefined,
    combinedFiles.length > 0 ? combinedFiles : undefined
  );

  const simulatedIncludedFiles = simulatedSelection.selectedFiles;
  const simulatedTokens = simulatedSelection.currentTokens;
  const includedFilesSet = new Set(simulatedIncludedFiles);

  correlatedLogger.info({
    cachedFiles: includedFiles.length, cachedTokens: contextData.repomixTokens,
    simulatedFiles: simulatedIncludedFiles.length, simulatedTokens, targetTokenLimit, fileSelectionLimit,
    reservedOverheadTiktokens, strategy: simulatedSelection.strategy
  }, 'Simulated file selection for context level');

  const costEstimate = await calculateCostEstimate(simulatedTokens, warnings, correlatedLogger, generationModel);
  const smartSelection = buildSmartSelection(manualFiles, filteredAutoFilePaths, includedFilesSet, fileScores);

  // Load additional context from context repositories
  let additionalContext: string | undefined;
  let additionalContextTokens = 0;
  let additionalContextFiles = 0;
  let additionalContextFilesIncluded: Array<{ repository: string; path: string; score?: number; reason?: string }> = [];
  if (contextRepositories?.length && githubToken) {
    const additionalContextBudget = calculateAdditionalContextBudget({ targetTokenLimit, simulatedTokens, attachmentTokens, smartSummaryTokens, contextLevel });
    const result = await loadAdditionalContextFromRepos({
      contextRepositories,
      prompt,
      contextModel,
      tokenBudget: additionalContextBudget,
      githubToken,
      correlationId,
      useFullBudget: contextLevel >= 80,
      correlatedLogger
    });
    additionalContext = result.additionalContext;
    additionalContextTokens = result.additionalContextTokens;
    additionalContextFiles = result.additionalContextFiles;
    additionalContextFilesIncluded = result.additionalContextFilesIncluded;
    warnings.push(...result.warnings);
  }

  const fullContext = buildFullContext({
    userRequest: prompt, repomixContext, granularity, smartSummaries, textSourceSection,
    images: base64Images.length > 0 ? base64Images : undefined,
    additionalContext
  });

  // Store cache metadata including repomixContext and smartSummaries for cache reuse
  const cacheMetadata = {
    contentHash, autoFilePaths, includedFiles,
    repomixContext, smartSummaries,
    repomixTokens: contextData.repomixTokens, smartSummaryTokens, fileTokenCounts, cachedMaxTokenLimit: maxTokenLimit,
    fileScores
  };

  const previewResult = buildPreviewResult({
    simulatedTokens, attachmentTokens, smartSummaryTokens, additionalContextTokens, additionalContextFiles,
    additionalContextFilesIncluded, targetTokenLimit, generationModel, repomixContextLength: repomixContext.length,
    simulatedIncludedFiles, smartSelection, costEstimate, warnings, correlatedLogger, canUseCache: !!canUseCache,
    fileTokenCounts: filteredFileTokenCounts
  });

  const lastPreview = {
    success: previewResult.success,
    stats: previewResult.stats,
    smartSelection: previewResult.smartSelection,
    warnings: previewResult.warnings
  };

  await db.transaction(async trx => {
    const { config } = await lockEditableContextPreviewDraft(trx, draftId, draft.user_id);
    // The preview owns only its result and preview configuration, not settings, publication evidence or newer operations.
    const merged = { ...config, baseBranch, granularity, contextLevel, compress, manualFiles, autoFiles: autoFilePaths,
      contextRepositories, excludedFiles, contextCache: cacheMetadata, lastPreview, lastPreviewRequestId: previewRequestId, lastPreviewError: undefined };
    await trx('task_drafts').where({ draft_id: draftId }).update({
      initial_prompt: prompt, name: truncateToSentences(prompt), context_config: JSON.stringify(merged),
      generated_context: fullContext, updated_at: trx.fn.now(),
    });
  });

  return previewResult;
}
