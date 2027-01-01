import { z } from 'zod';
import { EPIC_ON_COMPLETE_VALUES, MAX_RUN_COST_CAP_USD } from '@propr/shared';
import { apiSchemas } from './schemas.js';
import { PlanPreflightReport, PlanStartRefusal } from './schemasPlanQueue.js';

/** Schemas of a plan read with its spend (`GET /api/planner/drafts/:id`, MCP `get_plan`). */
function component<T extends z.ZodType>(id: string, schema: T, description?: string): T {
  const described = (description ? schema.describe(description) : schema) as T;
  apiSchemas.add(described, { id });
  return described;
}

const usd = z.number().nonnegative();

export const PlanIssueSpend = component('PlanIssueSpend', z.object({
  issueNumber: z.number().int().positive(),
  repository: z.string(),
  prNumber: z.number().int().positive().nullable(),
  totalUsd: usd.describe('Implementation attempts plus the work on the issue\'s pull request, model and compute cost.'),
  implementationUsd: usd.describe('Model cost of every implementation attempt, retries and provider replacements included.'),
  pullRequestUsd: usd.describe('Model cost of follow-ups, `/fix`, reviews, Ultrafix cycles and merge-conflict resolution on the issue\'s pull request.'),
  computeUsd: usd.describe('Compute cost of the issue\'s runs: the list price of their measured sandbox usage, not the provider\'s invoice.'),
  taskCount: z.number().int().nonnegative(),
}), 'What one plan issue has cost so far.');

export const PlanSpend = component('PlanSpend', z.object({
  draftId: z.string(),
  totalUsd: usd.describe('Planning plus implementation plus pull request work plus the compute cost of the plan\'s runs. The plan spend ceiling counts this total.'),
  breakdown: z.object({
    planningUsd: usd.describe('Plan generation and refinement.'),
    implementationUsd: usd.describe('Model cost of implementation attempts.'),
    pullRequestsUsd: usd.describe('Model cost of work on the plan issues\' pull requests and on the epic pull request.'),
    computeUsd: usd.describe('Compute cost of the plan\'s runs: the list price of their measured sandbox usage, not the provider\'s invoice. Runs on a runner with no known rate add nothing; idle runner cost is never included.'),
  }),
  issues: z.array(PlanIssueSpend).describe('Per plan issue, in publication order.'),
  epicPullRequest: z.object({
    prNumber: z.number().int().positive().nullable().describe('Null when the plan has no epic pull request known to ProPR.'),
    totalUsd: usd.describe('Model cost; included in `pullRequestsUsd`.'),
    computeUsd: usd.describe('Compute cost; included in `breakdown.computeUsd`.'),
    taskCount: z.number().int().nonnegative(),
  }).describe('Reviews and fixes of the epic pull request itself.'),
  lowerBound: z.boolean().describe('True when a linked task is still running or has a run whose cost was not recorded: the total is a lower bound.'),
  pendingTaskCount: z.number().int().nonnegative(),
  taskCount: z.number().int().nonnegative().describe('Every linked task, all attempts included.'),
}), 'What a plan has cost so far, in USD.');

const ceilingSource = z.enum(['plan', 'instance_default']).describe('`plan`: the plan\'s own `maxPlanCostUsd`; `instance_default`: the instance `default_max_plan_cost_usd`.');

export const PlanSpendCeilingStatus = component('PlanSpendCeilingStatus', z.object({
  ceilingUsd: usd.describe('The ceiling that applies.'),
  source: ceilingSource,
  spentUsd: usd.describe('The plan\'s spend (`spend.totalUsd`).'),
  remainingUsd: usd.describe('What the plan may still spend; each started issue\'s run cap is lowered to it when it is lower.'),
  reached: z.boolean().describe('True once spend is at or above the ceiling: the plan pauses instead of starting its next issue, and a start or resume is refused.'),
}), 'The plan spend ceiling that applies, with the spend.');

export const PlanSpendPauseDetails = component('PlanSpendPauseDetails', z.object({
  spentUsd: usd, ceilingUsd: usd, source: ceilingSource,
}), 'The spend and the ceiling when the spend ceiling paused the plan.');

const pauseReason = z.string().nullable().describe('`spend_ceiling` when the plan spend ceiling paused the plan; null for a manual pause or a plan that is not paused.');

export const PlanPrerequisite = component('PlanPrerequisite', z.object({
  planId: z.string(),
  name: z.string().nullable(),
  repository: z.string().describe('`owner/repo` of the prerequisite plan; it may differ from the plan\'s.'),
  landedAt: z.string().nullable().describe('When the prerequisite landed in its base branch; null while it has not.'),
}), 'A plan that must land before this plan starts.');

export const PlanWaitingStart = component('PlanWaitingStart', z.object({
  waiting: z.literal(true),
  source: z.enum(['mcp', 'rest']).describe('Where the start was requested: MCP `implement_plan` or the execution-queue route.'),
  requestedAt: z.string().nullable(),
  requestedBy: z.string().nullable().describe('GitHub login of the user who requested the start.'),
  waitingFor: z.array(PlanPrerequisite).describe('The prerequisites that have not landed yet.'),
  issues: z.array(z.number().int()).nullable().describe('The issues the stored start selects; null when it names none (an execution-queue start queues every pending issue).'),
}), 'A start stored while a prerequisite plan had not landed. It runs, through the path it was requested on, when the last prerequisite lands.');

export const PlanDeferredExecutionSettings = component('PlanDeferredExecutionSettings', z.object({
  models: z.array(z.object({ agent_alias: z.string(), model_name: z.string() })).min(1).max(4),
  useEpic: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  epicExecution: z.enum(['sequential', 'parallel', 'graph']).optional(),
  maxParallel: z.number().int().min(1).max(20).optional(),
  epicAdvanceOn: z.enum(['merged', 'terminal']).optional(),
  epicOnComplete: z.enum(['none', 'review', 'merge']).optional(),
  runUltrafix: z.boolean().optional(),
  ultrafixGoal: z.number().int().min(1).max(10).optional(),
  ultrafixMaxCycles: z.number().int().min(1).max(10).optional(),
  ultrafixValidation: z.enum(['off', 'static', 'on_stall']).optional(),
  maxPlanCostUsd: z.number().positive().optional(),
}), 'The settings a `generate_and_start` plan starts with once generated and published: the settings of a start, without an issue list (every generated issue is started). Stored in the plan\'s execution settings.');

export const PlanDeferredGenerationProgress = component('PlanDeferredGenerationProgress', z.object({
  runId: z.string(),
  step: z.enum(['generating', 'generated', 'publishing', 'published', 'start_requested', 'done', 'stopped']).describe('The last step the chain completed: `start_requested` while the start is stored and has not run, `done` once a `generate` plan was notified or a `generate_and_start` start ran, `stopped` when a step failed (a refused start included).'),
  failedStep: z.enum(['generation', 'publish', 'start']).optional(),
  reason: z.string().optional(),
}), 'How far the deferred generation of the plan got.');

const onPrerequisitesLanded = z.enum(['none', 'generate', 'generate_and_start']);

export const PlannerDraft = component('PlannerDraft', z.object({
  draft_id: z.string(), repository: z.string(), name: z.string().nullable(),
  status: z.string(),
  spend: PlanSpend.nullable().describe('What the plan has cost so far; null when it could not be read.'),
  spendCeiling: PlanSpendCeilingStatus.nullable().describe('The spend ceiling that applies with the spend; null without a ceiling.'),
  paused: z.union([z.boolean(), z.number().int()]).optional(),
  pause_reason: pauseReason,
  pause_details: PlanSpendPauseDetails.nullable().describe('Present for a `spend_ceiling` pause.'),
  preflight: PlanPreflightReport.nullable().describe('For a published plan that has not finished and still has pending issues; null otherwise.'),
  landedAt: z.string().nullable().describe('When the plan\'s work reached its base branch (its epic pull request merged, or, without an epic, its last issue merged); null while it has not.'),
  epicTrackingIssue: z.number().int().nullable().describe('The plan\'s GitHub tracking issue (created when an epic plan starts with `epic_tracking_issue_enabled` on); null without one.'),
  dependsOnPlans: z.array(PlanPrerequisite).describe('The plans that must land before this plan starts, with whether each has landed.'),
  waitingStart: PlanWaitingStart.nullable().describe('The start stored while a prerequisite had not landed; null when the plan is not waiting.'),
  onPrerequisitesLanded: onPrerequisitesLanded.describe('What happens when the last prerequisite lands: `none`, `generate` (generated and left at review) or `generate_and_start` (generated, published and started).'),
  executionSettings: PlanDeferredExecutionSettings.nullable().describe('The stored settings a `generate_and_start` plan starts with; null when no models are stored.'),
  deferredGeneration: PlanDeferredGenerationProgress.nullable().describe('How far the deferred generation got; null before it ran.'),
}).loose(), 'A plan draft with its parsed plan, configuration, spend and, once published, its start preflight.');

export const PlanPauseState = component('PlanPauseState', z.object({
  paused: z.boolean(),
  pausedAt: z.string().nullable(),
  pauseReason,
  pauseDetails: PlanSpendPauseDetails.nullable(),
}), 'The plan\'s pause state after a pause or resume.');

export const PlanResumeRefusal = component('PlanResumeRefusal', z.object({
  error: z.string().describe('Names the spend and the ceiling.'),
  code: z.literal('PLAN_SPEND_CEILING_REACHED'),
  pauseReason, pauseDetails: PlanSpendPauseDetails.nullable(),
}), 'A resume refused because the plan, paused by its spend ceiling, still spent at least the ceiling.');

export const PlanSpendCeilingRefusal = component('PlanSpendCeilingRefusal', z.object({
  error: z.string().describe('Names the spend and the ceiling.'),
  code: z.literal('PLAN_SPEND_CEILING_REACHED'),
  spendCeiling: PlanSpendCeilingStatus,
}), 'A start refused because the plan\'s spend already reached its ceiling; nothing was dispatched.');

const EPIC_ON_COMPLETE = z.enum(EPIC_ON_COMPLETE_VALUES).describe('What happens to the epic pull request when the epic completes: `none` (default; it stays a draft), `review` (marked ready for review) or `merge` (marked ready for review; merging comes later). A value other than `none` is refused (400) on a plan that does not use an epic.');

export const UpdateExecutionSettingsRequest = component('UpdateExecutionSettingsRequest', z.object({
  useEpic: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  epicOnComplete: EPIC_ON_COMPLETE.optional(),
  runUltrafix: z.boolean().nullable().optional(),
  ultrafixGoal: z.number().int().min(1).max(10).nullable().optional(),
  ultrafixMaxCycles: z.number().int().min(1).nullable().optional(),
  maxPlanCostUsd: z.number().min(0).max(MAX_RUN_COST_CAP_USD).nullable().optional()
    .describe('Plan spend ceiling in USD; null or 0 clears it (the instance `default_max_plan_cost_usd` then applies); omitted keeps it.'),
}), 'Execution settings of a plan; omitted fields keep their value.');

export const ExecutionSettings = component('ExecutionSettings', z.object({
  success: z.boolean(), useEpic: z.boolean(), autoMerge: z.boolean(), epicOnComplete: EPIC_ON_COMPLETE, runUltrafix: z.boolean(),
  ultrafixGoal: z.number().int().nullable(), ultrafixMaxCycles: z.number().int().nullable(),
  maxPlanCostUsd: z.number().nullable().describe('The plan\'s own spend ceiling; null when it has none.'),
}), 'The plan\'s execution settings after the update.');

export const PlanBaseBranchRefusal = component('PlanBaseBranchRefusal', z.object({
  error: z.string().describe('Names the base branch, the repository and why it could not be created.'),
  code: z.literal('PLAN_BASE_BRANCH_UNAVAILABLE'),
  baseBranch: z.string().describe('The plan\'s base branch.'),
}), 'A start refused because the plan\'s base branch does not exist and could not be created from the default branch; nothing was dispatched.');

export const PlanImplementRefusal = component('PlanImplementRefusal', z.union([PlanStartRefusal, PlanSpendCeilingRefusal, PlanBaseBranchRefusal]),
  'A refused start of a plan issue: by the preflight, by the plan spend ceiling, by a base branch that could not be created, or by the plan or queue state.');

export const PeerReviewPlanRequest = component('PeerReviewPlanRequest', z.strictObject({
  expectedRevision: z.number().int().min(0).describe('The exact revision returned by the draft or get_plan.'),
}));

export const PeerReviewPlanAccepted = component('PeerReviewPlanAccepted', z.object({
  success: z.literal(true), status: z.literal('refining'), runId: z.string(), message: z.string(),
}));

export const UpdatePlannerDraftRequest = component('UpdatePlannerDraftRequest', z.object({
  name: z.string().optional(),
  initial_prompt: z.string().optional(),
  plan_json: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
  context_config: z.record(z.string(), z.unknown()).optional(),
  chat_history: z.array(z.unknown()).optional(),
  status: z.string().optional(),
  dependsOnPlans: z.array(z.uuid()).max(20).optional()
    .describe('Replaces the plan\'s prerequisites: ids of your plans (any repository) that must land before this plan starts. `[]` clears them. Only while the plan has not started.'),
  onPrerequisitesLanded: onPrerequisitesLanded.optional()
    .describe('What happens when the last prerequisite lands, for a plan with a brief and no items: `none`, `generate` or `generate_and_start`. Either of the last two needs prerequisites; `generate_and_start` needs `executionSettings` (given now or stored) with `useEpic` or `autoMerge`, since the start chains every issue.'),
  executionSettings: PlanDeferredExecutionSettings.optional().describe('The settings a `generate_and_start` plan starts with; replaces the stored ones. The REST start runs an epic in sequence or as a graph: a sequential epic advances as `epicAdvanceOn` says (on any terminal outcome when omitted), a graph only on merge. `epicExecution` `parallel`, and `epicAdvanceOn` `terminal` with a graph, are refused with `PLAN_DEFERRED_GENERATION_INVALID`.'),
}).loose(), 'Fields of a plan to change; omitted fields keep their value.');

export const PlanPrerequisiteRefusal = component('PlanPrerequisiteRefusal', z.object({
  error: z.string(),
  code: z.enum(['PLAN_PREREQUISITE_SELF', 'PLAN_PREREQUISITE_CYCLE', 'PLAN_PREREQUISITE_NOT_FOUND', 'PLAN_PREREQUISITE_LIMIT', 'PLAN_ALREADY_STARTED', 'PLAN_START_IN_PROGRESS', 'PLAN_HAS_DEPENDENTS',
    'PLAN_DEFERRED_GENERATION_INVALID', 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES', 'PLAN_DEFERRED_GENERATION_NOT_DRAFT', 'PLAN_EXECUTION_SETTINGS_REQUIRED']),
  details: z.record(z.string(), z.unknown()).optional().describe('`cycle` (plan ids, from this plan back to it) for a cycle, `planIds` for unknown plans, `dependents` for a refused deletion.'),
}), 'A refused prerequisite change or plan deletion.');

export const PlanWaitingStartResponse = component('PlanWaitingStartResponse', z.object({
  status: z.literal('waiting'),
  waiting: z.literal(true),
  waitingFor: z.array(PlanPrerequisite),
  replaced: z.boolean().describe('True when this request replaced a start that was already waiting.'),
  requestedAt: z.string(),
}), 'Nothing was started: a prerequisite plan has not landed. The request is stored and runs when the last prerequisite lands.');

export const CancelPlanWaitingStartResponse = component('CancelPlanWaitingStartResponse', z.object({
  cancelled: z.boolean().describe('False when no start was waiting.'),
  waitingStart: PlanWaitingStart.nullable(),
}), 'The waiting start was removed; the plan is as it was before the start was requested.');
