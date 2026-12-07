import { z } from 'zod';
import { assertPlanDeletable, cancelPendingPlanStart, PlanPrerequisiteError, setPlanPrerequisites, type PrerequisiteCandidate } from '@propr/core';
import { McpError } from './config.js';
import type { McpPrincipal } from './policy.js';
import { redactPrerequisiteError } from './planPrerequisiteVisibility.js';
import { type McpTool, type ToolDeps, mutationShape, ok, planShape } from './tools.js';

/**
 * Plan prerequisites over MCP: the `dependsOnPlans` argument of create_plan and update_plan, the deletion guard of
 * delete_plan, and cancel_plan_start, which removes the start implement_plan stored while a prerequisite had not landed.
 */

/** A refused prerequisite change or deletion, as the MCP error envelope; linked plans outside the grant are redacted. */
async function prerequisiteError(error: unknown, principal: McpPrincipal, database: ToolDeps['db']): Promise<unknown> {
  if (!(error instanceof PlanPrerequisiteError)) return error;
  const redacted = await redactPrerequisiteError(principal, error, database);
  return new McpError(redacted.code, redacted.message, redacted.status, { stage: 'precondition', ...(redacted.details ? { details: redacted.details } : {}) });
}

/** The plan access rule for a prerequisite: the caller's own plan, in a repository of the caller's grant. */
function canReadPlan(principal: McpPrincipal) {
  const repositories = new Set(principal.grant.repositories.map(repository => repository.toLowerCase()));
  return (candidate: PrerequisiteCandidate) => candidate.user_id === principal.user.id && repositories.has(candidate.repository.toLowerCase());
}

export const dependsOnPlansSchema = z.array(z.uuid()).max(20)
  .describe('Ids of your plans (any repository of this grant) that must land before this plan starts. Replaces the list; [] clears it. Only while the plan has not started and no start of it is under way (PLAN_START_IN_PROGRESS); a self-dependency or a cycle is refused.');

/** Replaces the prerequisites of a plan, limited to plans the caller can read; a refusal becomes an MCP error. */
export async function applyPlanPrerequisites(planId: string, dependsOnPlans: string[], principal: McpPrincipal, database: ToolDeps['db']): Promise<void> {
  await setPlanPrerequisites(planId, dependsOnPlans, { database, canRead: canReadPlan(principal) }).catch(async error => { throw await prerequisiteError(error, principal, database); });
}

/** Refuses deleting a plan another plan waits for; the error lists the dependents the grant may see. */
export async function assertPlanDeletableForMcp(planId: string, principal: McpPrincipal, database: ToolDeps['db']): Promise<void> {
  await assertPlanDeletable(planId, { database }).catch(async error => { throw await prerequisiteError(error, principal, database); });
}

export function addCancelPlanStartTool(tools: McpTool[], deps: ToolDeps, target: McpTool['target']): void {
  const { db } = deps;
  // The schema is built here, not at module load: tools.js imports this module while it is still initializing.
  tools.push({ name: 'cancel_plan_start', description: 'Cancel the waiting start of your plan: the start implement_plan stored while a prerequisite plan had not landed is removed, nothing is dispatched, and the plan is as it was before. cancelled is false when no start was waiting.', scope: 'execute', target,
    schema: z.object({ ...mutationShape, ...planShape }).strict(), run: async ({ args }) => {
      const cancelled = await cancelPendingPlanStart(args.planId, { database: db });
      return ok({ planId: args.planId, cancelled });
    } });
}
