import { MAX_RUN_COST_CAP_USD } from '@propr/core';
import { z } from 'zod';
import { McpError } from './config.js';
import { assertPlanSpendBelowCeiling, PlanSpendCeilingRefusedError, storePlanSpendCeiling } from '../routes/planSpendCeilingGate.js';

/** `implement_plan`'s optional plan spend ceiling. No default, so earlier receipts keep their hash. */
export const maxPlanCostUsdSchema = z.number().min(0).max(MAX_RUN_COST_CAP_USD).optional()
  .describe('Plan spend ceiling in USD, stored on the plan (0 clears it; omitted keeps the stored one, else the instance default_max_plan_cost_usd applies). Once the plan\'s spend reaches it the plan pauses instead of starting its next issue; running tasks and open pull requests continue. Each started issue\'s run cap is lowered to the remaining plan budget.');

/**
 * Stores the ceiling given to `implement_plan`, then refuses the start when the plan's spend
 * already reached the ceiling that applies. Runs before the preflight (which reads the stored
 * ceiling) and before any claim, queue row or dispatch.
 */
export async function implementPlanSpendCeiling(args: { planId?: unknown; maxPlanCostUsd?: unknown }): Promise<void> {
  const draftId = String(args.planId);
  if (typeof args.maxPlanCostUsd === 'number') await storePlanSpendCeiling(draftId, args.maxPlanCostUsd > 0 ? args.maxPlanCostUsd : null);
  try {
    await assertPlanSpendBelowCeiling(draftId);
  } catch (error) {
    if (error instanceof PlanSpendCeilingRefusedError) {
      throw new McpError(error.code, error.message, error.status, { stage: 'precondition', retryable: false, details: { spendCeiling: error.ceiling } });
    }
    throw error;
  }
}
