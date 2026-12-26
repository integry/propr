/**
 * Context generation with retry logic for plan generation.
 */

import { ContextTokenLimitError, generateContext } from '../context/index.js';
import { buildSummaryContext, summaryFallbackNotice } from '../relevance/contextBuilder.js';
import {
  validatePromptTokens, CLAUDE_CODE_OVERHEAD, CHARS_PER_TOKEN, PlanningFailedError, buildFullContext, getModelHardLimit, getRawInputCharLimit
} from '../planning/index.js';
import { generateAdditionalContextIfNeeded } from './additionalContext.js';
import { calculateEffectiveAdditionalContextBudget } from './tokenBudgets.js';
import type { ContextGenerationParams, ContextGenerationResult } from './types.js';

export async function generateContextWithRetry(params: ContextGenerationParams): Promise<ContextGenerationResult> {
  const { worktreePath, config, relevantFilePaths, candidateSummaries, summarySnapshot, budgets, base64Images, draft, draftId, runId, githubToken, correlationId, generationModel, correlatedLogger } = params;
  const modelHardLimit = getModelHardLimit(generationModel);
  const rawInputCharLimit = getRawInputCharLimit(generationModel);
  let currentRepomixLimit = budgets.repomixTokenLimit;
  let currentSmartSummaryBudget = budgets.smartSummaryBudget;
  let currentAdditionalContextBudget = budgets.additionalContextBudget;
  let contextResult: Awaited<ReturnType<typeof generateContext>> | undefined;
  let fullContext = '';
  let retryCount = 0;
  // Track current files - use reduced set from previous iteration
  let currentFilePaths = relevantFilePaths.length > 0 ? [...relevantFilePaths] : [];

  // Keep reducing context until it fits or we hit the minimum limit
  while (currentRepomixLimit >= 5000) {
    // Include all repo files, using relevance-detected files as priority.
    // Token budget constraints dictate how many files fit into the prompt.
    const priorityFiles = currentFilePaths.length > 0 ? currentFilePaths : undefined;
    try {
      contextResult = await generateContext({ repoPath: worktreePath, filesToInclude: undefined, priorityFiles, tokenLimit: currentRepomixLimit, compress: config.compress, correlationId, modelId: generationModel });
    } catch (error) {
      if (error instanceof ContextTokenLimitError) {
        throw new PlanningFailedError(
          `${error.message}. Exclude unusually large generated or minified files, or choose a model with a larger context window.`,
        );
      }
      throw error;
    }

    // Update currentFilePaths with whatever files were actually included after optimization
    if (contextResult.includedFiles.length < currentFilePaths.length) {
      currentFilePaths = contextResult.includedFiles;
      correlatedLogger.info({ originalFiles: relevantFilePaths.length, currentFiles: currentFilePaths.length }, 'Updated file list from optimization');
    }

    const includedFilesSet = new Set(contextResult.includedFiles);
    const filteredCandidates = candidateSummaries.filter(s => !includedFilesSet.has(s.path));
    const summaryBudgetChars = budgets.summaryTokenCost * CHARS_PER_TOKEN;
    let filteredSummaries = filteredCandidates.length ? summaryFallbackNotice(summarySnapshot) : '';
    let summariesIncludedCount = 0;
    for (const s of filteredCandidates) {
      const entry = `FILE ${s.path}: ${s.summary}\n`;
      if (filteredSummaries.length + entry.length > summaryBudgetChars) break;
      filteredSummaries += entry;
      summariesIncludedCount++;
    }
    filteredSummaries = summariesIncludedCount ? filteredSummaries.trim() : '';

    correlatedLogger.info({ totalCandidates: candidateSummaries.length, includedInContext: contextResult.includedFiles.length, summariesIncluded: summariesIncludedCount, summariesTruncated: summariesIncludedCount < filteredCandidates.length, summaryBudgetChars, retryCount }, 'Filtered summaries for context enrichment');

    const smartSummaryResult = await buildSummaryContext({ tokenBudget: currentSmartSummaryBudget, priorityPaths: currentFilePaths.length > 0 ? currentFilePaths : relevantFilePaths, repoName: draft.repository, branch: summarySnapshot.requestedBranch, summarySnapshot, correlationId });
    const smartSummaries = smartSummaryResult.context || undefined;
    if (smartSummaries) {
      correlatedLogger.info({ fileSummaryCount: smartSummaryResult.fileSummaryCount, dirSummaryCount: smartSummaryResult.dirSummaryCount, estimatedTokens: smartSummaryResult.estimatedTokens, truncated: smartSummaryResult.truncated }, 'Built smart summary context');
    }

    const additionalContextBudget = calculateEffectiveAdditionalContextBudget({
      baseBudget: currentAdditionalContextBudget,
      repomixBudget: currentRepomixLimit,
      repomixTokensUsed: contextResult.totalTokens,
      tokenLimit: config.tokenLimit,
      contextLevel: config.contextLevel
    });

    const additionalContextResult = await generateAdditionalContextIfNeeded({
      contextRepositories: config.contextRepositories,
      prompt: draft.initial_prompt,
      contextModel: params.contextModel,
      additionalContextBudget,
      useFullBudget: config.contextLevel >= 80,
      githubToken,
      draftId,
      runId,
      correlationId,
      correlatedLogger
    });
    const additionalContext = additionalContextResult.context;

    fullContext = buildFullContext({ userRequest: draft.initial_prompt, textSourceSection: params.textSourceSection, repomixContext: contextResult.context, granularity: config.granularity, fileSummaries: filteredSummaries, smartSummaries, images: base64Images.length > 0 ? base64Images : undefined, additionalContext });

    if (rawInputCharLimit !== null && fullContext.length > rawInputCharLimit) {
      const reductionRatio = Math.max(0.35, (rawInputCharLimit / fullContext.length) * 0.85);
      currentRepomixLimit = Math.floor(currentRepomixLimit * reductionRatio);
      currentSmartSummaryBudget = Math.floor(currentSmartSummaryBudget * reductionRatio);
      currentAdditionalContextBudget = Math.floor(currentAdditionalContextBudget * reductionRatio);

      retryCount++;
      correlatedLogger.warn({
        contextLength: fullContext.length,
        rawInputCharLimit,
        reductionRatio,
        newRepomixLimit: currentRepomixLimit,
        newSmartSummaryBudget: currentSmartSummaryBudget,
        newAdditionalContextBudget: currentAdditionalContextBudget,
        retryCount
      }, 'Context exceeds raw input character limit, reducing files and retrying');
      continue;
    }

    const validation = await validatePromptTokens(fullContext, modelHardLimit, correlatedLogger, generationModel);
    if (validation.valid) {
      correlatedLogger.info({ tokenCount: validation.tokenCount, modelHardLimit, contextLength: fullContext.length, rawInputCharLimit, retryCount, filesIncluded: contextResult.includedFiles.length }, 'Context fits within model limit');
      return { fullContext, contextResult };
    }

    const overage = validation.tokenCount - (modelHardLimit - CLAUDE_CODE_OVERHEAD);
    // Calculate reduction ratio based on actual overage, with 10% extra buffer
    const targetTokens = modelHardLimit - CLAUDE_CODE_OVERHEAD;
    const reductionRatio = Math.max(0.5, (targetTokens / validation.tokenCount) * 0.9);
    currentRepomixLimit = Math.floor(currentRepomixLimit * reductionRatio);
    currentSmartSummaryBudget = Math.floor(currentSmartSummaryBudget * reductionRatio);
    currentAdditionalContextBudget = Math.floor(currentAdditionalContextBudget * reductionRatio);

    retryCount++;
    correlatedLogger.warn({ tokenCount: validation.tokenCount, modelHardLimit, overage, newRepomixLimit: currentRepomixLimit, newSmartSummaryBudget: currentSmartSummaryBudget, newAdditionalContextBudget: currentAdditionalContextBudget, retryCount }, 'Context exceeds model limit, reducing files and retrying');
  }

  // If we exit the loop, it means currentRepomixLimit dropped below 5000
  throw new PlanningFailedError(`Cannot fit context within model limit even with minimal files. Attachments and fixed content use too many tokens. Try removing large images.`);
}
