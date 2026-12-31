/* eslint-disable max-lines -- public package exports are intentionally centralized */
export { default as logger, generateCorrelationId, createCorrelatedLogger } from './utils/logger.js';
// Full diagnostics runtime: '@propr/core/diagnostics' (same module instance as the logger).
export { managedDiagnostics, nativeDiagnosticStatus, DiagnosticPolicyError } from './diagnostics/index.js';
export { handleError, withErrorHandling, safeAsync, makeIdempotent, categorizeError, ErrorCategories } from './utils/errorHandler.js';
export type { ErrorCategory, ErrorDetails, ErrorHandlerOptions, IssueRef as ErrorIssueRef } from './utils/errorHandler.js';
export { withRetry, retryConfigs, calculateDelay, isDefaultRetryableError, isQuotaExhaustionError } from './utils/retryHandler.js';
export { clearUltrafixStateForLabelRemoval, withUltrafixLabelTransition } from './utils/ultrafixLabelTransition.js';
export type { UltrafixLabelRemovalResult } from './utils/ultrafixLabelTransition.js';
export type { RetryConfig, RetryOptions } from './utils/retryHandler.js';
export * from './utils/constants.js';
export { recordLLMMetrics, getLLMMetricsSummary, getLLMMetricsByCorrelationId, recordAgentWatchdogTrip, agentWatchdogMetricKey, AGENT_WATCHDOG_METRIC_RULES } from './utils/llmMetrics.js';
export { persistLlmLog, createLlmLogFromAnalysis, createLlmLogFromAgentExecution, buildTaskWorkRef, buildAnalysisWorkRef, WORK_TYPES } from './utils/llmLogger.js';
export type { LlmLogEntry, WorkReference, WorkType } from './utils/llmLogger.js';
export type { LLMMetricsSummary, LLMMetricsData, RecordMetricsOptions, ClaudeResult as LLMClaudeResult, IssueRef as LLMIssueRef, ModelPricing, ExtractedMetrics, AggregatedMetrics, PersistMetrics, ConversationDetail, LLMMetricsSummaryResult, ModelMetrics, DailyMetric, ConversationStep, TokenUsage, ExecutionType } from './utils/llmMetrics.types.js';
export { WorkerStateManager, getStateManager, closeStateManager, TaskStates, isBookkeepingCancellation } from './utils/workerStateManager.js';
export { taskStateExpectation } from './utils/workerStateTransition.js';
export { hashTaskAttemptToken } from './utils/taskAttemptGeneration.js';
export {
  getEventPublisher,
  closeEventPublisher,
  publishNotificationUpdateThroughRedis,
  EventPublisher
} from './utils/eventPublisher.js';
export type { TaskTerminalReason, TaskState, IssueRef, HistoryEntry, LastError, ClaudeResultSummary, PRResult, TaskStateData, TaskStateExpectation, TaskStatePublicationResult, TaskStateUpdateResult, UpdateMetadata, TaskResult, ResumableTaskInfo, NonTerminalTaskScanResult, WorkerStateManagerOptions } from './utils/workerStateManager.types.js';
export { validatePRCreation, generateEnhancedClaudePrompt, validateRepositoryInfo } from './utils/prValidation.js';
export type { PRValidationResult, PRInfo, ValidatePRCreationOptions, CurrentIssueData, GenerateEnhancedClaudePromptOptions, RepoData, RepoValidationResult } from './utils/prValidation.js';
export { IdempotentGitHubOps, IdempotentGitOps } from './utils/idempotentOps.js';
export { estimateTokens, countTokens, getUsageStats, getDetailedUsageStats, getCachePricingMultipliers, calculateCostWithCachePricing } from './utils/tokenCalculation.js';
export type { DetailedUsageStats, CachePricingMultipliers } from './utils/tokenCalculation.js';
export { buildAnalysisSafetySuffix } from './agents/impl/utils/analysisPromptSafety.js';
export { sanitizeAgentReport } from './agents/agentReportSanitizer.js';
export type { GitHubTokenScope, RecordedGitHubTokenScope } from '@propr/shared';
export { readGitHubTokenScopes } from './auth/githubTokenScopeStore.js';
export { resolveEffectiveContextRepositories, mintEffectiveAgentToken } from './agents/agentGitAccess.js';
export { formatResetTime, addModelSpecificDelay, parseResetTimeFromMessage, calculateNextRoundHourPlus2Minutes, formatRetryTime, hoursUntil } from './utils/scheduling.js';
export { isGithubUserWhitelisted } from './utils/userWhitelist.js';
export { filterCommentByAuthor, checkCommentTrigger, checkCommentIgnore } from './utils/commentFilters.js';
export { ensureGitRepository } from './utils/git/gitValidation.js';
export { safeRemoveLabel, safeAddLabel, safeUpdateLabels } from './utils/github/labelOperations.js';
export type { LabelContext, UpdateResults } from './utils/github/labelOperations.js';
export { createLogFiles, getExecutionLogDirectory, generateCompletionComment, generateCompletionCommentParts, redactSecrets, type CompletionCommentParts, type CompletionRunStats } from './utils/github/logFiles.js';
export { formatSubscriptionUsage } from './utils/github/formatSubscriptionUsage.js';
export type { SubscriptionUsageRecord, SubscriptionUsageMetrics } from './utils/github/formatSubscriptionUsage.js';

export { getGitHubInstallationToken, getAuthenticatedOctokit, validateGithubIntakePrerequisites } from './auth/githubAuth.js';
export { GitHubRateLimitError, getGitHubPollingRetryAt, withGitHubCaller, readGitHubRateBudgets, setGitHubRateBudgetStorage, WRITE_GITHUB_RATE_WINDOW, type GitHubRateBudget } from './auth/githubRateLimit.js';
export type { PaginatedOctokitInstance } from './auth/githubAuth.js';
export { buildAuthPayload, generateAuthToken, verifyAuthToken, AUTH_TOKEN_MAX_AGE_MS, AUTH_TOKEN_MAX_CLOCK_SKEW_MS, signAgentRunGrantRequest } from './auth/systemTaskAuth.js';

export * from './config/configManager.js';
export * from './config/configManagerReviewStatus.js';
export * from './config/configManagerPlanDependencyLinks.js';
export * from './config/configManagerEpicTrackingIssue.js';
export { enableConfigReadCache, invalidateConfigReadCache } from './config/configStore.js';
// Note: loadUltrafixRatingGoal, loadUltrafixMaxCycles, loadUltrafixPauseSeconds, loadPrReviewModel
// are re-exported via configManager.ts (which re-exports from configManagerUltrafix.ts).
// Do NOT add explicit re-exports here — they would conflict with the wildcard export above.
export { recordPlanIssueDependencies } from './config/planIssueDependencies.js';
export * from './services/planDependencyLinks.js';
export {
    createPlanIssue,
    getPlanIssuesByDraft,
    getPlanIssuesByDraftPaginated,
    getPlanIssue,
    updatePlanIssue,
    incrementFollowupCount,
    findPlanIssueByRepoAndNumber,
    findPlanIssueByRepoAndPR,
    updatePlanIssueStatus,
    updatePlanIssueTaskId,
    linkPRToPlanIssue,
    updatePlanIssueByPR,
    batchUpdatePlanIssueConfig,
    deletePlanIssue,
    PlanIssueStatus
} from './config/planIssueManager.js';
export {
    REFINEMENT_PLAN_ISSUE_STATUSES,
    settlePlanIssueRefinement,
    markPlanIssueRefining,
    findPullRequestsWithFollowUpWork,
    reconcilePlanIssueRefinement,
    reconcileDraftPlanIssueRefinement,
    settlePlanRefinementForPullRequest,
    syncPlanRefinementForPullRequest,
    syncPlanRefinementForJob
} from './services/taskPlanning/planRefinementSettlement.js';
export type { RefinementActivitySources, QueuedJobSnapshot } from './services/taskPlanning/planRefinementSettlement.js';
export { readPlanSpend, buildPlanSpend, linkPlanTasks, planNumbers, PLAN_ISSUE_PUBLICATION_GRACE_MS } from './services/taskPlanning/planSpend.js';
export type { PlanSpend, PlanIssueSpend, PlanSpendInput } from './services/taskPlanning/planSpend.js';
export { recordPlanEpicPullRequest, resolvePlanEpicPullRequest, planEpicBranch } from './services/taskPlanning/planSpendSources.js';
export type {
    PlanIssue,
    CreatePlanIssueInput,
    UpdatePlanIssueInput,
    GetPlanIssuesOptions,
    PaginatedPlanIssuesResult
} from './config/planIssueManager.js';
export { resolvePlanIssueDefaultSelection } from './config/planIssueDefaults.js';
export type { PlanIssueDefaultSelection } from './config/planIssueDefaultSelection.js';
export { getPlanIssueDefaultSelection } from './config/planIssueDefaultSelection.js';
export type { PlanIssueSelectionAgent } from './config/planIssueDefaultSelection.js';
export { resolveConfiguredModel } from './config/configuredModel.js';
export { resolveManualDotMergeRoute, revalidateManualDotMergeRoute, type ManualDotMergeRoute, type ManualDotMergeSelection } from './config/manualDotMergeRoute.js';
export { resolveModelAlias, getDefaultModel, getPreferredModelForAgent, getModelShortName, getModelName, MODEL_ALIASES, MODEL_SHORT_NAMES, resolveLlmLabel, getOpenRouterId, getAgentTypeFromModel, resolveCustomLabel, getAllCustomLabels, findMatchingModel, resolveReviewModels, ReviewModelResolutionError, NoDefaultModelConfiguredError, UnknownAgentAliasError } from './config/modelAliases.js';
export type { LlmLabelResolution, ReviewAssignment } from './config/modelAliases.js';
export { CLAUDE_MODELS, CODEX_MODELS, ANTIGRAVITY_MODELS, OPENCODE_MODELS, VIBE_MODELS, PI_MODELS, GROK_MODELS, ALL_MODELS, AGENT_MODELS, AGENT_DISPLAY, AGENT_DISPLAY_ORDER, MODEL_INFO_MAP, AGENT_DEFAULTS, typeBadgeColors } from './config/modelDefinitions.js';
export { CATALOG_BYTE_LIMIT, isCatalogRevision, parseCatalogManifest } from '@propr/shared';
export { catalogModel } from './config/modelCatalogView.js';
export { refreshInstalledCatalog, persistModelCatalog, catalogCanAdvance, ModelCatalogConflict, catalogDigest, type InstalledModelCatalog } from './config/modelCatalogStore.js';
export type { AgentType as ModelAgentType, AgentDisplayInfo, ModelInfo } from './config/modelDefinitions.js';
export { getEffectiveTokenLimit, getModelHardLimit, DEFAULT_CONTEXT_LEVEL, MIN_CONTEXT_LEVEL, MAX_CONTEXT_LEVEL, EFFECTIVE_MAX_RATIO, MODEL_LIMITS } from './config/modelLimits.js';
export type { ContextLevel } from './config/modelLimits.js';

export { db, closeConnection, createKnexConfigForMigrations, runMigrations } from './db/connection.js';
export { describeDatabaseForRollback, restoreDatabaseForRollbackFrom } from './db/rollbackDatabase.js';
export { applyDatabaseMigrations, assertDatabaseNotNewerThanCode, DatabaseNewerThanCodeError, describeDatabaseNewerThanCode, findNewerMigrations, listAppliedMigrations, listShippedMigrations, type AppliedMigrationSource, type MigrationDatabase, type MigrationGateOptions } from './db/migrationGate.js';
export {
    DATABASE_SNAPSHOT_ENV, DatabaseSnapshotError, databaseSnapshotDir, describeRollbackDatabase, readPreMigrationSnapshot, restoreDatabaseBeforeRollback, snapshotDatabaseBeforeMigrations,
    type PreMigrationSnapshot, type RollbackDatabaseContext, type RollbackDatabaseState, type RollbackRestoreOutcome, type SnapshotDatabase, type SnapshotOutcome,
} from './db/databaseSnapshot.js';
export { installSqliteRetry, retryOnSqliteContention, replayableTransaction, isSqliteContentionError, isSqliteSnapshotConflict, sqliteRetryDelayMs } from './db/sqliteRetry.js';
export type { SqliteRetryOptions } from './db/sqliteRetry.js';

export { getRepoConfigKey, detectDefaultBranch, listRepositoryBranchConfigurations } from './git/branchConfig.js';
export type { BranchConfiguration } from './git/branchConfig.js';
export { createHooklessGit, DISABLED_GIT_HOOKS_PATH } from './git/hooklessGit.js';
export { AI_COMMIT_AUTHOR, InvalidCheckpointScopeError, commitChanges, isGeneratedRuntimePath } from './git/commitOperations.js';
export type { CommitResult } from './git/commitOperations.js';
export { configureGitAuthentication, setupAuthenticatedRemote, ensureBranchAndPush, pushBranch, pushPinnedMergeHead } from './git/repoBranching.js';
export { ensureRepoCloned, createWorktreeForIssue, createReservedWorktreeForIssue, getRepoUrl, fetchLatestChanges, type IssueWorktreeAuthority } from './git/repoManager.js';
export type { WorktreeResult, WorktreeInfo, FetchLatestChangesOptions, FetchLatestChangesResult } from './git/repoManager.js';
export { cleanupExistingBranch, clearMissingWorktreeRegistration, createWorktreeFromExistingBranch, releaseBranchFromSettledWorktree, releaseLostAttemptBranch, restartBranchFromRemoteHead, worktreeHoldingBranch } from './git/worktreeCreation.js';
export { classifyPushError, classifyPushRejectionText, extractUnblockUrls, formatPushRejectionClass, type PushRejectionClass, type PushRejectionDiagnosis } from './git/pushRejection.js';
export {
    salvageFailedPush, createWorktreePushSalvageOperations, PushFailedError, getPushFailure, pushFailureHistoryMetadata,
    formatPushFailureMessage, formatPushFailureMarkdown, buildRecoveryInstruction, writeSalvageRetentionMarker, isSalvageRetainedWorktree,
    SALVAGE_RETENTION_REASON, type PushSalvageRung, type PushSalvageEvent, type PushFailureRecord, type PushSalvageOperations, type PushSalvageAttempt,
} from './git/pushSalvage.js';
export {
    RESCUE_REF_PREFIX, rescueRefName, rescueRefCreatedAt, isRescueRef, sanitizeRescueId, getRescueRetentionDays, getRescueBundleDirectory, getSalvageRetentionRecordDirectory, rescueBundlePath,
    pruneRescueRefs, pruneRescueBundles, createGitRescueRefPruneDependencies, type RescueRefPruneDependencies, type RemoteRescueRef,
} from './git/rescueRefs.js';
export { cleanupWorktree, cleanupExpiredWorktrees, safePruneWorktrees, setupWorktreePermissions, addToSafeDirectories, trustManagedGitDirectories, verifyWorktreeCreation, setupWorktreeRemote, getWorktreePath } from './git/worktreeOperations.js';
export { proveWorktreeDisposable, removeWorktreeIfDisposable, sweepIdleWorktrees, worktreeRemovalDisabled, type WorktreeKeepReason, type WorktreeSweepResult } from './git/worktreeReclaim.js';
export { isGitCorruptionError, GIT_CORRUPTION_PATTERNS, getCorruptionPatternStrings } from './git/gitCorruption.js';
export { assertCommitIsAncestor, mergeBaseIntoBranch } from './git/mergeOperations.js';
export type { MergeOutcome, MergeResult, MergeBaseIntoBranchOptions } from './git/mergeOperations.js';

export {
    issueQueue,
    indexingQueue,
    getIssueQueue, getIssueQueueRedis,
    getIndexingQueue,
    GITHUB_ISSUE_QUEUE_NAME,
    INDEXING_QUEUE_NAME,
    COMMENT_BATCH_DELAY_MS,
    createWorker,
    shutdownQueue
} from './queue/taskQueue.js';
export { repositoryStorageLifecycle } from './storage/lifecycle.js';
export { isDurableIssueTriggerStillCurrent, readDurableIssueTriggerWithdrawal } from './daemon/durableIssueDetection.js';
export { guardIssueQueueMode, readIssueDispatchMode } from './queue/issueDispatchCutover.js';
export { issueDispatchLedger, type DispatchOwnership } from './queue/issueDispatchLedger.js';
export { assertDurableIssueWorktreeAuthority, type DurableIssueWorktreeAuthority } from './queue/issueDispatchWorktreeAuthority.js';
export { currentDispatchProcessIdentity } from './queue/issueDispatchProcessProof.js';
export { recoverInterruptedIssueDispatch, INTERRUPTED_ISSUE_TASK, type RecoveredIssueTaskEvidence } from './queue/issueDispatchRestart.js';
export { installIssueDispatchPublication, kickIssueDispatchPublication } from './queue/issueDispatchPublication.js';
export { consumeIssueDispatch, deliverIssueDispatches, DURABLE_ISSUE_JOB, type IssueDispatchEnvelope } from './queue/issueDispatchDelivery.js';
export type { IssuePublicationCheckpoint } from './queue/taskQueue.types.js';
export { githubDispatchIdentity, reserveIssueIngress } from './services/issueDispatchIngress.js';
export { bindProjectedDispatchTask, reserveProjectedDispatch, settleProjectedDispatch } from './services/issueDispatchProjection.js';
export { reconcileIssueDispatchEffects } from './services/issueDispatchRecovery.js';
export {
    decideIssueDiskPressure,
    deferIssueJobOnDiskPressure,
    endIssueDiskPressureWait,
    issueDiskPressureMaxWaitMs,
    ISSUE_DISK_PRESSURE_RETRY_DELAYS_MS,
    type IssueDiskPressureWaitData,
} from './queue/issueDiskPressureDeferral.js';
export type {
    IssueJobData,
    AgentCapacityDeferralData,
    CommentJobData,
    TaskImportJobData,
    SystemTaskJobData,
    IndexingJobData,
    MergeConflictJobData,
    AgentRunJobData,
    AgentRunPhase,
    JobData,
    JobResult,
    ClaudeResult,
    ClaudeResult as QueueClaudeResult,
    AiMetrics,
    WorkerCreateOptions,
    ProcessorFunction,
    UnprocessedComment,
    SystemAction,
    AutoResolveContext
} from './queue/taskQueue.js';

export { areAllChecksPassing, getCiMergeReadiness, NO_CI_GRACE_MS, type CiMergeReadiness, buildRedisRuntimeConfig, closeUltrafixStateRedis, getCurrentPRHead, getCheckRunsStatus, getCheckRunsStatusForRepo, summarizeCheckSignals, getActiveTasksForPR, hasActiveTasksForPR, readActiveTasksForPR, readCiMergeReadiness, classifyCiMergeReadiness, readPRHeadObservation, getUltrafixLoopState, type CiMergeClassification, type CheckRunsStatus, type ActivePRWork, type ActivePRTask, type ActivePRQueuedJob } from './webhook/checkRunHelpers.js';
export { handleCheckRunEvent, handleCheckSuiteEvent, handleStatusEvent, reevaluatePRAutoMerge, setUltrafixCheckRunHook, triggerUltrafixCheckRunHook, type AutoMergeReevaluationOptions, type StatusEventPayload } from './webhook/checkRunHandler.js';
export { evaluateAutoMergeEligibilityWithReason, type AutoMergeEvaluationOutcome, type AutoMergeEligibility, type AutoMergeEligibilityReason, type AutoMergeEligibilityResult } from './webhook/autoMergeEvaluation.js';
export * from './webhook/pullRequestReadiness.js';
export { recoverCiFailureFollowups } from './webhook/ciFailureRecovery.js';
export { ensurePendingCommentDrain, pendingCommentsRetainedUntil } from './webhook/pendingCommentDrain.js';
export { loadDeferredUpToDateCandidates, settleDeferredUpToDateCandidate, type DeferredUpToDateCandidate } from './webhook/autoMergeUpToDateRetry.js';
export * from './webhook/ciFailureFollowup.js';
export * from './webhook/closedPullRequestCi.js';
export { retryPendingEpicMergeProgress } from './webhook/epicPRHandler.js';
export { processWebhookEvent, initializeWebhookHandler, getWebhookDeliveryInterest, SUPPORTED_WEBHOOK_EVENTS } from './webhook/webhookHandler.js';
export type { WebhookEventType, RepositoryFilter, DetectedIssue, IssueProcessor, CommentProcessor, CommentDeletedHandler, CommentEditedHandler, CheckRunProcessor, WebhookHandlerOptions } from './webhook/webhookHandler.js';
export { RoutingWebSocketIntakeService } from './intake/RoutingWebSocketIntakeService.js';
export { readPrOriginRegistry, type PrOriginLookup } from './intake/prOriginRegistry.js';
export * from './intake/routingIdleFrames.js';
export { buildDeliveryInterest, DELIVERY_INTEREST_CAPABILITY, MAX_INTEREST_FRAME_BYTES, MAX_INTEREST_REPOSITORIES, type DeliveryInterest, type DeliveryInterestEventRule } from './intake/routingDeliveryInterest.js';
export type { RoutingWebSocketIntakeServiceOptions, RoutingWebSocketStatus, ConnectAccountStatus, MinimalWebSocket, RawData, WebSocketCtor, FetchLike, DeliveryAckBilling, DeliveryAckEvidence, DeliveryAckStatus, DeliveryDisposition } from './intake/RoutingWebSocketIntakeService.js';
// The routing wire-protocol primitives (BoundedDeliverySet, BoundedTokenCache,
// DeliveryTracker, URL/payload/token helpers) are internal to the intake service
// and are intentionally NOT part of the package's public API. Tests import them
// directly from ./intake/routingWebSocketProtocol.js.
export { handleCommentDeleted, handleCommentEdited, processCommentEvent, dispatchPostedFollowup, setUltrafixDeps } from './webhook/commentEventHandler.js';
export type { CommentPayload, CommentEventConfig, CommentEventType, UltrafixDeps } from './webhook/commentEventHandler.js';
export { setEpicPRUltrafixTrigger, getEpicPRUltrafixTrigger, resolveEpicPRUltrafixSettings, epicPRUltrafixStillOwed, type EpicPRUltrafixRequest, type EpicPRUltrafixOutcome, type EpicPRUltrafixTrigger } from './services/epicPRUltrafix.js';
export * from './webhook/followupAssignmentGate.js';
export { extractLlmFromKeywords, stripKeywordsFromBody, buildCodeContext, isReviewComment, extractLlmFromLabels } from './webhook/commentEventHelpers.js';
export { parseSlashCommand, buildCommandMeta } from './webhook/slashCommandParser.js';
export type { ParsedSlashCommand, SlashCommandName, CommandMeta, ReviewCommandMeta, FixCommandMeta, ValidateCommandMeta, MergeCommandMeta, UltrafixCommandMeta, ScopeCommandMeta } from './webhook/slashCommandParser.js';
export { acknowledgedScopeDigests, buildScopeAcknowledgement, scopeBodyDigest, scopeDecisionText } from './webhook/scopeCommand.js';
export { handlePullRequestConflictDetection, handlePushConflictDetection, handleMergeCommand } from './webhook/mergeConflictDetector.js';
export type { ConflictDetectionOutcome, ConflictDetectionResult, ConflictSkipReason, HandleMergeCommandOptions } from './webhook/mergeConflictDetector.js';
export {
    classifyMergeability,
    evaluateOpenPullRequests,
    getMergeConflictSweepIntervalMs,
    isProprManagedPullRequest,
    normalizeLabelNames,
    maybeQueueConflictResolution,
    pollMergeability,
    sweepConflictedPullRequests,
    CONFLICT_DEDUP_TTL_SECONDS,
    MAX_CONFLICT_ATTEMPTS_PER_WINDOW,
    MERGEABILITY_POLL_DELAYS_MS,
} from './webhook/mergeConflictAutoResolve.js';
export type { ConflictPullRequest, ConflictTrigger, Mergeability, MergeConflictRedis } from './webhook/mergeConflictAutoResolve.js';
export {
    AUTO_RESOLVE_MERGE_CONFLICTS_CONFIG_KEY,
    AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX,
    AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN,
    AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_SETTING,
    DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
    loadAutoResolveMergeConflictsMaxAttempts,
    loadEffectiveAutoResolveMergeConflicts,
    loadInstanceAutoResolveMergeConflicts,
    normalizeAutoResolveMergeConflictsOverride,
    parseAutoResolveMergeConflictsMaxAttempts,
    parseBooleanSetting,
    resolveAutoResolveMergeConflicts,
    resolveAutoResolveMergeConflictsMaxAttempts,
    resolveRepositoryAutoResolveMergeConflictsOverride,
} from './config/mergeConflictSettings.js';
export type { AutoResolveMergeConflictsSource, EffectiveAutoResolveMergeConflicts } from './config/mergeConflictSettings.js';
export { performConflictResolution, findConflictMarkers } from './git/conflictResolution.js';
export type { ConflictResolutionOptions, ConflictResolutionOutcome, ConflictResolverContext } from './git/conflictResolution.js';
export {
    determinePRStatusUpdate,
    isTerminalStatus,
    isInProgressStatus,
    TERMINAL_STATUSES
} from './webhook/statusMachine.js';
export type { PlanIssueStatus as StatusMachinePlanIssueStatus } from './webhook/statusMachine.js';

export { getModelPricing, getOfficialModelPricing } from './services/pricingService.js';
export { getWorktreeChanges, storeFileChanges, getStoredFileChanges, clearFileChanges, updateFileChangesFromWorktree, getCommitChanges, isValidCommitHash } from './services/worktreeMonitorService.js';
export type { FileChange, FileChangesData } from './services/worktreeMonitorService.js';
export { generateContext, generateAdditionalContext, ContextTokenLimitError, SecurityException } from './services/context/index.js';
export type { ContextGenerationOptions, ContextGenerationResult, SuspiciousFile, AdditionalContextOptions, AdditionalContextResult } from './services/context/index.js';
export { findRelevantFiles } from './services/relevanceService.js';
export type { RelevantFile, RelevanceResult, RelevanceOptions } from './services/relevanceService.js';
export {
  searchRepositoryFiles,
  readRepositoryFileContent,
  parseGitGrepOutput,
  assertSafeRepositoryPath,
  RepositoryRetrievalError,
} from './services/repositoryRetrievalService.js';
export type {
  RepositorySearchMode,
  RepositoryMatchReason,
  RepositoryIndexingState,
  SearchRepositoryFilesOptions,
  SearchRepositoryFilesResult,
  RepositorySearchMatch,
  RepositoryLineMatch,
  RepositorySearchFreshness,
  RepositorySearchPagination,
  ReadRepositoryFileOptions,
  ReadRepositoryFileResult,
  RepositoryRetrievalErrorKind,
} from './services/repositoryRetrievalService.js';
export { claimPlannerOperation, hasOutstandingPlannerOperation, preservePlannerRunOnAbort, recoverPlannerStop, recordPlannerStop, withPlannerOperationCompletion } from './services/taskPlanning/plannerOperationFence.js';
export { reviewPlanPanel, planDigest, planAuthorModels, combinePlanAuthors, generatePlan, refinePlan, normalizeRefinedPlan, RefinementOutputError, REFINEMENT_OUTPUT_INVALID, generateContextPreview, checkoutBranch, PlanningFailedError, PlanImportInputError, BranchNotFoundError, buildFullContext } from './services/taskPlanningService.js';
export type { GeneratePlanOptions, RefinePlanOptions, RefinePlanResult, RefinePlanEstimation, GenerateContextPreviewOptions, PreviewResult, PreviewStats, SmartFileSelection, TaskDraftConfig, Granularity } from './services/taskPlanningService.js';
export type { IncompleteRefinedTask, NormalizedRefinedPlan, RefinementOutputDetails, RefinementOutputFailureReason } from './services/taskPlanningService.js';
export { parseExistingContextConfig } from './services/planning/previewUtils.js';
export { lockEditableContextPreviewDraft } from './services/planning/previewPersistence.js';
export { pauseDraft, resumeDraft, isDraftPaused, getDraftPauseState } from './services/taskPlanning/draftPauseResume.js';
export type { PauseResumeResult } from './services/taskPlanning/draftPauseResume.js';
export { estimateLlmDuration, estimateUsagePercent } from './utils/llmEstimation.js';
export type { EstimationResult, EstimationOptions } from './utils/llmEstimation.js';
export type { Base64Image, ContextRepository } from './services/planning/planningTypes.js';
export { updateTrace, parseGenerationTrace, buildDraftUpdateTraceSnapshot, sanitizeDraftUpdateStepData } from './services/planning/traceService.js';
export { executeDraft, ensureEpicPR, generateEpicBranchName, isEpicBranch, EPIC_BRANCH_PATTERN } from './services/taskExecutionService.js';
export { claimDraftPublication, failDraftPublication, reviseDraftPublication, assertDraftPublicationEditable, DraftPublicationError } from './services/taskExecutionPublication.js';
export type { IssueLink, ExecutionResult, EpicPRResult, EnsureEpicPROptions } from './services/taskExecutionService.js';
export { validateAttachmentBaseUrlConfig } from './services/taskExecutionHelpers.js';
export { AttachmentService } from './services/attachmentService.js';
export { AttachmentContentValidationError } from './services/attachmentContentValidation.js';
export type { Attachment, MulterFile } from './services/attachmentService.js';
export * from './services/visualPreviewService.js';
export * from './services/publishedVisualPreviewService.js';
export * from './services/visualPreviewOAuthCredentialService.js';
export * from './services/instanceAudit.js';
export * from './runners/remoteRunnerService.js';
export * from './runners/runnerBootstrapHandoff.js';
export * from './runners/runnerConnections.js';
export * from './runners/runnerHostKey.js';
export * from './runners/runnerSessionHub.js';
export * from './runners/runnerSessionDirectory.js';
export * from './runners/runnerChannelClient.js';
export * from './runners/runnerStreamChannel.js';
export * from './runners/runnerSshKeys.js';
export * from './runners/runnerStatusService.js';
export * from './runners/runnerEvents.js';
export * from './runners/runnerDependents.js';
export { listInstalledPluginManifests } from './runners/providers/runnerProviders.js';
export { countRevokedRunnerHolders, fenceAgentRunnerHolders, releaseRevokedRunnerHolders } from './agents/agentRunAdmissionRunnerFence.js';
export { parseRunnerPublicKey, verifyRunnerSignature, type RunnerPublicKey } from './runners/runnerKeys.js';
export { PLANNER_SYSTEM_PROMPT, GRANULARITY_INSTRUCTIONS, getPlannerPrompt, REFINER_SYSTEM_PROMPT } from './claude/prompts/plannerPrompts.js';
export type { Plan, PlanItem, RefinementResponse } from './claude/prompts/plannerPrompts.js';
export { parseLlmJson, JsonParseError } from './utils/jsonUtils.js';
export { extractKeywords } from './services/relevance/keywordExtractor.js';
export { mineGitHistory, mineGitHistoryWithLLM, getCommitHistory, formatCommitLog } from './services/relevance/gitMiner.js';
export type { FileScore as GitFileScore, CommitInfo, SemanticMinerFile, SemanticMinerResponse, SemanticMiningOptions } from './services/relevance/gitMiner.js';
export { scorePaths } from './services/relevance/pathScorer.js';
export { indexRepo, getFileSummary, getDirectorySummary, getRepositorySummaries, clearRepositorySummaries, updateRepositoryStatus } from './services/relevance/summaryMiner.js';
export type { FileSummary, DirectorySummary, IndexingOptions } from './services/relevance/summaryMiner.js';
export { finishRepositoryIndexing } from './services/relevance/summaryMinerQueries.js';
export { resolveIndexingRevision } from './services/relevance/summaryRevisionTree.js';
export { scanProcessableGitFiles, shouldProcessFilePath, isProcessableFile } from './services/relevance/summaryFileFilter.js';
export type { GitFileInfo } from './services/relevance/summaryFileFilter.js';
export { DEFAULT_INSTRUCTIONS } from './services/relevance/summaryMinerHelpers.js';
export { buildSummaryContext } from './services/relevance/contextBuilder.js';
export type { ContextBuildOptions, SmartContextResult } from './services/relevance/contextBuilder.js';
export {
  requestIndexingCancellation,
  isIndexingCancelled,
  clearIndexingCancellation,
  IndexingCancelledError,
  initIndexingProgress,
  updateIndexingProgress,
  setTotalBatches,
  getIndexingProgress,
  clearIndexingProgress,
  startDirectoryPhase,
  updateDirectoryProgress,
  publishProgress,
  publishIndexingStatus
} from './services/relevance/indexingCancellation.js';
export type { IndexingProgress } from './services/relevance/indexingCancellation.js';

export {
    executeClaudeCode,
    generateTaskSummary,
    buildClaudeDockerImage,
    generateTaskImportPrompt,
    runLightweightLLMAnalysis,
    UsageLimitError
} from './claude/claudeService.js';
export { AGENT_TYPES, AGENT_IMAGE_NAME, DEFAULT_AGENT_DOCKER_IMAGES, validateAgentType } from './agents/constants.js';
export type { AgentTypeValidationResult } from './agents/constants.js';
export type {
    ExecuteClaudeCodeOptions,
    ClaudeCodeResponse,
    GenerateTaskSummaryOptions,
    RunLightweightLLMAnalysisOptions,
    IssueRef as ClaudeIssueRef,
    IssueDetails
} from './claude/claudeService.js';
export {
    verifyWorktreeStructure,
    verifyWorktreePostExecution,
    setWorktreeOwnership,
    buildDockerArgs,
    parseStreamJsonOutput,
    storePromptInRedis,
    buildClaudePrompt
} from './claude/claudeHelpers.js';
export type { ClaudeOutput, ConversationLogEntry, ClaudeOutputResult, BuildClaudePromptOptions, DockerArgsParams, StorePromptOptions } from './claude/claudeHelpers.js';
export { buildPlannerAbortSignalKey, executeDockerCommand, findRunningDockerContainerForTask, findTaskContainer, getDockerRootDir, inspectTaskContainerLivenessForTask, inspectLegacyDockerContainerLivenessForTask, runWithExecutionAbortSignal, runWithPlannerAbortContext, stopDockerContainer, ExecutionAbortedError, agentDockerImageExists, ensureAgentBundleImage } from './claude/docker/dockerExecutor.js';
export type { TaskContainerInspection, TaskContainerLiveness } from './claude/docker/dockerExecutor.js';
export type { RunningTaskContainer } from './claude/docker/dockerExecutor.js';
export { cleanupUnusedAgentImages, listAgentImages } from './claude/docker/dockerImageManager.js';
export type { VersionedImageBuildResult } from './claude/docker/dockerExecutor.js';
export {
    abortAgentImageBuildsForShutdown,
    closeAgentImageBuildLock,
    describeAgentImageBuildSlotHolder,
    describeAgentImageBuildSlotWait,
    inspectAgentImageBuildSlot,
    runAgentImageBuild,
    withAgentImageBuildSlot,
    AGENT_IMAGE_BUILD_LOCK_ACQUIRE_TIMEOUT_MS,
    AGENT_IMAGE_BUILD_LOCK_KEY,
    AGENT_IMAGE_BUILD_LOCK_LEASE_MS,
} from './agents/agentImageBuildLock.js';
export type { AgentImageBuildSlotHolder } from './agents/agentImageBuildLock.js';
export {
    AGENT_RUNTIME_BUILD_QUEUE_NAME,
    buildAgentRuntimePackageProfile,
    inspectAgentRuntimeBaseImage,
    loadAgentRuntimePackageState,
    requestAgentRuntimePackageBuild,
    resolveAgentRuntimeImage,
    saveAgentRuntimePackageState,
    validateAgentRuntimePackages
} from './agents/runtime/agentRuntimePackages.js';
export type {
    AgentRuntimeBuildJobData,
    AgentRuntimeBuildStatus,
    AgentRuntimeBaseImageInspection,
    AgentRuntimeImageRecord,
    AgentRuntimePackageManager,
    AgentRuntimePackageState,
    RuntimePackageValidation
} from './agents/runtime/agentRuntimePackages.js';
export * from './agents/runtime/agentRuntimePackageVerification.js';
export { buildAgentExecutionCapabilities, describeAgentExecutionRuntime } from './agents/runtime/agentExecutionCapabilities.js';
export { agentRuntimePackagesDigest, agentRuntimeUsage, describeRemoteAgentRuntimePackageInstall, effectiveAgentRunner, effectiveAgentRuntimeEnvironment, effectiveAgentRuntimeKind, effectiveAgentRuntimeName, publishWorkerAgentRuntime, remoteAgentRuntimeConfigured,
    remoteAgentRuntimePackageInstall, type AgentRuntimeUsage } from './agents/runtime/agentRuntimePackageProfile.js';
export { acceptRemoteAgentRuntimePackages, describeAgentRuntimePackageRuntimes, loadAcceptedRemoteAgentRuntimePackages, remoteAgentRuntimePackageTargets,
    warmRemoteAgentRuntimePackageIndexes, type AgentRuntimePackageRuntimeState, type RemoteRuntimePackageRecord,
    type RemoteRuntimePackageRecords } from './agents/runtime/agentRuntimeRemotePackages.js';
export { AGENT_IMAGE_PACKAGE_BASE, DEFAULT_SPRITE_PACKAGE_BASE, loadSpritePackageBase, parseSpritePackageBaseProbe,
    type AgentRuntimePackageBase } from './agents/runtime/agentRuntimePackageBases.js';
export type * from './agents/runtime/types.js';
export { AgentRunSpecBuilder, agentRunEnvironment, agentRunMounts, agentRunMcpGrant, agentRunNetwork } from './agents/runtime/agentRunSpec.js';
export { renderDockerRunArgs } from './agents/runtime/dockerRunArgs.js';
export * from './agents/runtime/computeUsage.js';
export * from './agents/runtime/computePriceSource.js';
export * from './agents/runtime/runnerComputeCost.js';
export { ComputeUsageAccumulator, parseCgroupReport, parseDockerSize, parseDockerStatsLine, type ComputeUsageSample } from './agents/runtime/computeUsageSampler.js';
export { COMPUTE_USAGE_SAMPLE_MS_ENV, DEFAULT_COMPUTE_USAGE_SAMPLE_MS, DockerComputeUsageSampler, resolveComputeUsageSampleMs } from './agents/runtime/dockerComputeUsage.js';
export * from './agents/credentials/broker.js';
export { isLegacyOpenCodeDatabase, mergeOpenCodeLogin } from './agents/credentials/openCodeLoginDatabase.js';
export * from './agents/credentials/providerManifests.js';
export {
    applyPastedCredential, describePastedCredentials, MAX_PASTED_CREDENTIAL_BYTES, PastedCredentialError, removePastedCredential, storedLoginPresent,
    withoutPastedClaudeAuthentication,
    type CredentialFileReader,
} from './agents/credentials/pastedCredentials.js';
export { environmentCredentialPresent, storedConfigCredentialPresent } from './agents/credentials/configuredCredentials.js';
export { readCredentialStoreFile, writeCredentialStoreFiles, type CredentialStoreWrite, type CredentialStoreWrites, type CredentialStoreWriterOptions } from './agents/credentials/credentialStoreWriter.js';
export {
    claudeCredentialsDir, claudeLoginFingerprint, clearAgentAuthFailure, clearClaudeLoginRejected, noteClaudeRunAuthOutcome, readAgentAuthFailure,
    withClaudeRunLogin,
    memoryAgentAuthFailureStore, recordClaudeLoginRejected, redisAgentAuthFailureStore, setAgentAuthFailureStore, storedLoginRejected,
    type AgentAuthFailure, type AgentAuthFailureStore,
} from './agents/credentials/agentAuthFailures.js';
export {
    withCredentialStoreLock, CredentialStoreLockTimeoutError, CredentialStoreLeaseRevokedError, type CredentialStoreLease, type CredentialStoreLockOptions,
} from './agents/credentials/credentialStoreLock.js';
export {
    AGENT_CREDENTIAL_BROKER_ENV, AGENT_CREDENTIAL_RUN_DIR_ENV, collectStagedCredentials, credentialRunRoot, resolveCredentialBrokerMode, stageAgentRunCredentials,
    type CredentialBrokerMode, type StagedAgentRunCredentials,
} from './agents/credentials/hostCredentialStaging.js';
export { FlyMachinesRuntime } from './agents/runtime/flyMachinesRuntime.js';
export { SpritesRuntime } from './agents/runtime/spritesRuntime.js';
export { loadSpriteVersion, saveSpriteVersion } from './agents/runtime/sprites/spritesVersion.js';
export { instanceSpriteCredentials, SpriteCredentialStore } from './agents/runtime/sprites/spriteCredentials.js';
export {
    REMOTE_LOGIN_HOME, REMOTE_LOGIN_SLOT_WAIT_MS, RemoteLoginCapacityError, RemoteLoginCleanupError, sizeOpenCodeLoginPty, type RemoteLoginFile, type RemoteLoginProcess, type RemoteLoginRequest,
} from './agents/runtime/remoteLogin.js';
export { checkAgentRunnerReadiness, checkRemoteRuntimeReadiness, type RemoteRuntimeReadiness, type RemoteRuntimeReadinessDeps } from './agents/runtime/remoteRuntimeReadiness.js';
export { emulatedRemoteRunnerIds, remoteRunnerAgentImage, REMOTE_RUNNER_IMAGE_SETTING } from './agents/runtime/remote/remoteRunnerImage.js';
export { REMOTE_AGENT_RUNTIME, RemoteRunnerRuntime, remoteRunnerConnected, type RemoteRunnerRuntimeOptions } from './agents/runtime/remoteRunnerRuntime.js';
export { RemoteRunnerConnection, RemoteRunnerTransportError } from './agents/runtime/remote/runnerConnection.js';
export {
    FLY_MACHINES_AGENT_RUNTIME, OFF_WORKER_RUNNER_KINDS, SPRITES_AGENT_RUNTIME, agentRunnerKind, runsOffWorker, disabledAgentRunnerRefusal, operatorAgentRunners, selectedAgentRunner, selectedAgentRuntimeKind, selectedAgentRuntimeName, setAgentRunnerDefinitions,
    AGENT_RUNNER_SPILL_SECONDS_ENV, DEFAULT_AGENT_RUNNER_SPILL_SECONDS, agentRunnerSpillAfterMs, agentRuntimeConfigured, parseAgentRunnerList, selectedAgentRuntimeNames,
    type SelectedAgentRunner,
} from './agents/runtime/runtimeSelection.js';
export { AgentRunnerListAdmissionError, AgentRunPlacementError, planAgentRunPlacement, type AgentRunPlacement, type AgentRunPlacementCandidate, type AgentRunPlacementRefusal } from './agents/runtime/agentRunPlacement.js';
export { formatSpillWait, recordTaskAgentRunner, taskAgentRunner, taskAgentRunnerRuntime } from './agents/runtime/agentRunnerRecord.js';
export { loadAgentRunnerDefinitions, readAgentRunnerDefinitions, saveAgentRunnerDefinitions } from './agents/runtime/agentRunnerStore.js';
export { RunnerProviderController } from './runners/providers/runnerProviderController.js';
export {
    ProviderRunnerUnavailableError, providerRetryDelayMs, DESTROY_FAILURE_NOTICE_AFTER, PROVISION_MAX_ATTEMPTS,
    type ProviderRunnerTarget, type ProviderRunnerAvailability, type RunnerProviderControllerDeps,
} from './runners/providers/runnerProviderTypes.js';
export { ProviderMachineStore, type ProviderMachine, type ProviderMachineState, type ProviderMachineDestroyReason } from './runners/providers/runnerProviderMachines.js';
export { PLUGIN_PROVIDER_AGENT_RUNTIME, ProviderRunnerRuntime, providerRunnerCapabilities } from './runners/providers/runnerProviderRuntime.js';
export {
    currentRunnerProviderController, defaultRunnerProviderControllerDeps, providerInstanceUrl, providerRunnerRefusal, runnerProviderController,
    runnerProviderPluginHealth, runnerProviderPriceSource, setRunnerProviderController, setRunnerProviderManifests, startRunnerProviders,
} from './runners/providers/runnerProviders.js';
export { AgentRunStoppedError, DockerRuntime, DOCKER_RUNTIME_CAPABILITIES, type AgentRunOptions } from './agents/runtime/dockerRuntime.js';
export {
    AGENT_RUNTIME_ENV, DEFAULT_AGENT_RUNTIME, assertAgentRuntimeSupports, assertNativeGoalRuntime, closeAgentRuntimes, getAgentRuntime, registerAgentRuntime,
    agentRunnerEnvironment, agentRunners, registeredAgentRuntimes, resolveAgentRunner, resolveAgentRuntimeKind, runAgent, runsRemoteGoalSteps,
    getAgentRunnerRuntime, resolveAgentRunnerList, type ListedAgentRunner, withAgentRunNetworkRequirement, type AgentRuntimeFactory, type ProviderAgentRuntime,
    AgentRuntimeCapabilityError, restrictedNetworkRefusal, runtimePackagesRefusal, runtimeSupportsMcpReachableUrl, type AgentRuntimeCapability,
} from './agents/runtime/registry.js';
export { OPEN_AGENT_RUN_NETWORK_POLICY, agentRunEgressRules, agentRunNetworkPolicy, withAgentRunNetworkPolicy } from './agents/runtime/agentRunNetworkPolicy.js';
export { agentRunMcpReachableUrl, agentRunMcpTransportFor, planAgentRunMcpTransport, type AgentRunMcpTransportPlan } from './agents/runtime/agentRunMcpTransport.js';
export { readAgentRuntimeCapabilityReport, type AgentRuntimeCapabilityReport, type AgentRuntimeCapabilityReportOptions } from './agents/runtime/agentRuntimeCapabilityReport.js';
export { readVisualPreviewTools, VISUAL_PREVIEW_TOOLS_SINCE, type VisualPreviewToolsReport, type VisualPreviewToolStatus } from './agents/runtime/visualPreviewTools.js';
export { DOCKER_RESTRICTED_NETWORK_ENFORCEMENT, executeDockerRunWithSpecNetwork } from './agents/runtime/dockerNetwork.js';
export {
    BindWorkspaceTransport, WORKSPACE_TRANSPORT_ENV, WorkspaceTransportError, configuredWorkspaceTransportRefusal, createWorkspaceTransport, resolveWorkspaceTransportMode,
    runWithWorkspaceTransport, runtimeWorkspaceTransports, type PreparedWorkspace, type WorkspaceCompletionOptions, type WorkspaceRunOutcome,
    type WorkspaceTransport,
} from './git/workspaceTransport.js';
export {
    clearAgentRuntimePackageCatalogCache,
    searchAgentRuntimePackages,
    validateAgentRuntimePackageAvailability,
    warmAgentRuntimePackageCatalog
} from './agents/runtime/agentRuntimePackageCatalog.js';
export type {
    AgentRuntimePackageAvailability,
    AgentRuntimePackageAvailabilityResult,
    AgentRuntimePackageSearchResult,
    AgentRuntimePackageSource
} from './agents/runtime/agentRuntimePackageCatalog.js';
export {
    AGENT_IMAGE_APT_SOURCES,
    AGENT_RUNTIME_PACKAGE_INDEX_WARNING,
    AgentRuntimePackageUnavailableError,
    assertAgentRuntimePackagesInIndex,
    createAgentImagePackageIndex,
    findUnavailableAgentRuntimePackages,
    setAgentImagePackageIndexLoader,
    validateAgentRuntimePackagesWithIndex
} from './agents/runtime/agentRuntimePackageIndex.js';
export type { AgentImagePackageIndex, AgentRuntimePackageIndexValidation, AgentRuntimePackageTarget } from './agents/runtime/agentRuntimePackageIndex.js';
export { generateClaudePrompt } from './claude/prompts/promptGenerator.js';
export type { IssueLabel, IssueUser, IssueComment, GenerateClaudePromptOptions } from './claude/prompts/promptGenerator.js';

// Codex helpers exports
export { buildCodexPrompt, parseCodexStreamOutput, storeCodexPromptInRedis } from './codex/codexHelpers.js';
export type { BuildCodexPromptOptions, CodexEvent, CodexOutput, StoreCodexPromptOptions } from './codex/codexHelpers.js';
export {
    aggregateDeltaMessages,
    filterAntigravityAnalysisEvents,
    getAntigravityAnalysisText,
    parseAntigravityJsonl,
} from './agents/impl/utils/antigravityOutputParser.js';
export { splitAntigravityInvocations } from './agents/impl/utils/antigravityInvocations.js';
export type {
    AntigravityOutputEvent,
    AntigravityParsedOutput,
    AntigravityStreamEvent,
    AntigravityStreamInitEvent,
    AntigravityStreamStepUpdateEvent,
    AntigravityStreamResultEvent,
    AntigravityStreamUsage,
    AntigravityTerminalStatus,
} from './agents/impl/utils/antigravityOutputParser.js';

export {
    getRepos,
    isMonitoredRepository, monitoredRepositoryFilter, normalizeMonitoredRepositoryName, isAutoCiFollowupEnabledForRepository, isCancelCiDuringFollowupEnabledForRepository,
    getCancelCiDuringFollowupWorkflowsForRepository,
    getNonBlockingChecksForRepository,
    resolveRepositoryAutoAssignment,
    type RepositoryAutoAssignment,
    getAiPrimaryTag,
    getFollowupKeywords,
    bootstrapEnvironmentSettings,
    warnAboutRemovedEnvironmentSettings,
    getPrimaryProcessingLabels,
    getUserWhitelist,
    getBotUsername,
    detectBotUsername,
    detectVerifiedBotUsername,
    loadReposFromConfig,
    loadSettingsFromConfig,
    loadAiPrimaryTagFromConfig,
    loadPrimaryProcessingLabelsFromConfig,
    loadAllConfigs,
    reloadConfigs
} from './daemon/configLoader.js';
export { processDetectedIssue, fetchIssuesForRepo, fetchDeferredDirectIssue } from './daemon/issueDetection.js';
export { claimLegacyPoll } from './daemon/pollingTriggerEvidence.js';

// Agent abstraction exports
export { DotCheckoutStore, type DotCheckoutPin } from './agents/dot/DotCheckoutStore.js';
export { DotCheckoutTreePolicyError, makeDotCheckoutTar } from './agents/dot/dotCheckoutArchive.js';
export { DOT_CHECKOUT_TEXT_LIMITS, listDotCheckoutTextFiles, readDotCheckoutTextFile } from './agents/dot/dotCheckoutText.js';
export { DOT_IMPLEMENTATION_START_ACK_MS } from './agents/dot/dotLeaseTiming.js';
export { DotAgentQueue, type DotAgentWork, type DotAgentWorkState, type DotAgentProgress, type DotAgentResult } from './agents/dot/DotAgentQueue.js';
export { readDotWorkerConfig, type DotWorkerConfig } from './agents/dot/dotWorkerConfig.js';
export { AgentRegistry, getAgentRegistry, type AgentRegistryOperationalStatus } from './agents/AgentRegistry.js';
export { isVersionedLocalImage, usesLocalCatalogImage, verifiedLocalCliVersion } from './agents/localCatalogImage.js';
export { agentCliVersionWarnings, describeAgentCliVersionStates, isAwaitingWorkerImagePreparation, type AgentCliVersionState, type AgentCliVersionStatus } from './agents/agentCliVersionState.js';
export { recordAgentRuntimeEvent, agentRuntimeEvent, type AgentRuntimeEvent } from './agents/agentRuntimeEvent.js';
export {
    AGENT_IMAGE_PREPARATION_QUEUE_NAME,
    agentImagePreparationJobId,
    closeAgentImagePreparationQueue,
    createAgentImagePreparationQueue,
    enqueueAgentImagePreparation,
} from './agents/agentImagePreparationQueue.js';
export type { AgentImagePreparationJobData } from './agents/agentImagePreparationQueue.js';
export {
    AGENT_IMAGE_BUILD_MIN_FREE_BYTES,
    AGENT_IMAGE_BUILD_MIN_FREE_INODES,
    AgentImageBuildCapacityError,
    AgentImageBuildStorageError,
    assertAgentImageBuildCapacity,
    isAgentImageDiskPressureError,
    readAgentImageBuildDiskSpace,
} from './agents/agentImageBuildCapacity.js';
export type { AgentImageBuildDiskSpace } from './agents/agentImageBuildCapacity.js';
export * from './goalExports.js';
export * from './agents/syntheticRouting.js';
export { describeAgentTermination, isIncompleteAgentExecution, resolveAgentTerminationReason, taskTerminalReasonForAgentTermination } from './agents/termination.js';
export { applyRunSummarySelection, selectRunSummary, buildSummaryCandidates, NO_RUN_SUMMARY_TEXT } from './agents/runSummarySelection.js';
export { generateCommitSubject, buildCommitSubjectPrompt } from './agents/commitSubjectGeneration.js';
export { AgentActivityWatchdog, AGENT_WATCHDOG_MESSAGE_PREFIX, describeAgentWatchdogTrip } from './claude/docker/agentActivityWatchdog.js';
export type { AgentWatchdogRule, AgentWatchdogSettings, AgentWatchdogTrip } from './claude/docker/agentActivityWatchdog.js';
export {
    parseCostCapUsd, resolveRunCostCap, remainingRunBudget, formatUsd, runCostCapStopMessage,
    RUN_COST_CAP_SOURCE_LABELS, MAX_RUN_COST_CAP_USD, RUN_COST_CAP_STOP_PATTERN,
    type RunCostCap, type RunCostCapInputs, type RunCostCapSource,
} from './budget/runCostCap.js';
export {
    RunCostGuard, runWithRunCostGuard, getActiveRunCostGuard, runCostCapTerminalReason, RunCostCapExceededError,
    type RunCostGuardOptions, type RunCostSnapshot, type RunCostExecution, type RunUsagePricer, type RecordedSpend,
} from './budget/runCostGuard.js';
export { RunUsageTally, type RunTokenTotals } from './budget/runUsageTally.js';
export {
    storeIssueCostCapOverride, readIssueCostCapOverride, storeResolvedRunCostCap, readRecordedTaskSpend,
    storeIssuePlanBudget, readIssuePlanBudget, issuePlanBudgetKey, issueCostCapOverrideKey, runCostCapKey, type StoredRunCostCap, type CostCapRedisClient,
} from './budget/runCostCapStore.js';
export { ClaudeAgent } from './agents/impl/ClaudeAgent.js';
export { CodexAgent } from './agents/impl/CodexAgent.js';
export { AntigravityAgent } from './agents/impl/AntigravityAgent.js';
export { OpenCodeAgent } from './agents/impl/OpenCodeAgent.js';
export { OpenCodeModelProbeError, runRemoteOpenCodeModelProbe } from './agents/impl/openCodeModelProbe.js';
export { buildOpenCodeDockerArgs, buildOpenCodePrompt, hasOpenCodeTokenUsage, isOpenCodeJsonlEvent, normalizeOpenCodeCliModelName, normalizeOpenCodeUsage, parseOpenCodeJsonl, parseOpenCodeStreamOutput, toOpenCodeExternalModelId, toProprOpenCodeExternalModelId, toProprOpenCodeModelId } from './agents/impl/openCodeUtils.js';
export { shortHash, buildDynamicLlmLabel, buildAgentModelLlmLabel, MAX_GITHUB_LABEL_LENGTH } from '@propr/shared';
export { normalizeOpenCodeTimestamp } from './agents/impl/openCodeTimestamp.js';
export { OPENCODE_CODE_MODE_TOOL, openCodeCodeModeToolCalls, openCodeCodeModeToolDisplay, type OpenCodeCodeModeToolCall } from './agents/impl/openCodeCodeMode.js';
export { toAntigravityCliModelId } from './agents/impl/antigravityModelIds.js';

export {
    toAgentTankAgent,
    toProprAgent,
    hasAgentTankStatuses,
    hasUsableAgentTankStatuses,
    isUsableAgentTankStatus,
    normalizeAgentTankStatus,
    normalizeAgentTankAgents,
    getStatusForAlias as getAgentTankStatusForAlias,
    getAllStatuses as getAgentTankStatuses,
    agentTankUsageFingerprint,
    observeAgentTankUsage,
    observeAgentTankUsageSnapshot,
    resetAgentTankUsageTracking,
    parseAgentTankStatus,
    parseAgentTankStatusMap
} from './services/agentTankService.js';
export type { AgentStatusResponse, AgentTankUsageWindow } from './services/agentTankService.js';
export { readAgentTankUsageHistory, downsampleHistoryPoints } from './services/agentTankHistoryService.js';
export {
    recordAgentTankUsageHistory,
    readLocalAgentTankUsageHistory,
    resetAgentTankUsageHistoryTracking
} from './services/agentTankUsageHistory.js';
export { extractAgentTankUsageMetrics } from './services/agentTankUsageMetrics.js';
export {
    buildBundledAgentTankConfig,
    bundledAgentTankAvailability,
    canRunBundledAgentTank,
    getBundledAgentTankProbeIssue,
    type BundledAgentTankAvailability,
    parseBundledAgentTankOutput,
    refreshBundledStatuses,
    readBundledStatusesWithoutWaiting,
    getCachedBundledStatuses,
    getBundledStatusesForDelta,
    getBundledStatusForAlias,
    getBundledUsageView,
    type BundledUsageView,
    clearBundledAgentTankCache
} from './services/agentTankBundledRunner.js';
export { bundledProbeAgent } from './services/agentTankBundledSources.js';
export { setLastKnownStore as setBundledLastKnownStore, type LastKnownStore as BundledLastKnownStore } from './services/agentTankBundledLastKnown.js';
export type { BuildOpenCodePromptOptions, OpenCodeDockerArgsParams, OpenCodeEvent, ParsedOpenCodeOutput } from './agents/impl/openCodeUtils.js';
export { VibeAgent, parseVibeConversationLog, parseVibeOutput } from './agents/impl/VibeAgent.js';
export { grokStreamEvent } from './agents/impl/utils/grokOutput.js';
export { GrokAgent } from './agents/impl/GrokAgent.js';
export { PiAgent, parsePiConversationLog, parsePiOutput, isSuccessfulPiResult } from './agents/impl/PiAgent.js';
export { buildPiCliArgs, buildPiDockerArgs } from './agents/impl/utils/piDockerArgsBuilder.js';
export { buildPiAuthCheckDockerArgs, parsePiAuthCheckOutput } from './agents/impl/utils/piAuthCheck.js';
export { buildPiModelDiscoveryDockerArgs, buildPiDiscoveredModelInfo, getPiDiscoveryProviderEnvKeys, registerPiDiscoveredModels, runPiModelDiscovery, PI_NO_WRITE_BACK_ENV, type PiDiscoveryEnvKeys } from './agents/impl/utils/piModelDiscovery.js';
export { buildPiExecutionResult } from './agents/impl/utils/piExecutionResult.js';
export { readablePiToolName } from './agents/impl/utils/piOutputParser.js';
export { toPiCliModel, toProprPiModelId, isPiModelId } from './agents/impl/piModelIds.js';
export { checkStoredPiCredentials, getStoredPiProviders } from './agents/impl/utils/piAuthCheck.js';
export type {
    Agent,
    AgentConfig,
    AgentCredentialCheckResult,
    AgentTaskOptions,
    AgentExtensionRequest,
    AgentToolPolicy,
    AgentToolPolicyMcpServer,
    AgentExecutionResult,
    AgentTerminationReason,
    AgentType,
    TokenUsage as AgentTokenUsage,
    AnalysisResult,
    AnalyzeOptions
} from './agents/types.js';
export { CONTAINER_CONFIG_PATHS } from './agents/types.js';
export {
    claudeToolPolicyArgs,
    codexToolPolicyArgs,
    mcpLaunchBuilder,
    MCP_LAUNCH_BUILDERS,
    type McpLaunchBuilder,
    promptOnlyToolPolicyNotice,
    withPromptOnlyToolPolicy,
    PROPR_MCP_SERVER_NAME,
    PROPR_MCP_BEARER_TOKEN_ENV,
    type ToolPolicyLaunchArgs
} from './agents/agentToolPolicy.js';
export { AGENT_CONTAINER_DEFAULT_NETWORK, agentContainerNetwork, isValidDockerNetworkName } from './agents/agentContainerNetwork.js';
export { getConfigWithClient, saveConfig } from './config/configStore.js';
export { getDotWorkerSetupSnapshot, getDotWorkerSetupStatus, hasConfiguredDotWorkerRepository, type DotWorkerSetupStatus, type EligibleDotWorker } from './config/configManagerAgents.js';
export { isStockDotAgent, omitUnmodifiedStockDotAgent, planStockDotAgentSave, STOCK_DOT_AGENT_ID, STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY } from './config/stockDotAgent.js';
export { activeDotOAuthRegistrationIds, activeDotOAuthRegistrations, canAuthorizeDotWorker, matchesDotOAuthRegistration, reserveDotOAuthRegistration, type ActiveDotOAuthRegistration } from './agents/dot/dotOAuthRegistration.js';
export { DEFAULT_CONFIG_PATHS, resolveConfigPath, getDefaultConfigPath, loadAgents, loadEffectiveAgentBaseImages, migrateAgentConfigs } from './config/configManager.js';

export { resolveVibeExecutionConfigPath } from './config/agentConfigPaths.js';

// Agent version management
export * from './agents/version/index.js';
export { effectiveAgentBaseImage } from './agents/managedAgentPin.js';

// Repository chat message persistence
export {
    getMessagesForRepository,
    saveMessage,
    saveMessagesForRepository,
    ChatMessageConflictError,
    deleteMessage,
    clearMessagesForRepository
} from './services/repoChatMessages.js';
export type { ChatMessage, ChatMessageRecord, SaveMessageParams } from './services/repoChatMessages.js';

// Re-export event definitions from shared package for convenience
export {
    TASK_UPDATE,
    DRAFT_UPDATE,
    PLAN_STEP_UPDATE,
    INDEXING_UPDATE,
    REDIS_CHANNELS
} from '@propr/shared';
export type {
    TaskUpdatePayload,
    DraftUpdatePayload,
    PlanStepUpdatePayload,
    IndexingUpdatePayload,
    EventPayload
} from '@propr/shared';

// Repository to-do management
export {
    getCategoriesForRepository,
    createCategory,
    updateCategory,
    deleteCategory,
    batchReorderCategories,
    getTodosForRepository,
    getTodo,
    createTodo,
    updateTodo,
    deleteTodo,
    batchReorderTodos,
    RepoTodoValidationError,
    linkTodosToDraft,
    completeTodosForDraft,
    getTodosForDraft,
    completeTodosForIssue
} from './services/repoTodosService.js';
export type {
    RepoTodoCategoryRecord,
    RepoTodoRecord,
    RepoTodoCategory,
    RepoTodo,
    CreateCategoryParams,
    UpdateCategoryParams,
    CreateTodoParams,
    UpdateTodoParams,
    BatchReorderItem,
    CompleteTodosForIssueParams
} from './services/repoTodosService.js';

// Authenticated Inbox persistence and keyset pagination
export {
    NotificationService, NotificationEventNotFoundError,
    NotificationValidationError, PushSubscriptionConflictError,
    PushSubscriptionQuotaError, PushSubscriptionRateLimitError,
    MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER, MAX_STORED_PUSH_SUBSCRIPTIONS_PER_USER,
    MAX_PUSH_SUBSCRIPTION_ENROLLMENTS_PER_WINDOW, PUSH_SUBSCRIPTION_ENROLLMENT_WINDOW_MS,
    PUSH_SUBSCRIPTION_REVOKED_RETENTION_MS, PUSH_SUBSCRIPTION_GC_BATCH_SIZE,
    notificationService, createNotificationEvent, assignNotificationRecipients, listNotifications,
    getUnreadNotificationCount, markNotificationRead, dismissNotification, dismissAllNotifications, dismissNotificationReceipts,
    dismissNotificationsByDeduplicationKeys, dismissNotificationsForPullRequest, dismissSupersededPullRequestAttentionNotifications, dismissSystemFailureNotifications,
    getNotificationPreferences, updateNotificationPreferences, updateNotificationPreference, upsertPushSubscription, listPushSubscriptions, revokePushSubscription, revokePushSubscriptionById,
    garbageCollectPushSubscriptions
} from './services/notificationService.js';
export type { NotificationRecipientInput, NotificationRecipient, CreateNotificationEventInput, DismissedNotificationReceipt, NotificationListOptions, NotificationServiceOptions, NotificationSourceActivityIdentity, NotificationUpdatePublisher } from './services/notificationService.js';
export type { SystemFailureTransitionInput } from './services/notificationService.js';
export { DEFAULT_NOTIFICATION_LIST_LIMIT, MAX_NOTIFICATION_LIST_LIMIT, NotificationQueryValidationError, parseNotificationListLimit, encodeNotificationCursor, decodeNotificationCursor } from './services/notificationPagination.js';
export type { NotificationCursor } from './services/notificationPagination.js';

// Repository migration (rename/move detection)
export {
    detectRepositoryRename, migrateRepositoryReferences,
    checkAndMigrateRepository,
    detectRenameFromResponse,
    scheduleRepositoryRenameCheck
} from './services/repositoryMigrationService.js';
export type { RepositoryRenameResult, MigrationResult } from './services/repositoryMigrationService.js';

export * from './services/visualPreviewCapacityService.js';
export * from './services/previewStorage/v1.js';
export { createManagedPreviewStorageClient } from './services/previewStorage/runtime.js';
export * from './services/taskSubmissionService.js';
export * from './services/taskSubmissionIntake.js';
export * from './services/taskSubmissionRetry.js';
export * from './services/issueRetryRequest.js';
export * from './services/issueRetryRun.js';
export { LIVE_OUTPUT_MAX_BYTES, LIVE_OUTPUT_TTL_SECONDS, liveOutputKey, liveOutputMetaKey, writeLiveOutput, LiveOutputLog, type LiveOutputWriteMode } from './agents/impl/utils/liveOutputLog.js';
export { checkNameMatches, isNonBlockingCheck } from './webhook/nonBlockingChecks.js';
export { PROPR_REVIEW_CHECK_NAME, PROPR_REVIEW_EXTERNAL_ID_PREFIX, isProprApp, isProprReviewCheckName, isProprReviewCheckRun, isProprReviewStatusContext, rememberProprReviewApp, withoutProprReviewCheckRuns, withoutProprReviewStatuses } from './webhook/proprReviewCheck.js';

export * from './services/usageTips/index.js';

export * from './workflow/repositoryWorkflow.js';
export * from './workflow/blockerReport.js';
export * from './network/egressAllowlist.js';
export * from './network/egressProxy.js';
export * from './network/networkPolicy.js';
export * from './network/egressExecution.js';
export * from './workflow/autoMergePolicy.js';
export * from './services/autoMergeGate.js';
export * from './workflow/prTemplate.js';
export { executeWithRepositoryWorkflow } from './workflow/workflowExecution.js';
export * from './workflow/repositoryValidationResult.js';
export * from './workflow/reviewDigest.js';
export * from './workflow/reviewDigestMarkdown.js';
export { findAddedDependencies } from './workflow/reviewDependencies.js';
export { collectReviewDigest, collectReviewDigestChanges } from './workflow/reviewDigestCollect.js';
export { withRepositoryWorkflowSlot, releaseRepositoryWorkflowSlot, reconcileRepositoryWorkflowSlot, forgetRepositoryWorkflowWaiter, RepositoryWorkflowCapacityError, RepositoryWorkflowLeaseLostError } from './workflow/workflowConcurrency.js';
export * from './services/taskCancellation.js';
export * from './services/taskIntent.js';
export * from './services/taskPlanning/epicExecutionQueue.js';
export * from './services/taskPlanning/planPreflight.js';
export * from './services/taskPlanning/planPreflightLoad.js';
export * from './services/taskPlanning/planDependencyReadback.js';
export * from './services/taskPlanning/epicTrackingIssue.js';
export * from './services/taskPlanning/epicTrackingIssueClosure.js';
export * from './services/taskPlanning/planSpendCeiling.js';
export * from './services/planBaseBranch.js';
export * from './services/planBaseBranchLookup.js';
export { notifyPlanSpendCeilingPause, planSpendCeilingNotificationKey } from './services/taskPlanning/planSpendCeilingNotify.js';
export * from './services/agents/agentDefinitionStore.js';
export * from './services/agents/agentRunStore.js';
export * from './services/agents/agentRunReports.js';
export * from './services/agents/agentRunNovelty.js';
export * from './services/agents/agentRunProductivity.js';
export * from './services/agents/agentRunTrigger.js';
export * from './services/agents/agentRunCostGate.js';
export * from './config/tokenOutlierSettings.js';
export {
    recordTokenUsageSample, evaluateTokenOutlier, medianTokens, readTokenBaseline, countRecentTokenOutlierAlerts,
    loadTokenOutlierAutomationPause, describeTokenOutlierAlert, notifyTokenOutlier, formatTokenCount, TOKEN_SAMPLES_TABLE,
} from './utils/tokenOutlierAlert.js';
export type { TokenUsageSample, TokenBaselineKey, TokenOutlierEvaluation, TokenOutlierAlert, TokenOutlierDependencies, TokenOutlierResult, TokenOutlierPause, TokenOutlierNotificationOutcome } from './utils/tokenOutlierAlert.js';
export * from './services/agents/agentRunDeferredRetry.js';
export * from './services/agents/agentEventTriggerStore.js';
export * from './services/taskPlanning/epicQueueHumanMerge.js';
export * from './services/taskPlanning/epicQueueBlockedHead.js';
export * from './services/taskPlanning/epicQueueActions.js';
export { deliverEpicQueueBlockedEvents, blockedNotificationKey } from './services/taskPlanning/epicQueueBlockedNotify.js';
export { recordPendingEpicMergeHandoff, settleEpicMergeHandoff, epicMergeHandoffKey, type PendingEpicMergeHandoff, type EpicMergeHandoffRedis, type EpicMergeHandoffSettlement, type EpicMergeLanding } from './services/taskPlanning/epicMergeHandoff.js';
export {
    subscribePlanLanded, clearPlanLandedSubscribers, recordPlanLanding, recordEpicPullRequestLanding, recordNonEpicPlanLanding,
    planUsesEpic, type PlanLanding, type PlanLandedSubscriber,
} from './services/taskPlanning/planLanding.js';
export { reconcilePlanLandings, type LookupLandingPullRequest, type LandingPullRequest } from './services/taskPlanning/planLandingSweep.js';
export * from './services/taskPlanning/planPrerequisites.js';
export * from './services/taskPlanning/planWaitingStart.js';
export * from './services/taskPlanning/planStartAdmission.js';
export * from './services/taskPlanning/planStartRefusal.js';
export * from './services/taskPlanning/planDeferredGeneration.js';
export { getSafePlannerFailureMessage } from './services/planning/plannerFailureMessage.js';
export {
    recordEpicPRFinalizationWithRecovery, scheduleEpicFinalizationRetry, recordEpicFinalizationRetry, sweepEpicFinalizationRetries,
    epicFinalizationRetryField, EPIC_FINALIZATION_RETRY_KEY, EPIC_FINALIZATION_RETRY_SCRIPTS,
    type EpicFinalizationRetry, type EpicFinalizationRetryRedis, type EpicFinalizationRecoveryRecord,
} from './services/taskPlanning/epicFinalizationRetry.js';
export { epicPlanOnComplete, epicFinalizationResult, epicFinalizationNotification, epicFinalizationNotificationKey, recordEpicPRFinalization, type EpicPRFinalizationInput, type EpicPRFinalizationRecord, type EpicFinalizationWrite } from './services/taskPlanning/epicPRFinalization.js';
export * from './services/reviewScoreStore.js';
export * from './services/epicReviewContext.js';
export * from './services/planScopeBriefs.js';
// The one pull request status computation, its PR body block and its sync.
export * from './services/pullRequestStatus/index.js';
// Durable repository change-event journal (pull requests, epic queues, plan issues).
export * from './services/repositoryEventJournal.js';
// Plugin event subscriptions: the journal dispatcher and its delivery records.
export { PluginDispatcher, type PluginDispatcherOptions, type PluginDispatchPass } from './plugins/pluginDispatcher.js';
export { prunePluginDeliveries } from './plugins/pluginDeliveries.js';
export { PluginWebhookRunner, type PluginWebhookRunnerOptions } from './plugins/pluginWebhookRunner.js';
export { PluginWebhookReceiver, type PluginWebhookReceiverOptions, type PluginWebhookReply } from './plugins/pluginWebhookReceiver.js';
export { PLUGIN_WEBHOOK_ROUTE, pluginWebhookEndpoints, regeneratePluginWebhookKey, type PluginWebhookEndpoints } from './plugins/pluginWebhooks.js';
export {
    githubWritePermission, applicablePluginCommands, authorizeCommentPluginCommand, authorizePluginCommandWrite, candidatePluginCommandName, listPluginCommandHelp, matchPluginCommand, pluginCommandConflicts, pluginCommandExtensions, resolveCommentPluginCommand, resolvePluginCommand, setPluginCommandResolver, setPluginCommandWriteAuthorizer,
    pluginCommandWriteServers, sharedCommandChoiceMessage,
    type PluginCommandDelivery, type PluginCommandHelp, type PluginCommandRun, type PluginCommandResolution, type PluginCommandRequest, type PluginCommandResolver,
    type PluginCommandWriteGrant, type RepositoryWritePermission, type MatchedPluginCommand, type PendingPluginCommandWrite, type PluginCommandWriteAuthorizer,
} from './plugins/pluginCommands.js';
export {
    PLUGIN_COMMAND_WRITE_GRANT_TTL_MS, consumePluginCommandWriteGrant, createPluginCommandWriteGrant, readPluginCommandAccess, type PluginCommandAccess,
} from './plugins/pluginCommandSettings.js';
export {
    PluginCommandRunner, enqueueCommentPluginCommand, enqueuePluginCommandDelivery, pluginCommandDeliveryId, setPluginCommandEnqueuer,
    type PluginCommandContext, type PluginCommandEnqueuer, type PluginCommandRunnerOptions,
} from './plugins/pluginCommandDeliveries.js';
export { processIssueCommentCommand } from './webhook/issueCommentCommands.js';
export { settleDispatchedIssueCommand, type IssueCommandSettlement } from './plugins/issueCommandIntent.js';

// GitHub user profile cache: maps stored GitHub numeric user ids to the login
// and avatar an assignee is rendered with.
export * from './services/githubUserProfileService.js';
// Task assignment, mapped onto GitHub issue and pull request assignment.
export * from './services/taskAssignmentService.js';
export {
    TASK_ASSIGNMENT_FILTERS,
    MAX_TASK_ASSIGNMENT_FILTER_LOGINS,
    parseTaskAssignmentFilter,
    formatTaskAssignmentFilter,
    type TaskAssignmentFilter,
    type TaskAssignmentFilterMode,
    type TaskAssignmentFilterParseResult,
} from '@propr/shared';

export { GeneratedPayloadStorage, generatedPayloadStorage, GENERATED_PAYLOADS } from './storage/generatedPayloads.js';
export { generateManagedDependencies } from './storage/managedDependencies.js';
export {
    WorktreeDiskPressureError, isWorktreeDiskPressureError, worktreeDiskPressureDetails, worktreeDiskPressureLogFields,
    worktreeDiskPressureMeasurementOf, formatWorktreeDiskPressure, type WorktreeDiskPressureMeasurement,
} from './storage/lifecycle.js';

export * from './extensions/extensionProfileStore.js';
export { extensionResolutionEvent, type ExtensionResolutionEvent } from './extensions/extensionRunResolution.js';
export { explicitExtensionRunnerRefusal, type ExplicitExtensionItems, type ExplicitExtensionLibrary } from './extensions/extensionRunnerRefusal.js';
export { migrateExtensionProfilesToLibrary, ensureExtensionLibraryMigrated, extensionLibraryMigrationSettled, legacyAutomationExtensionsPending, type ExtensionLibraryMigrationReport } from './extensions/extensionLibraryMigration.js';

export { runningContainerMountSources, probeWorktreeReclamationDocker, worktreeDockerAuthorityRequired, worktreeMountSources, worktreeLivenessSources, remoteTaskLivenessSources } from './git/worktreeMounts.js';
export { resolveRepositoryWorktreeRoot } from './git/repositoryPaths.js';

export { validateAgentRunAdmissionPolicy, revalidateAgentRunAdmissionPolicy } from './agents/agentRunAdmissionPolicy.js';
export {
    readAgentRunAdmissionSnapshot, type AgentRunAdmissionSnapshot, type AgentAdmissionAgentReport, type AgentAdmissionRunnerReport, type AgentAdmissionTaskRef,
    type AgentAdmissionStateCounts, type AgentAdmissionWaitingCounts,
} from './agents/agentRunAdmissionSnapshot.js';
export type { AgentAdmissionConfigurationState, AgentAdmissionConfigurationStatus } from './agents/agentRunAdmissionConfigState.js';
export type { RepositoryWorkflowSlotUsage } from './workflow/workflowSlotUsage.js';
export {
    AgentCapacityError, AgentCapacityWaitTimeoutError, isAgentCapacityError, agentAliasHasCapacity, assertAgentAliasCapacity,
    agentCapacityPolicyConfigured, registerAgentCapacityWaiter, forgetAgentCapacityWaiter, wakeAgentCapacityWaiters, agentCapacityWaitersKey,
    configureAgentCapacityRedis, runWithAgentCapacityContext, reserveAgentCapacity, agentCapacityPins, agentAliasCeiling,
    type AgentCapacityReservation, type AgentCapacityJobContext,
} from './agents/agentCapacity.js';
export { AGENT_RUN_ALIAS_LIMITS_ENV, parseAgentRunAliasLimits, agentRunAliasLimitProblems } from './agents/agentRunAliasLimits.js';
export {
    AGENT_ADMISSION_MAX_NESTING_DEPTH, AGENT_ADMISSION_PARENT_ENV, AGENT_RUN_NESTED_LIMIT_ENV, DEFAULT_AGENT_RUN_NESTED_LIMIT, AgentAdmissionNestingError,
    AGENT_ADMISSION_PARENT_KEY_ENV, goalParentSigningKey, agentAdmissionChildIdentity, agentRunGrantParentScope, createGoalParentNonce, currentAgentAdmissionNesting, goalParentScope, parentExecutionMarker, parentScopeFromIssueBody, parentScopeFromCommentJob,
    runAsAgentAdmissionParent, runWithAgentAdmissionParent, type AgentAdmissionNesting,
} from './agents/agentRunNesting.js';
// Opt-in control-plane idle shutdown: detector, signal collectors, activity heartbeats and wake hints.
export * from './idle/index.js';

export { RepositoryRepairRequiredError } from './git/objectRecovery.js';

export {
    agentIntakePausedMessage, agentIntakeSkipMessage, publishAgentIntakeReadiness, readAgentIntakeBlocker,
    agentIntakeSkipBlocker, readAgentIntakeSkipBlocker, isCodingAgentCapabilityBlocker,
    skipAgentIntake, readAgentIntakeSkips, clearAgentIntakeIssueSkips,
    readDueDeferredIssueLabels, settleDeferredIssueLabel,
    type AgentIntakeBlocker, type AgentIntakeReadiness, type AgentIntakeSkip, type DeferredIssueLabelSource,
} from './intake/agentIntakeReadiness.js';

export { readTriggerApplicationEvidence } from './daemon/triggerApplicationEvidence.js';
export { withStagedLocalWorktreeStop, withStagedLocalHostOperation, type StagedLocalWorktreeStop } from './agents/runtime/stagedWorktreeLocalStop.js';
export { issueExecutionKnownStopped, observeIssueAgentInvocation, withIssueExecutionEvidence, type IssueExecutionEvidence } from './agents/runtime/issueExecutionEvidence.js';

export { durablePlanSelectors } from './services/taskPlanning/durablePlanSelectors.js';
export { prepareDurablePlan, publishDurablePlanPreparation, type DurablePlanPreparation } from './services/taskPlanning/durablePlanPreparation.js';

export { checkPlannerTextSources } from './services/planning/plannerTextSources.js';
export { PlannerTextSourceError } from './services/planning/planningErrors.js';

export { pollIssueUpdates, pollPublishedIssueUpdates, type PollIssueBoundary } from './webhook/pollIssueUpdates.js';
export { readIssueUpdates, orderIssueUpdates, resolveIssueUpdateOrder, isAuthorizedIssueUpdateComment, type IssueUpdateOrder, recordIssueUpdatePullRequest, directIssueUpdateToPullRequest, postIssueUpdateNotice, issueUpdateNoticeMarker, drainIssueUpdatesToPullRequest, retainIssueUpdateDrain, promoteIssueUpdatePublication, releaseIssueUpdateDrain, settleIssueUpdateRedirects, type IssueUpdate } from './webhook/issueUpdates.js';
export { sweepCleanBranchUpdates } from './webhook/cleanBranchUpdate.js';

export { captureDotMergeSnapshot, bindDotMergeCarrier, type DotMergeSnapshot } from './agents/dot/dotMergeSnapshot.js';

export { noteUsageCredentialChange, usageAccountConfigurationChanged } from './services/accountUsageCredentialIdentity.js';
export { changedUsageResults, withheldUsageRow } from './services/accountUsageReadGuard.js';
export { accountUsageViewRevision, usageSnapshotAccountScopes } from './services/accountUsageIdentity.js';

export { RoutedDotQueue } from './agents/dot/dotClaimRouting.js';
export { getDotWakeSettings, saveDotWakeSettings, startDotWakeDispatcher, type DotWakeSettings } from './agents/dot/dotWakeEmail.js';

export { dotWorkerRepositoryPattern, monitoredDotWorkerRepositories } from './agents/dot/dotWorkerRepositories.js';
export { assertCompatibleQueueLayout, checkApiQueueLayouts, checkRuntimeQueueLayout } from './queue/queueCompatibility.js';
export * from './services/syntheticReviewerPool.js';
