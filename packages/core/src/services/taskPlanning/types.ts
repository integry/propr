/**
 * Type definitions for the task planning service.
 */

import type { Plan, PlanItem } from '../../claude/prompts/plannerPrompts.js';
import type { Attachment } from '../attachmentService.js';
import type { SummaryContextSnapshot } from '../relevance/contextBuilder.js';
import type {
  GenerationTrace, Granularity, TaskDraftConfig, MinimalLogger, Base64Image, ContextRepository
} from '../planning/index.js';
import type { SyntheticRoutingSession } from '../syntheticRoutingService.js';

export { Plan, PlanItem };

/** Loaded images with token count */
export interface LoadedImages {
  images: Base64Image[];
  totalTokens: number;
}

export interface LoadImageAttachmentsOptions {
  maxImageBytes?: number;
}

/** Chat message structure for seeding refinement chat history */
export interface ChatHistoryMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

/** Metadata about granularity enforcement actions */
export interface GranularityEnforcementMetadata {
  /** Whether enforcement was applied */
  enforced: boolean;
  /** The granularity setting that was used */
  granularity: Granularity;
  /** Original task count before enforcement */
  originalTaskCount: number;
  /** Final task count after enforcement */
  finalTaskCount: number;
  /** Human-readable message about the enforcement action */
  message?: string;
}

/** Result of granularity enforcement */
export interface EnforceGranularityResult {
  plan: Plan;
  metadata: GranularityEnforcementMetadata;
}

export interface GeneratePlanOptions {
  draftId: string;
  worktreePath?: string;
  githubToken: string;
  correlationId?: string;
  /** Active planner run used to guard completion against abort/restart races. */
  runId: string;
}

export interface TokenBudgetResult {
  summaryTokenCost: number;
  smartSummaryBudget: number;
  additionalContextBudget: number;
  repomixTokenLimit: number;
}

export interface TokenBudgetOptions {
  tokenLimit: number;
  contextLevel?: number;
  attachmentTokens: number;
  fullSummaryText: string;
  hasContextRepositories: boolean;
  correlatedLogger: MinimalLogger;
}

export interface AdditionalContextResult {
  context?: string;
}

export interface AdditionalContextOptions {
  contextRepositories: ContextRepository[] | undefined;
  prompt?: string;
  contextModel?: string;
  additionalContextBudget: number;
  useFullBudget?: boolean;
  githubToken: string;
  draftId: string;
  /** Active planner run used to guard trace mutations against abort/restart races. */
  runId: string;
  correlationId: string | undefined;
  correlatedLogger: MinimalLogger;
}

export interface RefinePlanOptions {
  currentPlan: Plan;
  instruction: string;
  worktreePath: string;
  repository: string;
  githubToken: string;
  correlationId?: string;
  originalContext?: string;
  /** Draft ID for LLM metrics tracking */
  draftId?: string;
  /**
   * Model to refine with. Defaults to the model the plan was generated with
   * (passed by the caller from the draft) so refinement matches the original
   * plan; falls back to the planner generation setting when omitted.
   */
  generationModel?: string;
  /** A long-running peer review may be cancelled between refinement calls. */
  assertCurrent?: () => Promise<void>;
}

export interface RefinePlanResult {
  plan: Plan;
  action: 'modified' | 'answered' | 'clarify';
  summary: string;
  /** The model actually used to refine, so callers/UI can display it. */
  model: string;
  /** Accepted physical authors, including repairs; absent if authorship is unknown. */
  authorModels?: string[];
  /** True when edit-style model output was applied to the existing plan. */
  merged?: boolean;
  /** Number of edit operations applied when merged is true. */
  operations?: number;
}

export interface RefinePlanEstimation {
  estimatedDurationMs: number;
  startedAt: string;
  isHistoricalEstimate: boolean;
  sampleCount: number;
}

/** Internal interface for task draft records */
export interface TaskDraft {
  draft_id: string;
  user_id: string;
  repository: string;
  name: string;
  initial_prompt: string;
  plan_json: Plan;
  context_config: TaskDraftConfig;
  generation_trace: GenerationTrace;
  attachments?: string | Attachment[];
  status: string;
  created_at: Date;
  updated_at: Date;
}

interface BaseCallLLMOptions {
  draftId: string;
  /** Active planner run used to guard trace mutations against abort/restart races. */
  runId: string;
  /** Full context XML including all enrichments (repomix, summaries, images, etc.) */
  fullContext: string;
  githubToken: string;
  repository: string;
  correlationId?: string;
  /** Token limit based on user's context level setting */
  tokenLimit: number;
  /** Model to use for plan generation (e.g., 'opus', 'claude:claude-opus-4-5-20251101') */
  model: string;
  /** Route selected before planner context/token budgets were calculated. */
  routingSession?: SyntheticRoutingSession;
}

export type CallLLMOptions = BaseCallLLMOptions & ({
  mode: 'import';
} | {
  mode?: 'generate';
  worktreePath: string;
  /** Configured default coding model used to repair malformed planner JSON. */
  repairModel: string;
  /** Granularity setting for task enforcement */
  granularity: Granularity;
  /** Independent route for JSON repair so a malformed planner is not asked to repair itself. */
  repairRoutingSession?: SyntheticRoutingSession;
});

export interface CallLLMForPlanResult {
  plan: Plan;
  authorModels?: string[];
  enforcementMetadata?: GranularityEnforcementMetadata;
}

export interface ContextGenerationResult {
  fullContext: string;
  contextResult: {
    context: string;
    includedFiles: string[];
    totalTokens: number;
  };
}

export interface ContextGenerationParams {
  worktreePath: string;
  config: {
    compress: boolean;
    granularity: Granularity;
    contextLevel: number;
    tokenLimit: number;
    contextRepositories?: ContextRepository[];
  };
  relevantFilePaths: string[];
  candidateSummaries: { path: string; summary: string }[];
  summarySnapshot: SummaryContextSnapshot;
  budgets: TokenBudgetResult;
  base64Images: Base64Image[];
  textSourceSection?: string;
  draft: TaskDraft;
  draftId: string;
  /** Active planner run used to guard trace mutations against abort/restart races. */
  runId: string;
  githubToken: string;
  correlationId?: string;
  generationModel: string;
  contextModel?: string;
  correlatedLogger: MinimalLogger;
}
