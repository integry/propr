import type { AgentRunnerPlacement } from './agentRunner';
import type { LiveOutputPosition, PublishedVisualPreview } from '@propr/shared';

export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** A task's estimated spend against its run spend cap, from the task history API. */
export interface TaskBudget {
  spentUsd: number;
  /** null when the run is uncapped. */
  capUsd: number | null;
  /** Spend as a share of the cap; null when uncapped. */
  percent: number | null;
  source: 'override' | 'workflow' | 'instance_default' | null;
  /** The run was stopped at its cap. */
  exceeded: boolean;
}

export interface UsageMetricRecord {
  agent: string;
  metricKey: string;
  metricValue: number;
}

export interface UsageMetrics {
  preCall?: Record<string, unknown>;
  postCall?: Record<string, unknown>;
  delta?: Record<string, unknown>;
  timestamp?: string;
  agent?: string;
}

export type PushRejectionClass = 'push_protection' | 'ruleset_or_branch_protection' | 'non_fast_forward' | 'auth' | 'network' | 'unknown';

/** Which salvage rung kept the commits of a rejected push (`retry` means the push succeeded). */
export interface PushSalvageEvent {
  rung: 'retry' | 'rescue_ref' | 'bundle' | 'worktree' | 'none';
  classification: PushRejectionClass;
  summary: string;
  rescueRef?: string;
  bundlePath?: string;
  worktreePath?: string;
  recoveryInstruction?: string;
  unblockUrls?: string[];
}

/** Stored on the FAILED entry of a task whose final push was rejected. */
export interface PushFailure {
  diagnosis: { classification: PushRejectionClass; summary: string; unblockUrls: string[]; excerpt?: string };
  rung: 'rescue_ref' | 'bundle' | 'worktree' | 'none';
  branchName: string;
  repository: string;
  rescueRef?: string;
  bundlePath?: string;
  worktreePath?: string;
  recoveryInstruction: string;
}

export interface NetworkEgressSummary {
  mode: 'open' | 'restricted';
  source?: 'instance' | 'workflow' | 'instance_enforced';
  note?: string;
  allow?: string[];
  restrictedContainers?: number;
  fallbacks?: Array<{ agentType: string; reason: string }>;
  refusals?: Array<{ agentType: string; reason: string }>;
  allowedConnections?: number;
  deniedConnections: number;
  deniedHosts: Array<{ host: string; count: number }>;
  omittedDeniedHosts?: number;
  omittedDeniedAttempts?: number;
  /** Allowed connections that could not be reached upstream. */
  failedConnections?: number;
  failedHosts?: Array<{ host: string; count: number }>;
}

export interface HistoryItemMetadata {
  repositoryWorkflow?: { path: string; baseBranch: string; revision: string; fileRevision: string; maxParallelTasks: number; timeoutMs: number };
  /** Admission refusals so far for a task waiting on repository workflow capacity. */
  repositoryWorkflowDeferrals?: number;
  /** ISO timestamp of the next admission attempt. */
  repositoryWorkflowRetryAt?: string;
  /** Deferrals so far for a task waiting for its direct agent's per-agent ceiling. */
  agentCapacityDeferrals?: number;
  /** ISO timestamp of the next agent capacity check. */
  agentCapacityRetryAt?: string;
  /** Direct agent aliases the task is waiting for. */
  agentCapacityAliases?: string[];
  terminalReason?: string;
  /** Timeline event that repeats the current state, e.g. `budget.exceeded` or `replacement.dispatched`. */
  event?: 'budget.exceeded' | 'replacement.dispatched' | 'replacement.skipped' | 'replacement.exhausted' | 'pull_request.auto_assignment' | string;
  budget?: { capUsd: number; spentUsd: number; priorSpentUsd?: number; percent?: number; source?: 'override' | 'workflow' | 'instance_default' };
  /** `network.egress`: one run's network mode and every host its egress proxy denied. */
  networkEgress?: NetworkEgressSummary;
  /** `agent.runtime`: the agent CLI version and image a run used. */
  agentRuntime?: AgentRuntimeSummary;
  /** `agent.runner`: the runner a run was placed on, the runners skipped and any spill. */
  agentRunner?: AgentRunnerPlacement;
  /** Recorded setup, connectivity, emulation and teardown for a remote runner attempt. */
  remoteRunner?: { event?: string; runner?: string; run?: string; state?: string; step?: string; status?: string; since?: string; architecture?: string | null; outcome?: string; slotReleased?: boolean; reapedAt?: string; providerMachineRemovedAt?: string };
  /** `agent.mcp_policy`: account connectors blocked at a confirmed Claude launch. */
  accountConnectors?: 'blocked';
  pushFailure?: PushFailure;
  pushSalvage?: PushSalvageEvent;
  model?: string;
  pr?: { url?: string; number?: number };
  pullRequest?: { url?: string; number?: number };
  description?: string;
  commitResult?: { commitHash?: string; commitMessage?: string };
  tokenUsage?: TokenUsage;
  /** What the run's sandbox consumed, reported by its agent runtime when the run finished. */
  computeUsage?: ComputeUsage;
  ultrafixPins?: import('@propr/shared').UltrafixPins;
  commandMode?: 'default' | 'review' | 'fix' | 'switch' | 'use' | 'ultrafix';
  consumedReviewCommentIds?: number[];
  /** Legacy entries store `true`; current entries store the 1-based cycle number. */
  ultrafixCycle?: boolean | number;
  ultrafixGoal?: number;
  ultrafixCycleCount?: number;
  ultrafixMaxCycles?: number;
  ultrafixScore?: number;
  ultrafixNextAction?: string;
  ultrafixStopReason?: string;
  ultrafixOutcome?: 'goal_reached' | 'cycles_exhausted' | 'style_findings_only' | 'stopped' | 'failed' | 'epic_incomplete' | 'findings_disputed' | 'stalled';
  replacementTaskId?: string;
  attemptNumber?: number;
  syntheticRouting?: {
    virtualAgentAlias?: string;
    virtualModel?: string;
    physicalAgentAlias?: string;
    physicalModel?: string;
    memberId?: string;
    callId?: string;
    attemptNumber?: number;
    selectionReason?: string;
    requiredTokens?: number;
  };
}

export interface HistoryItem {
  state?: string;
  timestamp?: string;
  promptPath?: string;
  logsPath?: string;
  reason?: string;
  metadata?: HistoryItemMetadata;
}

export interface TaskInfo {
  /** Fixed, server-projected stage of the current Dot implementation, never raw worker text. */
  dotImplementationStatus?: string;
  githubGrants?: { entries: import('@propr/shared').RecordedGitHubTokenScope[]; hasMore: boolean };
  title?: string;
  subtitle?: string;
  type?: string;
  number?: number;
  issueNumber?: number;
  repoOwner?: string;
  repoName?: string;
  modelName?: string;
  model?: string;
  llmProvider?: string;
  ultrafixPins?: import('@propr/shared').UltrafixPins;
  commandMode?: 'default' | 'review' | 'fix' | 'switch' | 'use' | 'ultrafix';
  /** Set by the API for an automation run's report or action task, which has no issue or pull request. */
  taskKind?: 'automation-report' | 'automation-action';
  /** Normalized by the API: `true` whenever any history entry belongs to an ultrafix cycle. */
  ultrafixCycle?: boolean;
  previewMedia?: PublishedVisualPreview[];
  /** 1-based attempt number within an automatic-replacement lineage. */
  attemptNumber?: number;
  replacesTaskId?: string | null;
  replacedByTaskId?: string | null;
  /** Every attempt of the lineage, oldest first; present for replaced and replacement tasks. */
  attemptLineage?: TaskAttempt[];
  /** Where the API posts a follow-up submitted for this task; absent when it would refuse one. */
  followupTarget?: FollowupTarget;
}

/** The GitHub thread the follow-up route resolves for a task ID, as reported by the task history API. */
export interface FollowupTarget {
  taskId: string;
  repository: string;
  kind: 'pull_request' | 'issue';
  number: number;
}

export interface TaskAttempt {
  taskId: string;
  attemptNumber: number;
  replacementCause?: 'infra_lost' | 'provider_transient' | null;
  state?: string | null;
  createdAt?: string | null;
}

export interface PromptData {
  prompt?: string;
  error?: string;
  sessionId?: string;
  model?: string;
  timestamp?: string;
  isRetry?: boolean;
  issueRef?: {
    repoOwner?: string;
    repoName?: string;
    number?: number;
  };
}

export interface LogFileInfo {
  name: string;
  path: string;
  /** Byte size when the API reports it; execution-backed lists do not, so it is absent rather than zero. */
  size?: number;
  type: string;
}

export interface LogFilesData {
  sessionId?: string | null;
  logFiles?: LogFileInfo[] | null;
  error?: string | null;
  files?: Record<string, string> | null;
}

export interface SelectedLogFileData {
  name: string;
  content: string | object;
  isJson: boolean;
}

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface LiveEvent {
  // `user_input` is produced only by the goal timeline merge; provider streams never emit it.
  type: 'thought' | 'tool_use' | 'tool_result' | 'user_input';
  content?: string;
  timestamp?: string;
  toolName?: string;
  input?: Record<string, unknown> & { file_path?: string; command?: string };
  id?: string;
  toolUseId?: string;
  result?: unknown;
  isError?: boolean;
  isSubagentSummary?: boolean;
  internalReasoning?: boolean;
  rawFallback?: boolean;
  /** Delivery state of a `user_input` event. */
  inputState?: 'pending' | 'delivered' | 'undeliverable';
  /** Number of files sent alongside a `user_input` message. */
  attachmentCount?: number;
}

export interface LiveDetails {
  events: LiveEvent[];
  todos: TodoItem[];
  currentTask: string | null;
  tokenUsage?: TokenUsage | null;
  /** Raw terminal events of this execution not held here; readable events are never left out. */
  omittedEventCount?: number;
  /** The server discarded earlier output of this execution; neither `events` nor `omittedEventCount` accounts for it. */
  historyTruncated?: boolean;
  /** Where in the live output log this state was read (see `LiveOutputPosition`). */
  liveOutputPosition?: LiveOutputPosition;
}

/** Compute usage of one agent run; unmeasured figures are null. */
export interface ComputeUsage {
  queueMs?: number;
  provisioningMs?: number;
  restoreMs?: number;
  runtime: string;
  /** Runner the run was placed on, when it says more than the runtime kind. */
  runner?: string;
  wallTimeMs: number;
  cpuSeconds: number | null;
  peakMemoryBytes: number | null;
  avgMemoryBytes: number | null;
  costUsd: number | null;
  /** Where the cost came from: the runtime's own figure, the provider's price, the operator's runner rate, or the `PROPR_COMPUTE_RATES` table. */
  costSource: 'runtime' | 'provider_price' | 'runner_rate' | 'rate_table' | null;
}

export interface AgentRuntimeSummary {
  executionRuntime?: string;
  agentAlias: string;
  agentType: string;
  cliVersion: string | null;
  image: string;
  /** Set when the run used a previous CLI version while the configured one was still being prepared. */
  configuredCliVersion?: string;
}
