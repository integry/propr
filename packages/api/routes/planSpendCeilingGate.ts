import type { Response } from 'express';
import type { Knex } from 'knex';
import {
  db as coreDb, logger, MAX_RUN_COST_CAP_USD, PLAN_PAUSE_REASON_SPEND_CEILING, PLAN_SPEND_CEILING_REACHED, parseContextConfigRecord,
  parsePlanPauseDetails, planSpendCeilingMessage, readPlanSpendCeilingStatus, type PlanSpendCeilingStatus, type PlanSpendPauseDetails,
} from '@propr/core';

/** An invalid `maxPlanCostUsd` in a request. */
export class PlanSpendCeilingValidationError extends Error {
  readonly status = 400;
}

/** A start refused because the plan's spend already reached its ceiling. */
export class PlanSpendCeilingRefusedError extends Error {
  readonly status = 409;
  readonly code = PLAN_SPEND_CEILING_REACHED;
  constructor(readonly ceiling: PlanSpendCeilingStatus) {
    super(planSpendCeilingMessage(ceiling.spentUsd, ceiling.ceilingUsd));
    this.name = 'PlanSpendCeilingRefusedError';
  }
}

/** Answers a refused start (409 with both amounts) or an invalid `maxPlanCostUsd` (400); false for any other error. */
export function sendPlanSpendCeilingError(res: Response, error: unknown): boolean {
  if (error instanceof PlanSpendCeilingRefusedError) {
    res.status(error.status).json({ error: error.message, code: error.code, spendCeiling: error.ceiling });
    return true;
  }
  if (error instanceof PlanSpendCeilingValidationError) {
    res.status(error.status).json({ error: error.message });
    return true;
  }
  return false;
}

/**
 * Reads `maxPlanCostUsd` from a request: undefined when absent (keep the stored value),
 * null when it clears the ceiling (null or 0), otherwise the ceiling in USD.
 */
export function parseMaxPlanCostUsd(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === 0) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_RUN_COST_CAP_USD) {
    throw new PlanSpendCeilingValidationError(`maxPlanCostUsd must be a number from 0 (no ceiling) to ${MAX_RUN_COST_CAP_USD}`);
  }
  return value;
}

/** Stores the plan's own ceiling in its execution settings (`context_config.maxPlanCostUsd`); null removes it. */
export async function storePlanSpendCeiling(draftId: string, ceilingUsd: number | null, database: Knex = coreDb): Promise<void> {
  await database.transaction(async trx => {
    const draft = await trx('task_drafts').where({ draft_id: draftId }).first('context_config');
    if (!draft) return;
    const context = parseContextConfigRecord(draft.context_config);
    if (ceilingUsd === null) delete context.maxPlanCostUsd;
    else context.maxPlanCostUsd = ceilingUsd;
    await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(context), updated_at: trx.fn.now() });
  });
}

/**
 * Refuses a start of a plan whose spend already reached its ceiling, before anything is
 * dispatched. Returns the ceiling with the spend (null without a ceiling) otherwise.
 */
export async function assertPlanSpendBelowCeiling(draftId: string, database: Knex = coreDb): Promise<PlanSpendCeilingStatus | null> {
  const status = await readPlanSpendCeilingStatus(draftId, { database });
  if (status?.reached) throw new PlanSpendCeilingRefusedError(status);
  return status;
}

/**
 * A REST start's plan spend ceiling: stores `maxPlanCostUsd` when the request gives it, then refuses
 * a plan whose spend already reached its ceiling. Returns the ceiling with the spend (null without one).
 */
export async function applyRequestPlanSpendCeiling(draftId: string, maxPlanCostUsd: unknown): Promise<PlanSpendCeilingStatus | null> {
  const ceilingUsd = parseMaxPlanCostUsd(maxPlanCostUsd);
  if (ceilingUsd !== undefined) await storePlanSpendCeiling(draftId, ceilingUsd);
  return assertPlanSpendBelowCeiling(draftId);
}

/**
 * The ceiling with the spend for a plan read, or null without a ceiling; a failed read never
 * fails the plan read. `spentUsd`, when the read already has the plan's spend, avoids reading it twice.
 */
export async function readPlanSpendCeilingForResponse(draftId: string, database: Knex = coreDb, spentUsd?: number | null): Promise<PlanSpendCeilingStatus | null> {
  try {
    return await readPlanSpendCeilingStatus(draftId, { database, ...(typeof spentUsd === 'number' ? { readSpend: async () => spentUsd } : {}) });
  } catch (error) {
    logger.warn({ draftId, error: (error as Error).message }, 'Could not read the plan spend ceiling');
    return null;
  }
}

export interface PlanPauseAndCeiling {
  /** `spend_ceiling` for a pause made by the ceiling; null for a manual pause or a plan that is not paused. */
  pause_reason: string | null;
  /** The spend and the ceiling recorded by a spend-ceiling pause. */
  pause_details: PlanSpendPauseDetails | null;
  /** The ceiling that applies (the plan's own or the instance default) with the spend; null without one. */
  spendCeiling: PlanSpendCeilingStatus | null;
}

/** Why a plan is paused, and its spend ceiling, for the REST plan read and MCP `get_plan`. */
export async function readPlanPauseAndCeiling(draft: { draft_id: string; paused?: unknown; pause_reason?: unknown; pause_details?: unknown },
  database: Knex = coreDb, spentUsd?: number | null): Promise<PlanPauseAndCeiling> {
  const pauseReason = draft.paused && typeof draft.pause_reason === 'string' ? draft.pause_reason : null;
  return {
    pause_reason: pauseReason,
    pause_details: pauseReason === PLAN_PAUSE_REASON_SPEND_CEILING ? parsePlanPauseDetails(draft.pause_details) : null,
    spendCeiling: await readPlanSpendCeilingForResponse(draft.draft_id, database, spentUsd),
  };
}
