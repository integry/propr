import type { SpritePoolStatus } from '@propr/shared';
import type { ConnectInlinePreviewPolicy, GitHubAttachmentCapacity, GitHubAttachmentPlanOverride } from '@propr/shared';
import type { AuthenticatedInstanceUser, DotSubagentDefaults, ReasoningLevel } from '@propr/shared';
export type { DotSubagentDefaults } from '@propr/shared';

export type CurrentUser = AuthenticatedInstanceUser;
export type {
  InstanceCatalogAgent,
  InstanceCatalogRepository,
  InstanceCatalogResponse,
  InstanceMember,
  InstanceMembersResponse,
  InstancePermission,
  InstanceRole,
  InstanceRoleAuditEntry,
} from '@propr/shared';

export interface SystemAgentStatus {
  id: string;
  type: 'claude' | 'codex' | 'antigravity' | 'vibe' | 'grok' | 'pi' | string;
  alias: string;
  status: string;
}

export interface GitHubRateBudget {
  resource: 'core' | 'graphql';
  remaining: number;
  limit: number;
  resetAt: number;
}

export interface SystemStatus {
  spritePool?: SpritePoolStatus;
  daemon: string;
  workers: { id: number; status: string }[];
  redis: string;
  githubAuth: string;
  githubRateBudgets?: GitHubRateBudget[];
  claudeAuth: string;
  indexing: string;
  // Human-readable name of the configured GitHub event intake path
  // (e.g. "ProPR Connect", "Polling", "Direct Webhook").
  githubEventIntake: string;
  // UI status string for the active intake path (e.g. "Connected", "Active",
  // "Disconnected", "Unknown").
  githubEventIntakeStatus: string;
  agents: SystemAgentStatus[];
  warnings?: SystemWarning[];
  connectAccount?: ConnectAccountStatus;
}

export interface ConnectAccountStatus {
  installationId: number;
  accountLogin: string | null;
  plan: 'community' | 'plus';
  hasPlusAccess: boolean;
  activeSeats: number;
  activeInstances?: number;
  allowedSeats: number;
  seatsRemaining: number;
  billingCycleResetAt: string;
  seatLimitBlockedAt?: string | null;
  sentAt: string;
}

export interface SystemWarning {
  type: string;
  message: string;
}

export interface StatusResponse {
  spritePool?: SpritePoolStatus;
  version?: string;
  apiCompatibility?: string;
  uiCompatibility?: string;
  daemon: string;
  workerCount?: number;
  redis: string;
  githubAuth: string;
  githubRateBudgets?: GitHubRateBudget[];
  claudeAuth: string;
  indexing?: string;
  // Raw intake mode/status from the backend. Optional so responses from older
  // backends that predate these fields still map cleanly.
  githubEventIntake?: string;
  githubEventIntakeStatus?: string;
  agents?: SystemAgentStatus[];
  warnings?: SystemWarning[];
  // Optional additive field from ProPR v0.8.15+. Keep unknown at the HTTP
  // boundary so malformed responses cannot be trusted through a type assertion.
  connectAccount?: unknown;
}

export interface QueueStats {
  active: number;
  activeGoals?: number;
  activeJobs?: LiveQueueJob[];
  waiting: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: number;
}

export interface LiveQueueJob {
  id: string;
  taskId?: string;
  name: string;
  title: string;
  repository: string;
  createdAt: string;
}

export interface GeneratingPlansResponse {
  count: number;
}

export interface GetTasksOptions {
  status?: string;
  limit?: number;
  offset?: number;
  repository?: string;
  search?: string;
  forReview?: boolean;
  excludeMerged?: boolean;
  /** Page by task (a pull request or issue with all its runs) instead of by run. */
  groupBy?: 'task';
  /** With `groupBy: 'task'`: only the task this run belongs to, with all its runs, whatever the filters. */
  task?: string;
  /** `all`, `me`, `unassigned` or comma-separated GitHub logins; see `formatTaskAssignmentFilter`. */
  assignee?: string;
}

export interface MonitoredRepo {
  id: string;
  name: string;
  enabled: boolean;
  /** Whether failed CI triggers an automatic follow-up. Missing legacy values are off. */
  autoFollowupOnFailedCi?: boolean;
  autoPlanOnIntake?: boolean;
  needsInputLabel?: string;
  /** Whether obsolete PR checks are cancelled while a follow-up implements. Missing legacy values are off. */
  cancelCiDuringFollowup?: boolean;
  /** Exactly which validation workflows that option may cancel: file names, paths, display names or IDs. Empty cancels nothing. */
  cancelCiDuringFollowupWorkflows?: string[];
  /** Check run names (`*` matches any text) that never block ProPR's CI-driven automation. */
  nonBlockingChecks?: string[];
  /** Whether Inbox and push notifications are generated for this repository. Missing values are on. */
  notificationsEnabled?: boolean;
  /** Repository-wide clean branch update override; missing or null inherits the instance default. */
  autoUpdateCleanBranches?: boolean | null;
  /** Repository-wide merge-conflict auto-resolve override; missing or null inherits the instance default. */
  autoResolveMergeConflicts?: boolean | null;
  /** Whether ProPR assigns its finished pull requests. Missing values are off. */
  autoAssignPullRequests?: boolean;
  /** Whether the pull request title shows the PR state as a leading emoji. Controls the title only. Missing values are on. */
  prTitleStatus?: boolean;
  /** GitHub login to assign; missing or null assigns the issue author. */
  autoAssignDefaultAssignee?: string | null;
  /** Whether a review is also requested from the assignee. Missing values are off. */
  autoAssignRequestReview?: boolean;
  /** Generated media to embed in PRs when a change has a visible result. */
  visualPreview?: {
    githubAttachmentPlan?: GitHubAttachmentPlanOverride;
    connectInlinePreview?: ConnectInlinePreviewPolicy;
    githubAttachmentCapacity?: GitHubAttachmentCapacity;
    enabled: boolean;
    types: Array<'image' | 'video'>;
    instructions?: string;
  };
  alias?: string;
  baseBranch?: string;
  starred?: boolean;
  hidden?: boolean;
}

export interface RepoConfigResponse {
  repos_to_monitor: MonitoredRepo[];
}

export interface RepoBranchesResponse {
  branches: string[];
  defaultBranch: string;
}

export interface RepoWorkflow {
  id: number;
  name: string;
  path: string;
  file: string;
  /** Events from the workflow file's `on:` key; null when GitHub did not return a readable file. */
  triggers: string[] | null;
  pullRequest: boolean | null;
}

export interface RepoWorkflowsResponse {
  workflows: RepoWorkflow[];
}

export interface StopExecutionResponse {
  success: boolean;
  containerStopped: boolean;
  containerId?: string;
  message?: string;
}

export interface DeleteTaskResponse {
  error?: string;
  message?: string;
  currentState?: string;
}

export interface AgentConfig {
  id: string;
  type: 'claude' | 'codex' | 'antigravity' | 'opencode' | 'vibe' | 'grok' | 'pi' | 'dot';
  alias: string;
  enabled: boolean;
  dockerImage: string;
  /** One runner id, or runner ids in order of preference. */
  runtime?: string | string[];
  configPath: string;
  supportedModels: string[];
  defaultModel?: string;
  /** Values arrive redacted as `[REDACTED]`; sending the marker back keeps the stored value. */
  envVars?: Record<string, string>;
  modelCustomLabels?: Record<string, string>;
  modelReasoningLevels?: Record<string, ReasoningLevel>;
  /** Optional instructions for Dot subagents; does not change the primary model. */
  dotSubagentDefaults?: DotSubagentDefaults;
  cliVersionType?: CliVersionType;
  cliVersion?: string;
  cliVersionResolved?: string;
}

export type CliVersionType = 'default' | 'tag' | 'specific' | 'custom';

export interface SystemSettings {
  default_agent_alias?: string;
  worker_concurrency?: string | number;
  /** Replacement attempts after transient provider failures; 0 disables them. */
  max_provider_replacements?: number;
  github_user_whitelist?: string[];
  analysis_model_fast?: string;
  planner_context_model?: string;
  planner_peer_review_enabled?: boolean;
  planner_peer_review_models?: string[];
  planner_peer_review_panel_size?: number;
  planner_peer_review_max_cycles?: number;
  planner_generation_model?: string;
  /** @deprecated REST compatibility only; this setting has no effect. */
  auto_followup_score_threshold?: number;
  deprecated_settings?: Record<string, string>;
  usage_tips_enabled?: boolean;
  plugin_outbound_endpoint_limit?: number;
  plugin_chat_destination_limit?: number;
  clean_branch_update_mode?: 'off' | 'failing_or_active' | 'all_open';
  auto_resolve_merge_conflicts?: boolean;
  /** Only users assigned to a task may start follow-up work on it. */
  followup_requires_assignment?: boolean;
  /** Publish each review result as a `ProPR review` check run or commit status (default true). */
  review_status_check_enabled?: boolean;
  plan_dependency_links_readback?: boolean;
  model_reasoning_level?: string;
  pr_review_model?: string;
  /** When true, plain `/review` commands also use the configured multi-agent review panel (default false). */
  pr_review_use_panel?: boolean;
  pr_review_prompt?: string;
  pr_review_context_enabled?: boolean;
  pr_review_context_model?: string;
  /** Legacy absolute review input token cap; 0 = none. */
  pr_review_max_context_tokens?: number;
  /** Review context budget: 10-100% of each reviewer's safe input capacity. */
  pr_review_context_budget_percent?: number;
  /** Read-only checkout of the reviewed head for reviewers: off (default), partial or always. */
  epic_review_sub_pr_coverage?: string;
  pr_review_repository_access?: string;
  ultrafix_rating_goal?: number;
  ultrafix_max_cycles?: number;
  ultrafix_pause_seconds?: number;
  /** Distinct reviewers per Ultrafix review cycle (1-5, default 1). */
  ultrafix_review_panel_size?: number;
  /** Optional reviewer pool models for multi-agent Ultrafix cycles. */
  ultrafix_review_models?: string[];
  /** Prefer reviewer pool members from a different provider/model than the PR author (default true). */
  ultrafix_review_exclude_author?: boolean;
  /** Ultrafix reviews without a better score before the loop ends as stalled; 0 = off. */
  ultrafix_stall_limit?: number;
  /** When Ultrafix validates findings before a fix: off, static or on_stall. */
  ultrafix_validation?: string;
  /** Instance default per-run spend cap in USD; 0 = no cap. */
  default_max_cost_usd?: number;
  /** Instance default plan spend ceiling in USD for plans without their own; 0 = none. */
  default_max_plan_cost_usd?: number;
  /** Largest plan an epic or auto-merge start accepts without acknowledging the preflight; 0 = no limit. */
  plan_unattended_max_issues?: number;
  /** Agent watchdog overrides; null uses the environment default. */
  agent_stall_timeout_ms?: number | null;
  agent_tool_stall_timeout_ms?: number | null;
  agent_degenerate_output_limit?: number | null;
  agent_watchdog_defaults?: Record<string, number>;
  agent_watchdog_effective?: Record<string, number>;
  /** Agent network policy overrides; null uses the environment default. */
  agent_network_mode?: 'open' | 'restricted' | null;
  agent_network_mode_enforced?: boolean | null;
  agent_network_allow?: string[] | null;
  agent_network_ignore_repository_allow?: boolean | null;
  agent_network_defaults?: { agent_network_mode?: 'open' | 'restricted'; agent_network_mode_enforced?: boolean; agent_network_allow?: string[]; agent_network_ignore_repository_allow?: boolean };
  agent_network_effective?: { agent_network_mode?: 'open' | 'restricted'; agent_network_mode_enforced?: boolean; agent_network_allow?: string[]; agent_network_ignore_repository_allow?: boolean };
  invalid_settings?: Record<string, unknown>;
}

export interface RevertParams {
  repo: string;
  pr: string;
  commit: string;
  commentId: string;
  owner: string;
}

export interface CommitInfo {
  sha: string;
  shortSha: string;
  message: string;
  author: string;
  date: string | null;
}

export interface RevertPreviewResponse {
  branch: string;
  baseBranch: string;
  targetCommit: { sha: string; shortSha: string };
  newHead: CommitInfo | null;
  commitsToRemove: CommitInfo[];
  remainingCommits: CommitInfo[];
  willRevertToBase: boolean;
}

export interface SummarizationSettings {
  enabled: boolean;
  agent_alias: string;
  fallback_agent_alias?: string;
  custom_prompt?: string;
  default_prompt?: string;
  runtime?: {
    primary_quota_failures: number;
    warning?: {
      mode: string;
      message: string;
      recorded_at: string;
    };
    cooldowns: Record<string, {
      repository: string;
      branch: string;
      until: string;
      reason: string;
    }>;
  };
}

export interface TriggerReindexAllResponse {
  success: boolean;
  repositoriesQueued: number;
  repositoriesSkippedCooldown?: number;
  repositoriesSkippedAlreadyQueued?: number;
  repositoriesFailedClone?: number;
  ignoreCooldown?: boolean;
}

export interface PostFollowupResponse {
  commandMode?: 'review';
  success: boolean;
  message?: string;
  /** `unknown` when the comment was posted but its queue submission could not be confirmed. */
  state?: 'queued' | 'batched' | 'handled' | 'refused' | 'failed' | 'unknown';
  posted?: boolean;
  commentId?: number;
  /** Durable receipt for an issue retry accepted before its comment is posted. */
  dispatchId?: string;
  jobId?: string;
  sourceTaskId?: string;
  /** Present when a failed implementation without a pull request was retried on its issue. */
  intent?: 'issue';
  issueNumber?: number;
}

/** The runs an issue follow-up started, for the signed-in user who posted it; none until its run starts. */
export interface FollowupRunsResponse {
  sourceTaskId: string;
  commentId?: number;
  dispatchId?: string;
  posted?: boolean;
  settled?: boolean;
  runs: Array<{ taskId: string; status: string }>;
}

export interface UserRepoPreference {
  starred?: boolean;
  hidden?: boolean;
}

export interface UserRepoPreferences {
  [repoName: string]: UserRepoPreference;
}
