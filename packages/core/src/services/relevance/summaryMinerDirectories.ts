import { escapeLikePattern } from '@propr/shared';
import { antigravitySupportedModel } from '../../agents/impl/antigravityModelIds.js';
import path from 'path';
import crypto from 'crypto';

import type { Logger } from 'pino';
import { Agent } from '../../agents/types.js';
import { db } from '../../db/connection.js';
import { startDirectoryPhase, updateDirectoryProgress, publishProgress, isIndexingCancelled } from './indexingCancellation.js';
import { throwIfIndexingCancelled } from './summaryMinerCancellation.js';
import { getModelHardLimit } from '../../config/modelLimits.js';
import { SyntheticAgent } from '../../agents/SyntheticAgent.js';
import { AgentRegistry } from '../../agents/AgentRegistry.js';
import type { IndexingProgress } from './indexingCancellation.js';
import type { SummarizationAgentConfig } from './summaryMinerHelpers.js';
import {
  type DirectoryInfo, type DirectoryResult,
  groupDirectoriesByDepth, extractRepositoryDirectories, createDirectoryBatches,
} from './summaryMinerDirectoryHelpers.js';
import { processDirectoryBatch } from './summaryMinerDirectoryBatch.js';
import { getSummarizationBatchLimitOverride } from './summaryMinerBatchLimits.js';
import type { SyntheticRoutingSession } from '../syntheticRoutingService.js';

const CHARS_PER_TOKEN_ESTIMATE = 3;
const BATCH_TOKEN_RATIO = 0.5;
const MAX_DIRS_PER_BATCH = 20;
const DEFAULT_MAX_DIRECTORY_BATCH_TOKENS = 70_000;
const DIRECTORY_PROGRESS_PERCENT_STEP = 5;

export interface AggregateDirectoriesResult {
  totalBatches: number;
  failedBatches: number;
  dirsProcessed: number;
  fallbackUsed: boolean;
  stopProcessing: boolean;
  fallbackPrimaryAgentAlias?: string;
  fallbackAgentAlias?: string;
}

export interface AggregateDirectoriesOptions {
  fullName: string;
  agent: Agent;
  log: Logger;
  modelOverride?: string;
  agentAliasSetting?: string;
  fallbackAgent?: Agent;
  fallbackModelOverride?: string;
  fallbackEffectiveModel?: string;
  fallbackAgentAliasSetting?: string;
  resolveSummarizationConfig?: () => Promise<SummarizationAgentConfig>;
  branch?: string;
}

interface DirectoryAggregationState {
  totalBatches: number;
  failedBatches: number;
  dirsProcessed: number;
  fallbackUsed: boolean;
  stopProcessing: boolean;
  fallbackPrimaryAgentAlias?: string;
  fallbackAgentAlias?: string;
}

interface ProcessDepthOptions {
  dirsAtDepth: string[];
  directories: ReadonlySet<string>;
  fileSummaries: Array<{ path: string; summary: string; commit_hash: string }>;
  dirSummaryCache: Map<string, string>;
  branch: string;
  fullName: string;
  maxBatchTokens: number;
  maxDirsPerBatch: number;
  getCurrentConfig: () => Promise<SummarizationAgentConfig>;
  initialConfig: SummarizationAgentConfig;
  log: Logger;
  takeRoutingSession: (agent: Agent, model: string) => Promise<SyntheticRoutingSession | undefined>;
}

/** Aggregates file summaries into directory summaries (bottom-up), batching multiple directories per API call. */
export async function aggregateDirectories(options: AggregateDirectoriesOptions): Promise<AggregateDirectoriesResult> {
  const {
    fullName, agent, log, modelOverride, agentAliasSetting, resolveSummarizationConfig, branch = 'HEAD',
    fallbackAgent, fallbackModelOverride, fallbackEffectiveModel, fallbackAgentAliasSetting
  } = options;
  const fileSummaries = await db('file_summaries')
    .whereRaw('?? LIKE ? ESCAPE ?', ['path', `${escapeLikePattern(fullName)}/%`, '\\'])
    .andWhere({ branch })
    .select('path', 'summary', 'commit_hash');

  await throwIfIndexingCancelled(fullName, branch);
  if (fileSummaries.length === 0) {
    log.debug('No file summaries to aggregate');
    await throwIfIndexingCancelled(fullName, branch);
    await deleteStaleDirectorySummaries(fullName, branch, new Set(), log);
    return { totalBatches: 0, failedBatches: 0, dirsProcessed: 0, fallbackUsed: false, stopProcessing: false };
  }

  const directories = new Set(extractRepositoryDirectories(fileSummaries.map(f => f.path), fullName));
  const dirsByDepth = groupDirectoriesByDepth(Array.from(directories));
  const depths = Array.from(dirsByDepth.keys()).sort((a, b) => b - a);

  const totalDirs = Array.from(directories).length;
  log.info({ directoryCount: totalDirs, depthLevels: depths.length }, 'Aggregating directory summaries (batched)');
  await throwIfIndexingCancelled(fullName, branch);
  await startDirectoryPhase(fullName, branch, totalDirs);

  const dirSummaryCache = new Map<string, string>();
  const { modelId, maxBatchTokens, maxDirsPerBatch, routingSession: firstRoutingSession } = computeDirectoryBatchBudget(agent, modelOverride, log);

  const state: DirectoryAggregationState = { totalBatches: 0, failedBatches: 0, dirsProcessed: 0, fallbackUsed: false, stopProcessing: false };
  const initialConfig: SummarizationAgentConfig = {
    agent,
    modelOverride,
    effectiveModel: modelId,
    agentAliasSetting: agentAliasSetting || agent.config.alias,
    fallbackAgent,
    fallbackModelOverride,
    fallbackEffectiveModel,
    fallbackAgentAliasSetting
  };
  const getCurrentConfig = resolveSummarizationConfig ?? (async () => initialConfig);
  let availableRoutingSession = firstRoutingSession;
  const takeRoutingSession = async (currentAgent: Agent, currentModel: string): Promise<SyntheticRoutingSession | undefined> => {
    if (!(currentAgent instanceof SyntheticAgent)) return undefined;
    const route = availableRoutingSession
      && availableRoutingSession.requestedAgentAlias === currentAgent.config.alias
      && availableRoutingSession.requestedModel === currentModel
      ? availableRoutingSession
      : AgentRegistry.getInstance().beginRoutingSession({ requestedAgentAlias: currentAgent.config.alias, requestedModel: currentModel });
    availableRoutingSession = route.fork();
    return route;
  };

  for (const depth of depths) {
    const depthResult = await processDirectoryDepth({
      dirsAtDepth: dirsByDepth.get(depth) || [],
      directories,
      fileSummaries,
      dirSummaryCache,
      branch,
      fullName,
      maxBatchTokens,
      maxDirsPerBatch,
      getCurrentConfig,
      initialConfig,
      log,
      takeRoutingSession,
    });
    mergeDirectoryAggregationResult(state, depthResult);
    if (state.stopProcessing) break;
  }

  await throwIfIndexingCancelled(fullName, branch);
  if (!state.stopProcessing) {
    await deleteStaleDirectorySummaries(fullName, branch, directories, log);
  }
  log.info({
    directoryCount: totalDirs,
    batchCount: state.totalBatches,
    failedBatches: state.failedBatches,
    dirsProcessed: state.dirsProcessed
  }, 'Directory aggregation complete (batched)');

  return state;
}

async function processDirectoryDepth(options: ProcessDepthOptions): Promise<DirectoryAggregationState> {
  const { dirsAtDepth, dirSummaryCache, branch, fullName, maxBatchTokens, maxDirsPerBatch } = options;
  const state: DirectoryAggregationState = { totalBatches: 0, failedBatches: 0, dirsProcessed: 0, fallbackUsed: false, stopProcessing: false };
  const dirsToProcess: DirectoryInfo[] = [];

  for (const dirPath of dirsAtDepth) {
    await throwIfIndexingCancelled(fullName, branch);
    const dirInfo = await checkDirectoryNeedsUpdate(dirPath, options);
    if (dirInfo) {
      dirsToProcess.push(dirInfo);
    } else {
      state.dirsProcessed += await handleSkippedDirectory(dirPath, branch, dirSummaryCache, fullName);
    }
  }

  const batches = createDirectoryBatches(dirsToProcess, maxBatchTokens, maxDirsPerBatch, CHARS_PER_TOKEN_ESTIMATE);
  state.totalBatches = batches.length;

  for (const batch of batches) {
    const batchResult = await processDirectoryAggregationBatch(batch, options);
    mergeDirectoryAggregationResult(state, batchResult);
    if (state.stopProcessing) break;
  }

  return state;
}

function computeDirectoryBatchBudget(
  agent: Agent,
  modelOverride: string | undefined,
  log: Logger
): { modelId: string; maxBatchTokens: number; maxDirsPerBatch: number; routingSession?: SyntheticRoutingSession } {
  const modelId = modelOverride || agent.config.defaultModel || 'default';
  let budgetModelId = modelId;
  let routingSession: SyntheticRoutingSession | undefined;
  if (agent instanceof SyntheticAgent) {
    const registry = AgentRegistry.getInstance();
    routingSession = registry.beginRoutingSession({
      requestedAgentAlias: agent.config.alias,
      requestedModel: modelId,
    });
    const model = agent.syntheticConfig.models.find(item => item.id === modelId);
    const enabledMembers = model?.members.filter(member => {
      const directAgent = registry.getAgentByAlias(member.directAgentAlias);
      return member.enabled
        && directAgent?.config.enabled
        && antigravitySupportedModel(directAgent.config, member.model);
    }) ?? [];
    if (enabledMembers.length > 0) {
      const conservativeMember = enabledMembers.reduce((smallest, member) =>
        getModelHardLimit(`${member.directAgentAlias}:${member.model}`)
          < getModelHardLimit(`${smallest.directAgentAlias}:${smallest.model}`)
          ? member
          : smallest);
      budgetModelId = `${conservativeMember.directAgentAlias}:${conservativeMember.model}`;
    }
  }
  const maxTokens = getModelHardLimit(budgetModelId);
  const budgetModelName = budgetModelId.includes(':') ? budgetModelId.slice(budgetModelId.indexOf(':') + 1) : budgetModelId;
  const modelBatchLimitOverride = getSummarizationBatchLimitOverride(budgetModelName);
  const defaultMaxBatchTokens = modelBatchLimitOverride?.maxBatchTokens ?? DEFAULT_MAX_DIRECTORY_BATCH_TOKENS;
  const maxBatchTokensCap = parseInt(process.env.SUMMARIZATION_MAX_DIRECTORY_BATCH_TOKENS || String(defaultMaxBatchTokens), 10);
  const maxBatchTokens = Math.min(Math.floor(maxTokens * BATCH_TOKEN_RATIO), maxBatchTokensCap);
  const maxDirsPerBatch = parseInt(
    process.env.SUMMARIZATION_MAX_DIRECTORY_BATCH_DIRS ||
      String(modelBatchLimitOverride?.maxItemsPerBatch ?? MAX_DIRS_PER_BATCH),
    10
  );
  log.info({
    maxBatchTokens,
    maxBatchTokensCap,
    maxDirsPerBatch,
    model: budgetModelId,
    modelBatchLimitOverride: modelBatchLimitOverride ? { maxBatchTokens: modelBatchLimitOverride.maxBatchTokens, maxItemsPerBatch: modelBatchLimitOverride.maxItemsPerBatch } : null
  }, 'Calculated directory batch budget');
  return { modelId, maxBatchTokens, maxDirsPerBatch, routingSession };
}

function mergeDirectoryAggregationResult(state: DirectoryAggregationState, result: DirectoryAggregationState): void {
  state.totalBatches += result.totalBatches;
  state.failedBatches += result.failedBatches;
  state.dirsProcessed += result.dirsProcessed;
  if (result.fallbackUsed) {
    state.fallbackUsed = true;
    state.fallbackPrimaryAgentAlias ??= result.fallbackPrimaryAgentAlias;
    state.fallbackAgentAlias ??= result.fallbackAgentAlias;
  }
  state.stopProcessing ||= result.stopProcessing;
}

async function processDirectoryAggregationBatch(batch: DirectoryInfo[], options: ProcessDepthOptions): Promise<DirectoryAggregationState> {
  const { getCurrentConfig, initialConfig, log, fullName, branch, dirSummaryCache } = options;
  await throwIfIndexingCancelled(fullName, branch);
  const currentConfig = await getCurrentConfig();
  logDirectoryBatchAgentIfChanged(log, initialConfig, currentConfig);
  const currentModel = currentConfig.effectiveModel || currentConfig.modelOverride || currentConfig.agent.config.defaultModel || 'default';
  const routingSession = await options.takeRoutingSession(currentConfig.agent, currentModel);
  const results = await processDirectoryBatch({
    directories: batch, agent: currentConfig.agent, log,
    modelOverride: currentConfig.modelOverride,
    modelUsed: currentModel,
    primaryAgentAliasSetting: currentConfig.agentAliasSetting || currentConfig.agent.config.alias,
    fallbackAgent: currentConfig.fallbackAgent,
    fallbackModelOverride: currentConfig.fallbackModelOverride,
    fallbackModelUsed: currentConfig.fallbackEffectiveModel || currentConfig.fallbackModelOverride || currentConfig.fallbackAgent?.config.defaultModel,
    fallbackAgentAliasSetting: currentConfig.fallbackAgentAliasSetting,
    fullName,
    branch,
    routingSession,
    checkCancelled: () => throwIfIndexingCancelled(fullName, branch),
  });
  await throwIfIndexingCancelled(fullName, branch);
  const failedBatches = results.some(r => r.summary) ? 0 : 1;
  let dirsProcessed = 0;

  for (const result of results) {
    await throwIfIndexingCancelled(fullName, branch);
    const saved = await saveBatchResult(result, batch, branch, dirSummaryCache);
    if (saved) {
      dirsProcessed++;
      await tryPublishDirectoryProgress(fullName, branch);
    }
  }

  return {
    totalBatches: 0,
    failedBatches,
    dirsProcessed,
    fallbackUsed: results.fallbackUsed,
    stopProcessing: results.stopProcessing,
    fallbackPrimaryAgentAlias: results.primaryAgentAlias,
    fallbackAgentAlias: results.fallbackAgentAlias
  };
}

function logDirectoryBatchAgentIfChanged(log: Logger, initialConfig: SummarizationAgentConfig, currentConfig: SummarizationAgentConfig): void {
  const initialModel = initialConfig.effectiveModel || initialConfig.modelOverride || initialConfig.agent.config.defaultModel || 'default';
  const currentModel = currentConfig.effectiveModel || currentConfig.modelOverride || currentConfig.agent.config.defaultModel || 'default';
  if (initialConfig.agent.config.alias === currentConfig.agent.config.alias && initialModel === currentModel) return;

  log.info({
    previousAgentAlias: initialConfig.agent.config.alias, previousModel: initialModel,
    currentAgentAlias: currentConfig.agent.config.alias, currentModel
  }, 'Using updated summarization agent config for directory batch');
}

async function handleSkippedDirectory(dirPath: string, branch: string, dirSummaryCache: Map<string, string>, fullName: string): Promise<number> {
  const existing = await db('directory_summaries').where({ path: dirPath, branch }).first();
  if (existing) dirSummaryCache.set(dirPath, existing.summary);
  await tryPublishDirectoryProgress(fullName, branch);
  return 1;
}

async function saveBatchResult(result: DirectoryResult, batch: DirectoryInfo[], branch: string, dirSummaryCache: Map<string, string>): Promise<boolean> {
  if (!result.summary) return false;
  const dirInfo = batch.find(d => d.dirPath === result.dirPath);
  if (!dirInfo) return false;
  await saveDirectorySummary(result.dirPath, result.summary, dirInfo.newHash, branch);
  dirSummaryCache.set(result.dirPath, result.summary);
  return true;
}

async function tryPublishDirectoryProgress(fullName: string, branch: string): Promise<void> {
  const progress = await updateDirectoryProgress(fullName, branch);
  if (progress && shouldPublishDirectoryProgress(progress) && !await isIndexingCancelled(fullName, branch)) {
    try { await publishProgress(fullName, branch, progress); } catch { /* best-effort */ }
  }
}

function shouldPublishDirectoryProgress(progress: IndexingProgress): boolean {
  if (progress.phase !== 'directories' || progress.totalDirectories <= 0) return false;
  if (progress.processedDirectories === 1 || progress.processedDirectories >= progress.totalDirectories) return true;
  const previousPercentBucket = Math.floor((((progress.processedDirectories - 1) / progress.totalDirectories) * 100) / DIRECTORY_PROGRESS_PERCENT_STEP);
  const currentPercentBucket = Math.floor(((progress.processedDirectories / progress.totalDirectories) * 100) / DIRECTORY_PROGRESS_PERCENT_STEP);
  return currentPercentBucket > previousPercentBucket;
}

async function deleteStaleDirectorySummaries(fullName: string, branch: string, directories: Set<string>, log: Logger): Promise<void> {
  const existingDirs = await db('directory_summaries')
    .whereRaw('?? LIKE ? ESCAPE ?', ['path', `${escapeLikePattern(fullName)}/%`, '\\'])
    .andWhere({ branch })
    .select('path');

  const dirsToDelete = existingDirs.map((d: { path: string }) => d.path)
    .filter((p: string) => p.startsWith(`${fullName}/`) && !directories.has(p));
  if (!directories.has(fullName) && await db('directory_summaries').where({ path: fullName, branch }).first('path')) dirsToDelete.push(fullName);

  if (dirsToDelete.length > 0) {
    const CHUNK_SIZE = 500;
    for (let i = 0; i < dirsToDelete.length; i += CHUNK_SIZE) {
      await throwIfIndexingCancelled(fullName, branch);
      await db('directory_summaries').whereIn('path', dirsToDelete.slice(i, i + CHUNK_SIZE)).andWhere({ branch }).delete();
    }
    log.info({ count: dirsToDelete.length }, 'Deleted stale directory summaries');
  }
}

async function checkDirectoryNeedsUpdate(
  dirPath: string,
  { fileSummaries, dirSummaryCache, branch, directories }: ProcessDepthOptions
): Promise<DirectoryInfo | null> {
  const childFiles = fileSummaries.filter(f => path.dirname(f.path) === dirPath);

  const immediateSubdirPaths = await db('directory_summaries')
    .whereRaw('?? LIKE ? ESCAPE ?', ['path', `${escapeLikePattern(dirPath)}/%`, '\\'])
    .whereRaw('?? NOT LIKE ? ESCAPE ?', ['path', `${escapeLikePattern(dirPath)}/%/%`, '\\'])
    .andWhere({ branch })
    .select('path', 'summary', 'hash');

  // Old rows remain until cleanup. Hash and prompt must use only current children.
  const currentSubdirPaths = immediateSubdirPaths.filter(subdir => directories.has(subdir.path) && path.dirname(subdir.path) === dirPath);
  const childDirs: Array<{ path: string; summary: string }> = [];
  for (const subdir of currentSubdirPaths) {
    const cachedSummary = dirSummaryCache.get(subdir.path);
    childDirs.push({ path: subdir.path, summary: cachedSummary || subdir.summary });
  }

  if (childFiles.length === 0 && childDirs.length === 0) return null;

  const childrenData = [
    ...childFiles.map(f => `${f.path}:${f.commit_hash}`),
    ...currentSubdirPaths.map(d => `${d.path}:${d.hash}`)
  ].sort().join('|');

  const newHash = crypto.createHash('sha256').update(childrenData).digest('hex').substring(0, 16);

  const existingDirSummary = await db('directory_summaries').where({ path: dirPath, branch }).first();
  if (existingDirSummary && existingDirSummary.hash === newHash) return null;

  return {
    dirPath,
    childFiles: childFiles.map(f => ({ path: f.path, summary: f.summary })),
    childDirs,
    newHash
  };
}

async function saveDirectorySummary(dirPath: string, summary: string, hash: string, branch: string): Promise<void> {
  await db('directory_summaries')
    .insert({ path: dirPath, branch, summary, hash, last_updated_at: db.fn.now() })
    .onConflict(['path', 'branch'])
    .merge({ summary, hash, last_updated_at: db.fn.now() });
}
