import type { Knex } from 'knex';
import { logger, readPlanSpend, type PlanSpend } from '@propr/core';

/**
 * The plan's spend for a plan read (REST draft read, MCP `get_plan`): null
 * when the plan is missing or its spend could not be read, so a failed spend
 * read never fails the plan read itself.
 */
export async function readPlanSpendForResponse(draftId: string, database?: Knex): Promise<PlanSpend | null> {
  try {
    return await readPlanSpend(draftId, database ? { database } : {});
  } catch (error) {
    logger.warn({ draftId, error: (error as Error).message }, 'Could not read the plan spend');
    return null;
  }
}
