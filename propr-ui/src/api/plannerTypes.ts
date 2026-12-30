import type { AttributedUser, DraftStatus, DraftUpdateGenerationTrace, StepStatus } from '@propr/shared';

export interface GenerationStepData {
  keywords?: string[];
  files?: Array<{ path: string; reason: string; score: number }>;
  /** Ranked relevance candidates reported when the relevance step completes. */
  candidates?: Array<{ path: string; reason?: string; score?: number }>;
  includedFiles?: string[];
  tokenCount?: number;
  estimatedDuration?: number;
  startedAt?: string;
  isHistoricalEstimate?: boolean;
  sampleCount?: number;
}

export interface GenerationStep {
  name: string;
  status: StepStatus;
  data?: GenerationStepData;
}

export interface GenerationTrace extends Omit<DraftUpdateGenerationTrace, 'steps'> {
  steps: GenerationStep[];
}

export interface GenerationStartResponse {
  success: true;
  status: 'generating';
  message: string;
  runId: string;
}

export interface PlannerAttachment {
  id: string;
  originalName: string;
  tokenEstimate: number;
  type?: 'image' | 'text';
  mimeType?: string;
}

export interface PlannerDraft {
  draft_id: string;
  repository: string;
  initial_prompt: string;
  status: DraftStatus;
  attachments: PlannerAttachment[];
  created_at: string;
  /** Who created the plan; null when their profile is not cached. */
  created_by?: AttributedUser | null;
  generation_trace?: GenerationTrace;
  context_config?: DraftContextConfig | string;
  /** What the plan has cost so far; null when the server could not read it. */
  spend?: PlanSpend | null;
  /** The spend ceiling that applies with the spend; null without one. */
  spendCeiling?: PlanSpendCeiling | null;
  paused?: boolean;
  /** `spend_ceiling` when the ceiling paused the plan; null for a manual pause or when not paused. */
  pause_reason?: PlanPauseReason | null;
  /** The spend and the ceiling recorded by a spend-ceiling pause. */
  pause_details?: PlanSpendPauseDetails | null;
  /** The plans that must land before this plan starts. */
  dependsOnPlans?: PlanPrerequisite[];
  /** The start stored while a prerequisite had not landed; null when the plan is not waiting. */
  waitingStart?: PlanWaitingStart | null;
  /** What happens when the last prerequisite lands: `none`, `generate` or `generate_and_start`. */
  onPrerequisitesLanded?: OnPrerequisitesLanded;
  /** The stored settings a `generate_and_start` plan starts with; null when none are stored. */
  executionSettings?: PlanDeferredExecutionSettings | null;
  /** How far the deferred generation got; null before it ran. */
  deferredGeneration?: PlanDeferredGenerationProgress | null;
}

/** What happens to a plan with a brief and no items when its last prerequisite lands. */
export type OnPrerequisitesLanded = 'none' | 'generate' | 'generate_and_start';

/** The settings a `generate_and_start` plan starts with: those of a start, without an issue list. */
export interface PlanDeferredExecutionSettings {
  models: Array<{ agent_alias: string; model_name: string }>;
  useEpic?: boolean;
  autoMerge?: boolean;
  epicExecution?: 'sequential' | 'parallel' | 'graph';
  maxParallel?: number;
  epicAdvanceOn?: 'merged' | 'terminal';
  epicOnComplete?: 'none' | 'review' | 'merge';
  runUltrafix?: boolean;
  ultrafixGoal?: number;
  ultrafixMaxCycles?: number;
  ultrafixValidation?: 'off' | 'static' | 'on_stall';
  maxPlanCostUsd?: number;
}

/** How far a plan's deferred generation got. */
export interface PlanDeferredGenerationProgress {
  runId: string;
  step: 'generating' | 'generated' | 'publishing' | 'published' | 'start_requested' | 'done' | 'stopped';
  failedStep?: 'generation' | 'publish' | 'start';
  reason?: string;
}

/** A plan that must land before another plan starts. */
export interface PlanPrerequisite {
  planId: string;
  name: string | null;
  /** `owner/repo`; may differ from the dependent plan's repository. */
  repository: string;
  /** When the prerequisite landed in its base branch; null while it has not. */
  landedAt: string | null;
}

/** A start requested while a prerequisite had not landed; it runs when the last one lands. */
export interface PlanWaitingStart {
  waiting: true;
  source: 'mcp' | 'rest';
  requestedAt: string | null;
  requestedBy: string | null;
  /** The prerequisites that have not landed yet. */
  waitingFor: PlanPrerequisite[];
  issues: number[] | null;
}

export type PlanPauseReason = 'spend_ceiling' | (string & {});

/** The plan spend ceiling that applies (the plan's own or the instance default), with the spend. */
export interface PlanSpendCeiling {
  ceilingUsd: number;
  source: 'plan' | 'instance_default';
  spentUsd: number;
  remainingUsd: number;
  reached: boolean;
}

export interface PlanSpendPauseDetails {
  spentUsd: number;
  ceilingUsd: number;
  source: 'plan' | 'instance_default';
}

/** What one plan issue has cost so far, in USD. */
export interface PlanIssueSpend {
  issueNumber: number;
  repository: string;
  prNumber: number | null;
  totalUsd: number;
  implementationUsd: number;
  pullRequestUsd: number;
  /** Compute cost of the issue's runs (part of `totalUsd`). */
  computeUsd?: number;
  taskCount: number;
}

/** What a plan has cost so far, in USD: planning, implementation attempts and pull request work. */
export interface PlanSpend {
  draftId: string;
  totalUsd: number;
  /** `computeUsd` is the list price of the plan's runs' measured sandbox usage, not the provider's invoice (absent from older servers). */
  breakdown: { planningUsd: number; implementationUsd: number; pullRequestsUsd: number; computeUsd?: number };
  issues: PlanIssueSpend[];
  epicPullRequest: { prNumber: number | null; totalUsd: number; computeUsd?: number; taskCount: number };
  /** A linked task is still running or has no recorded cost: the total is a lower bound. */
  lowerBound: boolean;
  pendingTaskCount: number;
  taskCount: number;
}

export interface ContextStats {
  tokenCount: number;
  costEstimate: number;
  smartFiles: number;
}

export type Granularity = 'single' | 'balanced' | 'granular';

export interface ContextRepository {
  repository: string;
  branch?: string;
  description?: string;
}

export interface GranularityEnforcementMetadata {
  enforced: boolean;
  granularity: Granularity;
  originalTaskCount: number;
  finalTaskCount: number;
  message?: string;
}

export interface SmartFileSelection {
  path: string;
  reason: string;
  source: 'manual' | 'auto' | 'context-repo';
  /** Repository name for context-repo files (e.g., "owner/repo") */
  repository?: string;
  score?: number;
}

export interface PreviewStats {
  totalTokens: number;
  costEstimate: number;
  contextLength: number;
  fileCount: number;
  maxTokens?: number;
  modelName?: string;
  modelMaxContextTokens?: number;
  attachmentTokens?: number;
  /** Estimated percentage of the 5-hour session usage this task will consume */
  usageEstimatePercent?: number;
}

export interface PreviewResult {
  success: boolean;
  stats: PreviewStats;
  smartSelection: SmartFileSelection[];
  warnings: string[];
  /** Token counts per file for client-side context level simulation */
  fileTokenCounts?: Record<string, number>;
}

export interface PendingPreviewResult {
  pending: true;
  draftId: string;
  previewRequestId: string;
}

export interface PreviewOptions {
  draftId: string;
  prompt: string;
  baseBranch: string;
  granularity: Granularity;
  contextLevel?: number;
  compress?: boolean;
  files?: string[];
  generationModel?: string;
  contextRepositories?: ContextRepository[];
  /** Files manually excluded from context by the user */
  excludedFiles?: string[];
}

export interface PlanGenerationOptions {
  baseBranch?: string;
  granularity?: Granularity;
  contextLevel?: number;
  compress?: boolean;
  contextRepositories?: ContextRepository[];
  peerReview?: { enabled?: boolean; panelSize?: number; maxCycles?: number };
  generationModel?: string;
  /** Files manually excluded from context by the user */
  excludedFiles?: string[];
}

export interface CreateDraftOptions {
  mode?: DraftContextConfig['mode'];
  todoIds?: string[];
}

export interface PlanTask {
  id: string;
  title: string;
  body: string;
  implementation: string;
  notes?: string;
  attachments?: PlannerAttachment[];
  /** Ids of other tasks in this plan that must be implemented first. */
  dependsOn?: string[];
  issue_number?: number;
  issue_url?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

/** Ultrafix validation mode: when a loop validates findings before a fix. */
export type UltrafixValidationSetting = 'off' | 'static' | 'on_stall';

export interface DraftContextConfig {
  mode?: 'generate' | 'import';
  baseBranch?: string;
  granularity?: Granularity;
  contextLevel?: number;
  compress?: boolean;
  manualFiles?: string[];
  autoFiles?: string[];
  contextRepositories?: ContextRepository[];
  granularityEnforcement?: GranularityEnforcementMetadata;
  peerReview?: { enabled?: boolean; panelSize?: number; maxCycles?: number };
  generationModel?: string | null;
  /** Files manually excluded from context by the user */
  excludedFiles?: string[];
  contextCache?: { fileTokenCounts?: Record<string, number> };
  lastPreview?: Omit<PreviewResult, 'fileTokenCounts'>;
  lastPreviewRequestId?: string;
  lastPreviewError?: string;
  /** Whether to create an Epic PR to collect all issue PRs */
  useEpic?: boolean;
  /** The plan's own spend ceiling in USD; absent means the instance default (if any) applies. */
  maxPlanCostUsd?: number | null;
  /** Whether to auto-merge individual PRs into the Epic PR */
  autoMerge?: boolean;
  /** What happens to the epic PR when the epic completes; absent means `none` */
  epicOnComplete?: EpicOnComplete;
  /** Whether to start ultrafix automatically after PR creation */
  runUltrafix?: boolean;
  /** Optional default ultrafix score goal */
  ultrafixGoal?: number | null;
  /** Optional default ultrafix max loop count */
  ultrafixMaxCycles?: number | null;
  /** When the plan's Ultrafix loops validate findings before a fix; absent: the instance setting. */
  ultrafixValidation?: UltrafixValidationSetting | null;
  /** The epic label name (e.g., "base-478-epic-name-abc") - stored after first creation */
  epicLabel?: string;
}

export interface RefinementResult {
  status?: 'in_progress' | 'completed' | 'failed';
  action?: 'modified' | 'answered' | 'both' | 'cancelled';
  summary?: string;
  /** Error message when status is 'failed', for display to the user. */
  error?: string;
  /** Model used for this refinement (shown in the UI). */
  model?: string;
  timestamp?: string;
  startedAt?: string;
  estimatedDuration?: number;
  isHistoricalEstimate?: boolean;
  sampleCount?: number;
}

export interface DraftWithPlan extends PlannerDraft {
  plan_json: PlanTask[];
  chat_history?: ChatMessage[];
  context_config?: DraftContextConfig;
  refinement_result?: RefinementResult;
  task_title?: string;
  title?: string;
  name?: string;
  paused?: boolean;
  paused_at?: string | null;
}

export interface RefineResponse {
  plan: PlanTask[];
  message: string;
}

export interface FinalizeResponse {
  success: boolean;
  issuesCreated: number;
  alreadyExecuted?: boolean;
}

export interface IssueSummary {
  total: number;
  pending: number;
  /** Issues with an agent queued or working: initial implementation or follow-up refinement. */
  processing: number;
  /** Issues whose PR waits for review with no agent working on it. Absent from older servers. */
  in_review?: number;
  merged: number;
  closed: number;
}

export interface DraftListItem {
  draft_id: string;
  repository: string;
  name?: string;
  initial_prompt: string;
  status: DraftStatus;
  updated_at: string;
  created_at: string;
  issue_summary?: IssueSummary | null;
  paused?: boolean;
  paused_at?: string | null;
  /** Who created the plan; null when their profile is not cached. */
  created_by?: AttributedUser | null;
}

export interface GetDraftsOptions {
  page?: number;
  limit?: number;
  repository?: string;
  search?: string;
  status?: string;
  excludeStatuses?: string;
}

export interface PaginatedDraftsResponse {
  drafts: DraftListItem[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

export interface RepositoryInfo {
  defaultBranch: string;
  branches: string[];
}

/** The plan's epic finalization policy: `none` leaves the epic PR a draft; `review` and `merge` mark it ready for review. */
export type EpicOnComplete = 'none' | 'review' | 'merge';
