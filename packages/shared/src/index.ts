export { escapeLikePattern } from './sqlLikePattern.js';

/** Temporary release gate for the experimental dashboard AI activity strip; saved opt-ins remain intact. */
export const DASHBOARD_AI_ACTIVITY_AVAILABLE: boolean = false;

export { bundledModelCatalog, serializeModelCatalog, type CatalogModel, type ModelCatalog, type ModelCatalogManifest } from './modelCatalogFeed.js';
export * from './modelCatalogValidation.js';
export { isLegacyCatalogModel } from './modelCatalogLifecycle.js';

// Export all model definitions
export {
  type AgentType,
  type AgentDisplayInfo,
  AGENT_TYPES,
  LOCAL_AGENT_TYPES,
  type ModelInfo,
  CLAUDE_MODELS,
  CODEX_MODELS,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_RETAINED_MODELS,
  CLAUDE_RETAINED_MODELS,
  OPENCODE_MODELS,
  VIBE_MODELS,
  currentVibeModel,
  GROK_MODELS,
  PI_MODELS,
  DOT_MODELS,
  DOT_MODEL_ID,
  ALL_MODELS,
  AGENT_MODELS,
  AGENT_DISPLAY,
  AGENT_DISPLAY_ORDER,
  MODEL_INFO_MAP,
  MODEL_SHORT_NAMES,
  AGENT_DEFAULTS,
  typeBadgeColors,
} from './modelDefinitions.js';

export { formatGeminiModelVariant, formatModelName, getModelDisplayName, humanizeModelId } from './modelDisplay.js';

// Export event definitions for real-time updates
export {
  TASK_UPDATE,
  DRAFT_UPDATE,
  PLAN_STEP_UPDATE,
  INDEXING_UPDATE,
  TASK_LIVE_UPDATE,
  QUEUE_STATS_UPDATE,
  ACTIVITY_UPDATE,
  NOTIFICATION_UPDATE,
  USAGE_UPDATE,
  REDIS_CHANNELS,
  SHELL_ACTIVITY_DOMAINS,
  SHELL_ACTIVITY_CHANGES,
  isTerminalShellActivityChange,
  isShellActivityUpdatePayload,
  isShellNotificationUpdatePayload,
  isShellUsageUpdatePayload,
  type TaskUpdatePayload,
  type DraftUpdatePayload,
  type PlanStepUpdatePayload,
  type IndexingPhase,
  type IndexingUpdatePayload,
  type TaskLiveUpdatePayload,
  type LiveOutputPosition,
  type QueueStatsUpdatePayload,
  type ActivityDomain,
  type ActivityChange,
  type ActivityUpdatePayload,
  type NotificationChange,
  type NotificationUpdatePayload,
  type UsageUpdatePayload,
  type ConversationEvent,
  type TodoItem,
  type TokenUsageInfo,
  type QueueStatsData,
  type CommandMode,
  type EventPayload,
  type DraftStatus,
  type StepStatus,
  type DraftUpdateGenerationTrace,
} from './events.js';

// The general activity push surface. Exported from the barrel so the core
// publishers, the API broadcaster and the UI socket provider all compile
// against one definition of the wire format.
//
// The event names and the payload types this module shares with `events.ts`
// (`ACTIVITY_UPDATE`, `NOTIFICATION_UPDATE`, `USAGE_UPDATE` and their
// `*Payload`/`Activity*`/`Notification*` types) are exported from `events.js`
// above: the barrel can only own one meaning per name, and the shell surfaces'
// variants are the ones every existing consumer imports unqualified. The event
// names are the same string constants in both modules, so a producer publishing
// against either one addresses the same channel. A consumer that needs the
// envelope-shaped payloads imports them from `@propr/shared/dist/activityEvents.js`
// directly, as the socket service, the event publisher and the UI hooks do.
export {
  GOAL_UPDATE,
  ACTIVITY_DOMAINS,
  ACTIVITY_CHANGES,
  GOAL_ACTIVITY_STATES,
  NOTIFICATION_CHANGES,
  USAGE_SOURCES,
  isActivityTimestamp,
  isActivityUpdatePayload,
  isGoalUpdatePayload,
  isNotificationUpdatePayload,
  isTerminalActivityChange,
  isUsageUpdatePayload,
  type GoalActivityState,
  type GoalUpdatePayload,
  type GoalUpdateTriggerPayload,
  type UsageSource,
} from './activityEvents.js';

// Export usage configuration and metrics types
export {
  type UsageSnapshot,
  type UsageMetricRecord,
  type UsageMetrics,
} from './usageTypes.js';

export { DEMO_MODE_READ_ONLY_CODE, parseTruthyEnvValue } from './demoMode.js';

export { MIN_SESSION_SECRET_LENGTH, validateSessionSecret } from './sessionSecret.js';

export {
  canonicalProprHttpUrlOrigin,
  isProprLoopbackHostname,
  normalizeProprApiOrigin,
  PROPR_API_ORIGIN_PARITY_CASES,
  type NormalizeProprApiOriginOptions,
} from './apiOrigin.js';

export {
  DESKTOP_REVOCATION_BINDING_HEADER,
  DESKTOP_TOKEN_REVOCATION_ENDPOINT,
  DESKTOP_TOKEN_REVOCATION_SCHEMA,
  DESKTOP_TOKEN_REVOCATION_VERSION,
  DESKTOP_TOKEN_TERMINAL_CODES,
  type DesktopTokenTerminalCode,
  type DesktopTokenTerminalRevocation,
} from './desktopTokenRevocation.js';

export {
  INSTANCE_PERMISSIONS,
  parseBootstrapAdminUsernames,
  type AuthenticatedInstanceUser,
  type InstanceAuthorizationSource,
  type InstanceMember,
  type InstanceMemberSource,
  type InstanceMembersResponse,
  type InstancePermission,
  type InstanceRole,
  type InstanceRoleAuditEntry,
} from './instanceAuthorization.js';

export {
  type InstanceCatalogAgent,
  type InstanceCatalogRepository,
  type InstanceCatalogResponse,
} from './instanceCatalog.js';

export {
  SYNTHETIC_SELECTION_STRATEGIES,
  syntheticUsageLimitsSchema,
  syntheticModelMemberSchema,
  syntheticModelConfigSchema,
  syntheticAgentConfigSchema,
  syntheticAgentConfigsSchema,
  parseSyntheticAgentConfigs,
  validateSyntheticAgentReferences,
  validateExecutableSyntheticDefault,
  findSyntheticReferencesToDirectAgent,
  type SyntheticSelectionStrategy,
  type SyntheticUsageLimits,
  type SyntheticModelMember,
  type SyntheticModelConfig,
  type SyntheticAgentConfig,
  type SyntheticDirectAgentReference,
  type SyntheticReferenceValidationResult,
} from './syntheticAgents.js';

// Export agent configuration output redaction
export {
  REDACTED_AGENT_ENV_VALUE,
  redactAgentConfigSecrets,
  redactAgentConfigsSecrets,
  restoreRedactedAgentEnvVars,
} from './agentConfigRedaction.js';

// Export user whitelist helpers
export {
  getGithubUserWhitelist,
  isGithubUserWhitelisted,
} from './userWhitelist.js';

// Export relay URL validation
export { validateRelayUrl } from './validateRelayUrl.js';

// Export the hosted propr-routing service default URLs (one source of truth for
// the webhook.propr.dev host shared by the CLI, the daemon dialer, and the
// boot/check prerequisite validators)
export {
  DEFAULT_PROPR_ROUTING_URL,
  DEFAULT_PROPR_GH_RELAY_URL,
  DEFAULT_PROPR_GH_DEVICE_CLIENT_ID,
  DEFAULT_LOCAL_API_PORT,
  DEFAULT_LOCAL_API_BINDING,
  DEFAULT_LOCAL_API_BASE_URL,
  DEFAULT_LOCAL_API_OAUTH_CALLBACK_URL,
  DEFAULT_PROPR_UI_ORIGIN,
  DESKTOP_RENDERER_ORIGIN,
  DESKTOP_TRANSPORT_SCOPE_HEADER,
  DESKTOP_TRANSPORT_SCOPE_QUERY,
  PROPR_UI_PROXY_SUFFIX,
  PROPR_UI_PROXY_LABEL_PREFIX,
  MAX_PROPR_API_BASE_URL_LENGTH,
  DEFAULT_CLOUDFLARED_IMAGE,
  proprInstanceProxyUrl,
  canonicalProprProxySelector,
  canonicalProprProxyUrl,
  isValidProprInstanceId,
  parseProprConnectEndpoint,
  isCanonicalProprConnectHostname,
  isProprConnectReservedHostAttempt,
  type ProprConnectEndpoint,
  isProprProxyUrl,
  proprTunnelEndpoints,
} from './proprServiceUrls.js';

export {
  normalizeDesktopPairingApprovalUrl,
  type DesktopPairingApprovalUrlInput,
} from './desktopPairing.js';

export {
  PROPR_CONNECT_DISCOVERY_SCHEMA_VERSION,
  PROPR_CONNECT_DISCOVERY_MAX_BYTES,
  PUBLIC_INSTANCE_IDENTITY_SCHEMA_VERSION,
  PUBLIC_INSTANCE_IDENTITY_FILENAME,
  isPublicInstanceIdentity,
  parseProprDesktopDiscovery,
  parseProprDesktopDiscoveryJson,
  parsePublicInstanceIdentityDocument,
  type PublicInstanceIdentityDocument,
  type ProprDesktopDiscovery,
} from './connectDiscovery.js';

// Export routing URL validation (shared by intake prerequisites and the daemon
// routing service so the boot/CLI checks and the dialer agree on one policy)
export { validateRoutingUrl } from './validateRoutingUrl.js';

// Export GitHub auth mode inference (shared by backend boot and `propr check`)
export {
  type GithubAuthMode,
  type GithubAuthModeEnv,
  type GithubAuthModeResult,
  resolveGithubAuthMode,
} from './githubAuthMode.js';

// Export GitHub event intake mode resolution (auth mode and event delivery
// mode evolve independently; replaces the legacy ENABLE_GITHUB_WEBHOOKS boolean)
export {
  type GithubEventIntakeMode,
  type GithubEventIntakeModeEnv,
  type GithubEventIntakeModeResult,
  GITHUB_EVENT_INTAKE_MODES,
  DEFAULT_GITHUB_EVENT_INTAKE_MODE,
  resolveGithubEventIntakeMode,
} from './githubEventIntakeMode.js';

// Export mode-specific GitHub intake prerequisite validation (shared by backend
// boot and `propr check` so the two agree on what each intake mode requires)
export {
  type IntakeModePrerequisitesEnv,
  type IntakeModePrerequisitesResult,
  validateIntakeModePrerequisites,
} from './intakeModePrerequisites.js';

// Export shared Redis status keys (one source of truth for cross-process status
// keys so the daemon publisher, API status route, and CLI cannot drift)
export { ROUTING_STATUS_REDIS_KEY, spritePoolKey, spritePoolStatus, type SpritePoolStatus } from './statusKeys.js';

// Export the timestamp contract used at every account-status trust boundary.
export { isAccountStatusTimestamp } from './accountStatusTimestamp.js';

export {
  PROPR_VERSION,
  PROPR_API_COMPATIBILITY,
  PROPR_UI_COMPATIBILITY,
  PROPR_UI_SUPPORTED_API_COMPATIBILITY,
  getProprCompatibilityMetadata,
  evaluateProprApiCompatibility,
  type ProprCompatibilityMetadata,
  type ProprDesktopAuthenticationCapabilities,
  type ProprApiCompatibilityInput,
  type ProprApiCompatibilityResult,
} from './proprCompatibility.js';

export {
  shortHash,
  buildDynamicLlmLabel,
  buildAgentModelLlmLabel,
  MAX_GITHUB_LABEL_LENGTH,
} from './labelUtils.js';

// Export the default review guidance (the overridable part of the /review prompt)
export { ADDRESSED_FINDINGS_REVIEW_GUIDANCE, DECLINED_FINDINGS_REVIEW_GUIDANCE, DEFAULT_REVIEW_GUIDANCE, EPIC_INTEGRATION_REVIEW_GUIDANCE, OUT_OF_SCOPE_DECLINES_REVIEW_GUIDANCE, SCOPE_EXCLUSIONS_REVIEW_GUIDANCE } from './reviewPrompt.js';

export {
  REVIEW_REPOSITORY_ACCESS_MODES,
  DEFAULT_REVIEW_REPOSITORY_ACCESS,
  isValidReviewRepositoryAccess,
  normalizeReviewRepositoryAccess,
  type ReviewRepositoryAccessMode,
} from './reviewRepositoryAccess.js';

export {
  REVIEW_CONTEXT_BUDGET_PERCENT_MIN,
  REVIEW_CONTEXT_BUDGET_PERCENT_MAX,
  REVIEW_CONTEXT_BUDGET_PERCENT_STEP,
  DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT,
  REVIEW_CONTEXT_BUDGET_PERCENT_OPTIONS,
  REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MIN,
  REVIEW_LEGACY_MAX_CONTEXT_TOKENS_MAX,
  REVIEW_OUTPUT_TOKEN_RESERVE,
  REVIEW_FALLBACK_CONTEXT_WINDOW,
  isValidReviewContextBudgetPercent,
  normalizeReviewContextBudgetPercent,
  isValidLegacyReviewMaxContextTokens,
  normalizeLegacyReviewMaxContextTokens,
  resolveReviewInputCapacity,
  resolveReviewInputCeiling,
  type ReviewCapacitySource,
  type ReviewTokenizerProfile,
  type ReviewRouteDescriptor,
  type ReviewInputCapacity,
  type ReviewInputCeiling,
  type ReviewInputCeilingLimit,
} from './reviewContextBudget.js';

// One identifier grammar for /fix selections, shared by the worker's comment
// parser and the MCP tool's array validator so the two cannot drift.
export * from './reviewFeedbackIds.js';
export * from './agentMarkerLines.js';
export * from './declinedFindings.js';
export * from './validatedFindings.js';
export * from './scopeExclusions.js';

// Export the owner/repo slug parser shared by the CLI and API
export { parseProjectSlug } from './projectSlug.js';

export { normalizeWorkEvidenceCommentIds } from './workEvidence.js';

// Export the task lifecycle vocabulary shared by the API and CLI. This keeps
// active-task workflows aligned with the states returned by the server.
export {
  TASK_LIFECYCLE_STATES,
  ACTIVE_TASK_LIFECYCLE_STATES,
  formatTaskTerminalReason,
  type TaskLifecycleState,
} from './taskLifecycle.js';
export { isReviewProcessorReceipt, reviewProcessorReceipt } from './reviewProcessorReceipt.js';
export {
  RUN_COST_CAP_SOURCE_LABELS,
  MAX_RUN_COST_CAP_USD,
  formatUsd,
  taskTerminalReasonForAgentTermination,
  type RunCostCapSource,
} from './runCostCap.js';

export {
  buildIssueTaskId,
  isLegacyProviderTaskId,
  sanitizeTaskIdComponent,
  MAX_TASK_ID_LENGTH,
  TASK_ID_PATTERN,
  type IssueTaskIdParts,
} from './taskIdentifiers.js';

export {
  PI_PROVIDERS,
  getPiProviderApiKeyEnv,
  getPiProviderInfo,
  isPiKeyOnlyProvider,
  type PiProviderInfo,
} from './piProviders.js';

export {
  clearDiscoveredModelInfo,
  formatPiTokenCount,
  getDiscoveredModelInfo,
  parsePiListModelsOutput,
  parsePiTokenCount,
  piDiscoveredModelId,
  registerDiscoveredModelInfo,
  type PiDiscoveredModel,
} from './piModelDiscovery.js';

export {
  describePiAuthStoreRefusal,
  interpretPiAuthCheckResult,
  parsePiAuthCheckResult,
  parsePiAuthStoreRefusal,
  piAuthStoreRefusalReason,
  type PiAuthCheckResult,
  type PiAuthCheckStatus,
  type PiAuthStoreRefusal,
} from './piAuthStore.js';

export {
  AGENT_LOGIN_DESCRIPTORS,
  LOGINABLE_AGENT_TYPES,
  MANAGED_AGENT_CREDENTIALS_PREFIX,
  OPENCODE_LOGIN_COMPACT_ENV,
  buildAgentLoginCommand,
  getAgentLoginDescriptor,
  getPiLoginProviders,
  isValidAgentLoginProvider,
  normalizePiModelId,
  resolveAgentLoginOptions,
  getManagedAgentConfigPath,
  getManagedAgentConfigRelativePath,
  isAgentLoginSupported,
  isManagedAgentConfigPath,
  type AgentLoginDescriptor,
  type AgentLoginOptions,
  type LoginableAgentType,
} from './agentLogin.js';
export { claudeCodeConnectorEnvironment, CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS } from './claudeCodeConnectors.js';

export {
  PASTED_AGENT_CREDENTIALS,
  getPastedAgentCredentialDefinition,
  pastedAgentCredentialDefinitions,
  supportsPastedAgentCredentials,
  type AgentCredentialStatusResponse,
  type PastedAgentCredentialDefinition,
  type PastedAgentCredentialKind,
  type PastedAgentCredentialStatus,
} from './agentCredentials.js';

export {
  REASONING_LEVELS,
  CODEX_REASONING_LEVELS,
  CLAUDE_REASONING_LEVELS,
  PI_REASONING_LEVELS,
  getReasoningLevelsForAgentType,
  isReasoningLevelSupportedByAgentType,
  isReasoningLevel,
  normalizeModelReasoningLevel,
  isReasoningLevelLabel,
  parseReasoningLevelFromLabels,
  type ReasoningLevel,
  type ModelReasoningLevel,
  type ReasoningLevelLabel,
} from './reasoningLevels.js';

// Export the durable notification contract shared by backend and UI clients.
export {
  NOTIFICATION_KINDS,
  NOTIFICATION_SEVERITIES,
  NOTIFICATION_EVENT_ACTIONS,
  NOTIFICATION_ACTION_TYPES,
  MAX_CANONICAL_TIMESTAMP_EPOCH_MS,
  WEB_PUSH_ENDPOINT_HOSTS,
  WEB_PUSH_ENDPOINT_HOST_SUFFIXES,
  NOTIFICATION_PAYLOAD_LIMITS,
  DEFAULT_NOTIFICATION_PREFERENCE_CHANNELS,
  DEFAULT_NOTIFICATION_QUIET_HOURS,
  PUSH_DELIVERY_STATUSES,
  PUSH_DELIVERY_ATTEMPT_STATUSES,
  NOTIFICATION_SOURCE_ACTIVITY_TYPES,
  NOTIFICATION_SOURCE_ACTIVITY_STATUSES,
  normalizeISO8601Timestamp,
  parseISO8601Timestamp,
  parseNotificationTarget,
  parseNotificationAction,
  parseNotificationEventActions,
  parseNotificationEvent,
  parseNotification,
  isNotificationPreviewEligible,
  parseNotificationUserState,
  parseNotificationPreferenceChannels,
  parseNotificationPreference,
  parseNotificationPreferences,
  parseIanaTimezone,
  parseQuietHour,
  parseNotificationQuietHours,
  parseNotificationPreferencesUpdate,
  parsePushSubscriptionEndpoint,
  parsePushSubscriptionInput,
  parsePushSubscription,
  parsePushDeliveryJob,
  parsePushDeliveryAttempt,
  parseNotificationSourceActivity,
  parseNotificationListResponse,
  parseNotificationUnreadCountResponse,
  parseNotificationStateResponse,
  parseNotificationPreferencesResponse,
  parseNotificationCapabilitiesResponse,
  parsePushSubscriptionEnrollmentResponse,
  parsePushSubscriptionsResponse,
  iso8601TimestampSchema,
  notificationTargetSchema,
  notificationActionSchema,
  notificationEventActionsSchema,
  notificationEventSchema,
  notificationSchema,
  notificationUserStateSchema,
  notificationPreferenceChannelsSchema,
  notificationPreferenceSchema,
  notificationPreferencesSchema,
  notificationQuietHoursSchema,
  notificationPreferencesUpdateSchema,
  pushSubscriptionInputSchema,
  pushSubscriptionSchema,
  pushDeliveryJobSchema,
  pushDeliveryAttemptSchema,
  notificationSourceActivitySchema,
  notificationListResponseSchema,
  notificationUnreadCountResponseSchema,
  notificationStateResponseSchema,
  notificationPreferencesResponseSchema,
  notificationCapabilitiesResponseSchema,
  pushSubscriptionEnrollmentResponseSchema,
  pushSubscriptionsResponseSchema,
  type ISO8601Timestamp,
  type Iso8601Timestamp,
  type JsonPrimitive,
  type JsonValue,
  type JsonObject,
  type NotificationKind,
  type NotificationSeverity,
  type NotificationEventAction,
  type PlanNotificationTarget,
  type TaskNotificationTarget,
  type ReviewNotificationTarget,
  type PullRequestNotificationTarget,
  type IndexingNotificationTarget,
  type SystemFailureNotificationTarget,
  type NotificationTarget,
  type NotificationTargetFor,
  type NotificationActionType,
  type NavigateNotificationAction,
  type ExternalLinkNotificationAction,
  type NotificationAction,
  type NotificationEvent,
  type NotificationUserState,
  type Notification,
  type NotificationPreferenceChannels,
  type NotificationPreference,
  type NotificationPreferences,
  type NotificationQuietHours,
  type NotificationPreferencePatch,
  type NotificationPreferencesPatch,
  type NotificationPreferencesUpdate,
  type PushSubscriptionKeys,
  type PushSubscriptionInput,
  type PushSubscriptionValidationOptions,
  type WebPushSubscription,
  type PushSubscription,
  type PushDeliveryJobStatus,
  type PushDeliveryStatus,
  type PendingPushDeliveryJob,
  type ProcessingPushDeliveryJob,
  type RetryablePushDeliveryJob,
  type TerminalPushDeliveryJob,
  type PushDeliveryJob,
  type PushDeliveryAttemptStatus,
  type DeliveredPushDeliveryAttempt,
  type RetryablePushDeliveryAttempt,
  type FailedPushDeliveryAttempt,
  type PushDeliveryAttempt,
  type NotificationSourceActivityType,
  type NotificationSourceActivityStatus,
  type TaskNotificationSourceActivity,
  type IndexingNotificationSourceActivity,
  type NotificationSourceActivity,
  type NotificationListResponse,
  type NotificationUnreadCountResponse,
  type NotificationStateResponse,
  type NotificationPreferencesResponse,
  type NotificationPushCapability,
  type NotificationCapabilitiesResponse,
  type PushSubscriptionEnrollmentResponse,
  type PushSubscriptionsResponse,
  type RuntimeSchema,
} from './notifications.js';

// Keep voice briefing contracts shared so API and browser validation cannot drift.
export {
  VOICE_BRIEFING_SCOPES,
  VOICE_BRIEFING_ITEM_KINDS,
  VOICE_BRIEFING_ACTIONS,
  VOICE_BRIEFING_MAX_ITEMS,
  parseVoiceBriefingScope,
  parseVoiceBriefingItem,
  parseVoiceBriefingResponse,
  parseVoiceCapabilitiesResponse,
  voiceBriefingResponseSchema,
  voiceCapabilitiesResponseSchema,
  type VoiceBriefingScope,
  type VoiceBriefingItemKind,
  type VoiceBriefingAction,
  type VoiceBriefingItem,
  type VoiceBriefingCounts,
  type VoiceBriefingResponse,
  type VoiceCapabilitiesResponse,
  type RuntimeVoiceSchema,
} from './voice.js';

export * from './visualPreviewCapacity.js';
export * from './previewStorage/v1.js';

export * from './publishedVisualPreviews.js';

// Export the Agent Tank integration mode vocabulary shared by core, the API,
// the CLI and the UI so the three states cannot drift between surfaces.
export {
  AGENT_TANK_LEGACY_BACKEND_MESSAGE,
  AGENT_TANK_MODES,
  AGENT_TANK_ORIGIN_ERROR,
  AGENT_TANK_ORIGIN_MAX_LENGTH,
  DEFAULT_AGENT_TANK_MODE,
  agentTankModeFromLegacyEnabled,
  agentTankWindowKey,
  parseAgentTankResetCountdown,
  type AgentTankAccountState,
  type AgentTankUsageWindow,
  buildAgentTankSettingsRequest,
  isAgentTankMode,
  isAgentTankOrigin,
  normalizeAgentTankMode,
  supportsAgentTankModes,
  type AgentTankMode,
} from './agentTank.js';
export * from './agentTankHistory.js';

export * from './usageTips.js';
export * from './taskReplacement.js';
export * from './notificationLinks.js';

export * from './githubAppManifest.js';
export * from './githubActor.js';
export * from './analyticsTimeframe.js';

// Browser-safe checkpoint parsing shared by goal workers and readable timelines.
export * from './goalCheckpoints.js';
export * from './goalCreation.js';

export { ANTIGRAVITY_COMPATIBILITY_ROUTES, ANTIGRAVITY_COMPATIBILITY_ALIASES, getAntigravityCompatibilityRoute, getModelInfoWithAntigravityCompatibility, antigravitySupportedModel, agentSupportsSavedModel, currentAntigravityModel } from './antigravityCompatibility.js';
export { ANTIGRAVITY_FILE_TOKEN_ENV, ANTIGRAVITY_FILE_TOKEN_SIGN_IN_COMMAND, ANTIGRAVITY_TOKEN_FILE, ANTIGRAVITY_KEYRING_MARKER_FILE, ANTIGRAVITY_KEYRING_LOGIN_GUIDANCE, ANTIGRAVITY_EXISTING_LOGIN_HINT, ANTIGRAVITY_MANAGED_LOGIN_HINT, antigravityMissingLoginReason, isAntigravityMissingLoginOutput, antigravityLoginFailureReason, type AntigravityMissingLoginOptions } from './antigravityKeyringLogin.js';
export { OPENCODE_RETIRED_MODEL_ROUTES, OPENCODE_RETIRED_MODEL_ALIASES, currentOpenCodeModel, retiredOpenCodeModelLabel } from './openCodeCompatibility.js';
export { PI_RETIRED_MODEL_ROUTES, PI_RETIRED_MODEL_ALIASES, currentPiModel } from './piCompatibility.js';
export { claude56MinimumVersion, configuredClaudeCliVersion, meetsClaudeCliMinimum, claudeModelRetirement, claudeRetainedModelForLabel, currentClaudeModel, isClaudeModelRetired } from './claudeCompatibility.js';
export * from './goalBlockers.js';
export * from './goalWait.js';

// Word-boundary truncation for titles that must fit a fixed length.
export * from './text.js';

// Repository pull request templates (.propr/pr-template.md), parsed identically by workers and the CLI.
export * from './prTemplate.js';
export * from './changedFileKinds.js';
// Commit subjects for ProPR commits: short imperative line, inferred type, ProPR-Agent trailer.
export * from './commitSubject.js';
export * from './proprRuntimePaths.js';

// Agents: definition/run contract and the UTC cron evaluator shared by the
// API, MCP, CLI, UI, worker and scheduler.
export * from './agentRuntimeCapabilities.js';
export * from './agentRunners.js';
export * from './remoteRunners.js';
export * from './agentExecutionCapabilities.js';
export * from './automationDefinitions.js';
export * from './automationTemplates.js';
export * from './automationRunProductivity.js';
export * from './automationReportPreview.js';
// Deprecated names remain available to existing clients.
export * from './agentDefinitions.js';
export * from './cronSchedule.js';

// Assignment: the attributed-user shape and the assignee filter parser shared
// by the API, CLI, MCP and UI.
export * from './assignment.js';

export * from './instanceStorage.js';
export * from './fleetData.js';

export * from './extensionProfiles.js';
export * from './extensionLibrary.js';
export * from './extensionPackages.js';
export * from './extensionOAuth.js';
export * from './commands.js';
export * from './plugins.js';
export * from './pluginInstallations.js';
export * from './pluginSdk.js';
export * from './discordPluginCommands.js';
export * from './pluginRunnerProviders.js';
export * from './runnerStatus.js';
export * from './pluginDeliveries.js';
export * from './pluginContract.js';

export { sqliteTimestampMs } from './sqliteTimestamp.js';
export { AGENT_FAILURE_LINE_MAX_CHARS, agentFailureLine } from './agentFailureLine.js';
export { CLAUDE_LOGIN_EXPIRED_FAILURE_SENTENCE, isClaudeLoginExpiredFailure } from './claudeLoginExpiry.js';
export { UNFINISHED_NO_CHANGE_HEADLINE, UNFINISHED_RUN_HEADLINE, committedFilesList, isUnfinishedRun, unfinishedRunWarning } from './unfinishedRun.js';
export * from './planItemGraph.js';
export {
  TOKEN_OUTLIER_MIN_HISTORY,
  TOKEN_OUTLIER_SETTING_DEFINITIONS,
  TOKEN_OUTLIER_SETTING_NAMES,
  DEFAULT_TOKEN_OUTLIER_SETTINGS,
  isTokenOutlierSettingName,
  describeTokenOutlierSettingRange,
  parseTokenOutlierSetting,
  type TokenOutlierSettingDefinition,
  type TokenOutlierSettingName,
  type TokenOutlierSettings,
} from './tokenOutlierSettings.js';
export * from './acceptanceCriteria.js';
export * from './agentSummary.js';
export * from './prTitleStatusSlot.js';

// The durable repository change-event journal: domains, event types and payloads.
export * from './repositoryEvents.js';
export * from './epicOnComplete.js';
export * from './ultrafixCycle.js';
export * from './ultrafixInstructions.js';
export * from './proprReviewCheck.js';
export * from './ultrafixValidation.js';
export * from './ultrafixReviewPanel.js';
// Reading and waiting on the repository change-event journal: cursor codec, limits and errors.
export * from './repositoryEventWait.js';
// Opt-in control-plane idle shutdown: settings, Redis keys and wake hint shapes.
export * from './idleShutdown.js';
export * from './flyLaunch.js';
export * from './proprRelease.js';
// GitHub OAuth device flow (public client ID only): code request and token poll steps.
export * from './githubDeviceFlow.js';
export { DEFAULT_SPRITE_TASK_POOL_SIZE, DEFAULT_SPRITE_TOKEN_CAP, spriteCapacityConfig, spriteTaskPoolSizeKey } from './spriteCapacity.js';
export { resolveWorkerConcurrency } from './workerConcurrency.js';
export {
  AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_SETTING,
  DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
  AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MIN,
  AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS_MAX,
  parseAutoResolveMergeConflictsMaxAttempts,
  isAutoResolveMergeConflictsMaxAttempts,
} from './mergeConflictSettings.js';

// The agent run Docker renderer and the `propr runner` protocol, shared by core and the CLI.
export * from './agentRunDocker.js';
export * from './tarArchive.js';
export * from './computeUsageParsers.js';
export * from './runnerProtocol.js';
export * from './runnerTransport.js';
export * from './proprChannel.js';

export type { GitHubTokenScope, RecordedGitHubTokenScope } from './gitHubTokenScope.js';
export { normalizeEpicSubPrCoverage } from './epicReviewCoverage.js';
export * from './ultrafixRoles.js';

export { DEFAULT_BRANCH_SELECTOR, matchesMonitoredBranch, selectMonitoredBranch, trimGitBranchInput } from './monitoredBranch.js';

export {
    DOT_AGENT_PROMPT_MAX_BYTES, DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES,
    type DotPlanFile, type DotPlanOutputPayload,
    DOT_PREVIEW_PNG_MAX_BYTES, DOT_PREVIEW_PNG_MAX_BASE64_LENGTH, type DotPreviewImage,
    DOT_AGENT_MERGE_MAX_BYTES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES,
    type DotMergeFile, type DotMergeOutputPayload,
    DOT_REVIEW_EFFORTS, DOT_REVIEW_MODEL_ID_MAX_LENGTH, DOT_REVIEW_MODEL_ID_PATTERN, readDotReviewExecution,
    type DotReviewExecution, type DotReviewEffort,
    DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS, DOT_REVIEW_CLAIM_WINDOW_MS, DOT_REVIEW_UNCLAIMED_MESSAGE,
} from './dotAgentProtocol.js';
export { DOT_AUTOMATION_REFUSAL, DOT_PLAYGROUND_REFUSAL, syntheticModelMayRouteToDot } from './dotInvocationCapabilities.js';

export {
    DOT_SUBAGENT_MODELS, DOT_SUBAGENT_REASONING_EFFORTS, getDotSubagentReasoningEfforts,
    isDotSubagentModelId, normalizeDotSubagentDefaults,
    type DotSubagentDefaults, type DotSubagentModel, type DotSubagentReasoningEffort,
} from './dotSubagentDefaults.js';

export * from './pluginDestinationLimits.js';
export * from './pluginWebhookDestinations.js';
export * from './pluginChatWebhookDestinations.js';
export * from './slackPluginSetup.js';

export * from './providerAccountGroups.js';

export { githubTaskNavigation, githubTaskNavigationBlock, withGithubTaskBadge } from './githubCommentBadges.js';

export type { HostedLiteBalanceView, HostedLiteCreditView } from './hostedLiteBalance.js';

export * from "./ordinaryIssueQueue.js";
