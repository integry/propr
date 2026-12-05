import { z } from 'zod';
import { apiSchemas } from './schemas.js';
import { PlanPreflightReport } from './schemasPlanQueue.js';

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
  totalUsd: usd.describe('Implementation attempts plus the work on the issue\'s pull request.'),
  implementationUsd: usd.describe('Every implementation attempt, retries and provider replacements included.'),
  pullRequestUsd: usd.describe('Follow-ups, `/fix`, reviews, Ultrafix cycles and merge-conflict resolution on the issue\'s pull request.'),
  taskCount: z.number().int().nonnegative(),
}), 'What one plan issue has cost so far.');

export const PlanSpend = component('PlanSpend', z.object({
  draftId: z.string(),
  totalUsd: usd.describe('Planning plus implementation plus pull request work.'),
  breakdown: z.object({
    planningUsd: usd.describe('Plan generation and refinement.'),
    implementationUsd: usd,
    pullRequestsUsd: usd.describe('Work on the plan issues\' pull requests and on the epic pull request.'),
  }),
  issues: z.array(PlanIssueSpend).describe('Per plan issue, in publication order.'),
  epicPullRequest: z.object({
    prNumber: z.number().int().positive().nullable().describe('Null when the plan has no epic pull request known to ProPR.'),
    totalUsd: usd,
    taskCount: z.number().int().nonnegative(),
  }).describe('Reviews and fixes of the epic pull request itself; included in `pullRequestsUsd`.'),
  lowerBound: z.boolean().describe('True when a linked task is still running or has a run whose cost was not recorded: the total is a lower bound.'),
  pendingTaskCount: z.number().int().nonnegative(),
  taskCount: z.number().int().nonnegative().describe('Every linked task, all attempts included.'),
}), 'What a plan has cost so far, in USD.');

export const PlannerDraft = component('PlannerDraft', z.object({
  draft_id: z.string(), repository: z.string(), name: z.string().nullable(),
  status: z.string(),
  spend: PlanSpend.nullable().describe('What the plan has cost so far; null when it could not be read.'),
  preflight: PlanPreflightReport.nullable().describe('For a published plan that has not finished and still has pending issues; null otherwise.'),
}).loose(), 'A plan draft with its parsed plan, configuration, spend and, once published, its start preflight.');
