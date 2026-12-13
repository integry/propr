/**
 * CLI API Module
 *
 * Exports the API client and related types for communicating
 * with the ProPR backend REST API.
 */

export {
  ApiClient,
  createApiClient,
  createApiClientWithConfig,
} from "./client.js";

export {
  ApiError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  BadRequestError,
  InternalServerError,
  NetworkError,
  TimeoutError,
  RequestCancelledError,
  InvalidApiResponseError,
  INVALID_API_RESPONSE_MESSAGE,
  createApiError,
} from "./errors.js";

export type {
  HttpMethod,
  RequestOptions,
  ApiClientOptions,
  ApiErrorCode,
  ApiErrorResponse,
  ApiResponse,
} from "./types.js";

export {
  applyAgentRuntimePackages,
  getAgentRuntimePackages,
  updateAgentRuntimePackages,
  verifyAgentRuntimePackages,
} from './agentRuntime.js';

export {
  followupHandoffPath,
  getFollowupHandoff,
  listFollowupHandoffs,
  releaseFollowupHandoff,
  resumeFollowupHandoff,
} from './followupHandoffs.js';
export type {
  FollowupHandoffListResponse,
  FollowupHandoffRecoverySummary,
  FollowupHandoffReleaseResponse,
  FollowupHandoffResumeResponse,
  FollowupHandoffStatus,
} from './followupHandoffs.js';

export {
  getVisualPreviewAuthStatus,
  saveVisualPreviewUploadToken,
} from './visualPreviewAuth.js';
export type { VisualPreviewAuthStatus } from './visualPreviewAuth.js';
export type {
  AgentRuntimeBuildStatus,
  AgentRuntimeImageVerification,
  AgentRuntimePackageCheck,
  AgentRuntimePackageState,
  AgentRuntimePackageVerificationResult,
  AgentRuntimeVerificationIssue,
  AgentRuntimeVerificationStatus,
} from './agentRuntime.js';

// Plan Management API
export {
  listPlans,
  createPlan,
  getPlan,
  deletePlan,
  abortPlan,
  listPlanIssues,
  generatePlan,
  finalizePlan,
} from "./plans.js";

export type {
  PlanStatus,
  PlanIssueSummary,
  PlanSummary,
  PlanContextConfig,
  PlanAttachment,
  PlanChatMessage,
  Plan,
  PlanSpend,
  PlanIssueSpend,
  ListPlansResponse,
  ListPlansOptions,
  CreatePlanOptions,
  AbortPlanResponse,
  PlanIssue,
  GeneratePlanOptions,
  FinalizePlanResponse,
} from "./plans.js";

// Implementation API
export {
  implementIssue,
  getTaskStatus,
} from "./implement.js";

export type {
  AgentModelPair,
  ImplementIssueOptions,
  ImplementIssueResponse,
  TaskState,
  TokenUsage,
  TaskHistoryMetadata,
  TaskHistoryEntry,
  TaskInfo,
  TaskStatusResponse,
  TaskStatus,
  TaskBudget,
  TaskPushFailure,
} from "./implement.js";

// Tasks API
export {
  listTasks,
  stopTask,
  deleteTask,
  followupTask,
  importTasks,
  getRevertPreview,
  revertTask,
} from "./tasks.js";

export type {
  TaskSummary,
  ListTasksResponse,
  ListTasksOptions,
  StopTaskResponse,
  FollowupTaskResponse,
  ImportTasksResponse,
  RevertPreviewCommit,
  RevertPreviewResponse,
  RevertTaskResponse,
} from "./tasks.js";

// Repository Configuration API
export {
  getRepos,
  addRepo,
  updateRepo,
  removeRepo,
  triggerIndexing,
  getIndexingStatus,
  reposApi,
} from "./repos.js";

export type {
  MonitoredRepo,
  VisualPreviewSettings,
  GetReposResponse,
  AddRepoOptions,
  UpdateRepoOptions,
  RepoConfigResponse,
  RepositoryIndexingProgress,
  RepositoryIndexingStatus,
  TriggerIndexingResponse,
  GetIndexingStatusResponse,
} from "./repos.js";

// Agents Configuration API
export {
  listAgents,
  addAgent,
  deleteAgent,
} from "./agents.js";

export type {
  AgentType,
  AgentConfig,
  GetAgentsResponse,
  AddAgentOptions,
  SaveAgentsResponse,
} from "./agents.js";

// Synthetic agent pools configuration API
export {
  listSyntheticAgents,
  saveSyntheticAgents,
  deleteSyntheticAgent,
} from "./syntheticPools.js";

export type {
  SyntheticAgentsResponse,
  SaveSyntheticAgentsResponse,
} from "./syntheticPools.js";

// System Settings API
export {
  getSettings,
  updateSettings,
  updateSetting,
  getConfigValue,
  updateConfigValue,
  triggerSummarizationReindexAll,
  isValidSettingKey,
  parseSettingValue,
  parseStringList,
  settingsApi,
  VALID_SETTING_KEYS,
  NAMED_CONFIG_ENDPOINTS,
} from "./settings.js";

export type {
  SystemSettings,
  GetSettingsResponse,
  UpdateSettingsOptions,
  UpdateSettingsResponse,
  NamedConfigEndpoint,
  NamedConfigValueByEndpoint,
  ReindexAllResponse,
  SettingKey,
} from "./settings.js";

// LLM Logs API
export {
  listLlmLogs,
} from "./logs.js";

export type {
  LlmLogEntry,
  LlmLogsPagination,
  ListLlmLogsResponse,
  ListLlmLogsOptions,
} from "./logs.js";

// Repository To-Dos API
export {
  listTodos,
  getTodo,
  createTodo,
  updateTodo,
  deleteTodo,
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  reorderTodos,
  reorderCategories,
} from "./todos.js";

export type {
  RepoTodo,
  RepoTodoCategory,
  ListTodosResponse,
  ListCategoriesResponse,
  BatchReorderItem,
} from "./todos.js";

// System Status API
export {
  getSystemStatus,
  getQueueStats,
} from "./system.js";

export type {
  SystemStatus,
  SystemStatusRunner,
  RoutingState,
  QueueStats,
} from "./system.js";

// Stats API
export { getReviewScoreSummary, getCostExport, getCostExportCsv, COST_GROUP_KEYS } from "./stats.js";
export type { ReviewScoreSummary, ReviewScoreModelSummary, ReviewScoreEffortSummary, ReviewScoreQuery, MeanFigure, CostExport, CostExportQuery, CostFigures, CostGroupKey, CostRow, RunnerCostRow } from "./stats.js";
export { getPullRequestReadiness } from "./pullRequests.js";
export { listRepositoryEvents, waitRepositoryEvents } from "./repositoryEvents.js";
export type { RepositoryEventQuery, RepositoryEventListResult, RepositoryEventWaitResult, RepositoryEventView } from "./repositoryEvents.js";
export type { PullRequestReadiness, PullRequestReadinessGate, ReadinessGateStatus } from "./pullRequests.js";

// Goals API
export {
  GOAL_LAUNCH_STRATEGIES,
  GOAL_LIST_STATES,
  GOAL_MUTATION_ATTEMPTS,
  IDEMPOTENCY_KEY_PATTERN,
  GoalMutationUncertainError,
  newIdempotencyKey,
  resolveIdempotencyKey,
  getGoalCapabilities,
  listGoals,
  getGoalDetail,
  listGoalInputs,
  createGoal,
  sendGoalInput,
  pauseGoal,
  resumeGoal,
  cancelGoal,
  setGoalModel,
} from "./goals.js";

export type {
  Goal,
  GoalDetail,
  GoalInput,
  GoalInputPage,
  GoalCheckpoint,
  GoalCapabilityAgent,
  GoalLaunchStrategy,
  GoalListState,
  GoalListResponse,
  GoalCreateOutcome,
  GoalCreateResult,
  GoalMutationResult,
  CreateGoalRequest,
  GoalApiOptions,
} from "./goals.js";

export { getAgentRunAdmission } from './admission.js';
export type { AgentRunAdmissionReport, AdmissionAgent, AdmissionRunner } from './admission.js';

// Runner administration API
export {
  RUNNERS_API_BASE,
  runnerPath,
  getRunnersStatus,
  addRemoteRunner,
  addProviderRunner,
  setRunnerLimit,
  setRunnerRate,
  setRunnerEnabled,
  revokeRunner,
} from './runners.js';
export type { AddRemoteRunnerRequest, AddProviderRunnerRequest, RevokeRunnerResponse, RunnerApiOptions } from './runners.js';
