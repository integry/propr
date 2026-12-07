import { z } from 'zod';
import { EPIC_ON_COMPLETE_VALUES } from '@propr/shared';
import { apiQuerySets, apiSchemas, LegacyError } from './schemas.js';

/** Schemas of a plan's epic execution queue: blocked events and the skip and retry actions. */
function component<T extends z.ZodType>(id: string, schema: T, description?: string): T {
  const described = (description ? schema.describe(description) : schema) as T;
  apiSchemas.add(described, { id });
  return described;
}

const ISSUE_STATES = ['pending', 'dispatched', 'done', 'blocked', 'skipped'] as const;
const BLOCKED_KINDS = ['closed_unmerged', 'missing_from_plan', 'dispatch_failed', 'agent_blocked', 'awaiting_human_merge',
  'label_handoff', 'setup_not_ready'] as const;

export const EpicQueueBlockedEvent = component('EpicQueueBlockedEvent', z.object({
  id: z.number().int().positive().describe('Monotonic event id; also the list cursor.'),
  draftId: z.string().describe('The plan.'),
  executionId: z.string(),
  issueNumber: z.number().int().positive(),
  position: z.number().int().nonnegative().describe('The occurrence: a requeued issue starts a new one at a new position.'),
  type: z.enum(['blocked', 'resolved']),
  blockedKind: z.enum(BLOCKED_KINDS),
  reason: z.string(),
  blockedEventId: z.number().int().positive().nullable().describe('For a resolved event: the blocked event it resolves.'),
  resolution: z.enum(['cleared', 'replaced', 'retried', 'skipped', 'settled']).nullable()
    .describe('How the blocker ended: cleared by the queue, replaced by another blocker, retried or skipped by a person, or settled with the issue.'),
  createdAt: z.number().int().describe('Epoch milliseconds.'),
}), 'One blocked transition of an issue in an epic execution, or the resolution of one.');

export const EpicQueueBlockedEventPage = component('EpicQueueBlockedEventPage', z.object({
  executionId: z.string().nullable().describe('The listed execution; null when the plan never queued work.'),
  events: z.array(EpicQueueBlockedEvent),
  nextCursor: z.string().nullable().describe('Pass as `cursor` to read the events after this page; unchanged when the page is empty.'),
  hasMore: z.boolean(),
}));

export const EpicQueueBlockedEventsQuery = (() => {
  const schema = z.object({
    executionId: z.string().optional().describe('Defaults to the plan\'s current execution.'),
    cursor: z.string().optional().describe('`nextCursor` of an earlier page; omit to read from the first event.'),
    limit: z.number().int().min(1).max(200).optional().describe('Page size; defaults to 50.'),
  });
  apiQuerySets.add(schema, { id: 'EpicQueueBlockedEventsQuery' });
  return schema;
})();

export const PlanIssuesQuery = (() => {
  const schema = z.object({
    page: z.number().int().min(0).optional().describe('Zero-based page. With `page` or `limit` the response is a page object; anything but a non-negative integer is a 400.'),
    limit: z.number().int().min(1).optional().describe('Page size, 1 or more, capped at 100; defaults to 50. Anything else is a 400.'),
    status: z.string().optional().describe('Paged responses only: keep issues with this plan status (an unknown value is ignored).'),
  });
  apiQuerySets.add(schema, { id: 'PlanIssuesQuery' });
  return schema;
})();

export const EpicQueueSkipRequest = component('EpicQueueSkipRequest', z.object({
  executionId: z.string().describe('The execution read from the execution queue; a newer or finished one refuses the skip.'),
  expectedState: z.enum(ISSUE_STATES).optional().describe('Refuse with `STATE_CHANGED` unless the issue is still in this state.'),
  satisfiesDependents: z.boolean().optional().describe('Graph executions: treat the skipped issue as a met prerequisite, so its dependents can start. Skipping again with the other value changes only this option.'),
}));

export const EpicQueueRetryRequest = component('EpicQueueRetryRequest', z.object({
  executionId: z.string().describe('The execution read from the execution queue; a newer or finished one refuses the retry.'),
  expectedState: z.enum(ISSUE_STATES).optional().describe('Refuse with `STATE_CHANGED` unless the issue is still in this state.'),
}));

export const EpicQueueActionResult = component('EpicQueueActionResult', z.object({
  outcome: z.enum(['skipped', 'already_skipped', 'retried', 'already_retried']),
  executionId: z.string(),
  issueNumber: z.number().int().positive(),
  queue: z.object({}).loose().nullable().describe('The execution queue after the action.'),
}));

export const EpicQueueActionError = component('EpicQueueActionError', z.object({
  error: z.string(),
  code: z.enum(['NOT_FOUND', 'STALE_EXECUTION', 'IN_FLIGHT', 'ALREADY_DONE', 'STATE_CHANGED', 'NOT_BLOCKED', 'NOT_RETRYABLE']),
}), 'A refused queue action.');

const PREFLIGHT_CODES = ['ISSUE_COUNT_EXCEEDED', 'MISSING_ACCEPTANCE_CRITERIA', 'UNMET_DEPENDENCY', 'DEPENDENCY_CYCLE',
  'SHORT_ISSUE_BODY', 'GRAPH_WITHOUT_DEPENDENCIES', 'NO_SPEND_CEILING'] as const;

export const PlanPreflightFinding = component('PlanPreflightFinding', z.object({
  code: z.enum(PREFLIGHT_CODES),
  level: z.enum(['error', 'warning']).describe('Errors refuse an unattended start unless acknowledged; warnings never do.'),
  issueNumber: z.number().int().positive().nullable().describe('The selected issue the finding is about; null for plan-wide findings.'),
  message: z.string(),
}), 'One finding of the plan start preflight.');

export const PlanPreflightReport = component('PlanPreflightReport', z.object({
  ok: z.boolean().describe('False when there is at least one error.'),
  errors: z.array(PlanPreflightFinding),
  warnings: z.array(PlanPreflightFinding),
  assumes: z.object({
    issues: z.array(z.number().int().positive()).describe('The issues the check was run for: every pending issue.'),
    executionMode: z.enum(['sequential', 'parallel', 'graph', 'auto-merge']).describe('The plan\'s execution settings; an epic when it sets none.'),
  }),
}), 'What an epic or auto-merge start of the plan\'s pending issues would report.');

export const PlanPreflightOutcome = component('PlanPreflightOutcome', z.object({
  errors: z.array(PlanPreflightFinding),
  warnings: z.array(PlanPreflightFinding),
  acknowledged: z.boolean().describe('True when errors were found and the start went ahead with `acknowledgePreflight: true`; the acknowledgement is journaled as a `plan` / `preflight_acknowledged` repository event.'),
}), 'The preflight of an unattended start that went ahead.');

export const PlanPreflightRefusal = component('PlanPreflightRefusal', z.object({
  error: z.string(),
  code: z.literal('PREFLIGHT_FAILED'),
  preflight: z.object({ errors: z.array(PlanPreflightFinding), warnings: z.array(PlanPreflightFinding) }),
}), 'An unattended start refused by its preflight; nothing was dispatched and no queue was created.');

export const PlanStartRefusal = component('PlanStartRefusal', z.union([PlanPreflightRefusal, LegacyError]),
  'A refused start: `PlanPreflightRefusal` when the preflight refused it, otherwise the plain `{ "error": "…" }` of a plan or queue conflict.');

const ACKNOWLEDGE = z.boolean().optional().describe('Start despite preflight errors. Applies to epic and auto-merge starts only; the acknowledgement is recorded in the plan\'s history.');

export const ImplementPlanIssueRequest = component('ImplementPlanIssueRequest', z.object({
  repository: z.string().optional(),
  models: z.array(z.object({ agent_alias: z.string(), model_name: z.string() })).optional(),
  agent_alias: z.string().optional(),
  model_name: z.string().optional(),
  useEpic: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  epicOnComplete: z.enum(EPIC_ON_COMPLETE_VALUES).optional().describe('The plan\'s epic finalization policy, stored on the plan: `none` (default), `review` or `merge` (both mark the epic pull request ready for review when the epic completes). A value other than `none` without an epic is refused (400).'),
  epicExecution: z.enum(['sequential', 'graph']).optional(),
  maxParallel: z.number().int().min(1).max(20).optional(),
  epicAdvanceOn: z.enum(['merged', 'terminal']).optional().describe('When a sequential epic starts its next issue: `terminal` (default) once the previous one ends in any way, `merged` only once it merges. Epics only; a graph advances only on merge.'),
  max_cost_usd: z.number().min(0).optional(),
  maxPlanCostUsd: z.number().min(0).nullable().optional().describe('Plan spend ceiling in USD, stored on the plan before the start; null or 0 clears it. A plan whose spend already reached its ceiling is refused (409 `PLAN_SPEND_CEILING_REACHED`).'),
  acknowledgePreflight: ACKNOWLEDGE,
}).loose());

export const QueueRemainingRequest = component('QueueRemainingRequest', z.object({
  useEpic: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  acknowledgePreflight: ACKNOWLEDGE,
}).loose());
