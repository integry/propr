import { z } from 'zod';
import { McpError } from './config.js';
import { type McpTool, type ToolDeps, DELETABLE_PLAN_STATUSES, mutationShape, ok, planShape } from './tools.js';
import { assertPlanDeletableForMcp } from './toolsPlanPrerequisites.js';

function staleDeleteRevision(currentRevision: number): McpError {
  return new McpError('STALE_REVISION', 'Plan revision changed. Read it again, or omit expectedRevision to delete the current revision.', 409,
    { stage: 'precondition', details: { currentRevision } });
}

function planNotDeletable(status: string, currentRevision: number): McpError {
  return new McpError('PLAN_NOT_DELETABLE', `Plan cannot be deleted while its status is "${status}". Wait for it to become idle or reach a terminal status.`, 409,
    { stage: 'precondition', details: { status, currentRevision, deletableStatuses: [...DELETABLE_PLAN_STATUSES] } });
}

/** delete_plan: an idle or terminal plan, at its current or the expected revision, that no other plan waits for. */
export function addDeletePlanTool(tools: McpTool[], deps: ToolDeps, target: McpTool['target']): void {
  const { db } = deps;
  tools.push({ name: 'delete_plan', description: 'Delete your plan when it is idle (draft, review, approved) or terminal (failed, merged). Plans that are generating, refining or executing published work cannot be deleted, nor can a plan another plan lists in dependsOnPlans (PLAN_HAS_DEPENDENTS, details.dependents; a dependent outside this grant\'s repositories is listed as hidden: true, without details). expectedRevision is optional: when given it must match the current revision, otherwise the current revision is deleted.', scope: 'plan', target,
    schema: z.object({ ...mutationShape, ...planShape, expectedRevision: z.number().int().min(0).optional()
      .describe('Optional guard. When supplied, the delete is refused with STALE_REVISION unless it matches the current revision.') }).strict(), run: async ({ principal, args }) => {
      const owned = { draft_id: args.planId, user_id: principal.user.id };
      const current = await db('task_drafts').where(owned).first('status', 'mcp_revision');
      if (!current) throw new McpError('NOT_FOUND', 'Plan not found.', 404);
      const revision = Number(current.mcp_revision ?? 0);
      const status = current.status ?? 'draft';
      if (args.expectedRevision !== undefined && args.expectedRevision !== revision) throw staleDeleteRevision(revision);
      if (!(DELETABLE_PLAN_STATUSES as readonly string[]).includes(status)) throw planNotDeletable(status, revision);
      // A plan another plan waits for cannot be deleted; the error lists the dependents.
      await assertPlanDeletableForMcp(args.planId, principal, db);
      // Delete exactly the state just checked, so a concurrent transition is reported instead of lost.
      const removed = await db('task_drafts').where({ ...owned, mcp_revision: current.mcp_revision }).whereRaw(`coalesce(status, 'draft') in (${DELETABLE_PLAN_STATUSES.map(() => '?').join(', ')})`, [...DELETABLE_PLAN_STATUSES]).delete();
      if (!removed) {
        const latest = await db('task_drafts').where(owned).first('status', 'mcp_revision');
        if (!latest) return ok({ planId: args.planId, deleted: true });
        const latestStatus = latest.status ?? 'draft';
        if (!(DELETABLE_PLAN_STATUSES as readonly string[]).includes(latestStatus)) throw planNotDeletable(latestStatus, Number(latest.mcp_revision ?? 0));
        throw staleDeleteRevision(Number(latest.mcp_revision ?? 0));
      }
      return ok({ planId: args.planId, deleted: true });
    } });
}
