import type { Knex } from 'knex';
import { PlanBaseBranchError } from '@propr/core';
import { McpError } from './config.js';
import { preparePlanStartBaseBranch } from '../routes/planBaseBranchGate.js';

/**
 * Prepares the plan's base branch for `implement_plan`, before any claim, queue row or
 * dispatch: a missing base branch is created from the head of the repository default
 * branch in legacy mode. Durable mode freezes the selector without writes.
 */
export async function implementPlanBaseBranch(db: Knex, args: { planId?: unknown; repository?: unknown }, readOnly = false): Promise<string> {
  const planId = String(args.planId);
  const draft = await db('task_drafts').where({ draft_id: planId }).first('context_config');
  const [owner, repo] = String(args.repository).split('/');
  try {
    return await preparePlanStartBaseBranch({ owner, repo, contextConfig: draft?.context_config, correlationId: `implement-plan-${planId}`, readOnly });
  } catch (error) {
    if (error instanceof PlanBaseBranchError) {
      throw new McpError(error.code, error.message, 409, { stage: 'precondition', retryable: false, details: { baseBranch: error.baseBranch } });
    }
    throw error;
  }
}
