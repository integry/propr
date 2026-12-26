import type { Knex } from 'knex';
import type { Response } from 'express';
import {
  applyPlanDeferredGeneration, isOnPrerequisitesLanded, parseDeferredExecutionSettings, PlanDeferredGenerationError, PlanPrerequisiteError, readPlanDeferredGeneration,
  type DeferredStartRequester,
} from '@propr/core';

/** The deferred-generation fields of a plan response: the setting, the stored execution settings and the chain's progress. */
export function deferredGenerationFields(contextConfig: unknown): Record<string, unknown> {
  const state = readPlanDeferredGeneration(contextConfig);
  return { onPrerequisitesLanded: state.onPrerequisitesLanded, executionSettings: state.executionSettings, deferredGeneration: state.progress };
}

/**
 * The `onPrerequisitesLanded` and `executionSettings` fields of a REST plan update. Validates them now (throws a
 * `PlanDeferredGenerationError`) and returns what the update runs in its transaction, after the prerequisites: the
 * setting, or, when only the prerequisites change, the check that a deferred plan keeps one. The REST start chains
 * every issue (an epic or auto-merge), so `generate_and_start` needs one of them; it runs no parallel epic and a
 * graph advances only on merge, so `epicExecution: "parallel"` and a graph with `epicAdvanceOn: "terminal"` are refused when saved.
 */
export function parseDeferredGenerationUpdate(body: Record<string, unknown>, requestedBy: DeferredStartRequester) {
  const { onPrerequisitesLanded, executionSettings } = body;
  if (onPrerequisitesLanded !== undefined && !isOnPrerequisitesLanded(onPrerequisitesLanded)) {
    throw new PlanDeferredGenerationError('PLAN_DEFERRED_GENERATION_INVALID', 'onPrerequisitesLanded must be one of: none, generate, generate_and_start', 400);
  }
  const settings = executionSettings === undefined ? undefined : parseDeferredExecutionSettings(executionSettings);
  const changing = onPrerequisitesLanded !== undefined || settings !== undefined;
  return async (trx: Knex, draftId: string, prerequisitesChanged: boolean): Promise<void> => {
    if (!changing && !prerequisitesChanged) return;
    await applyPlanDeferredGeneration(trx, draftId, { ...(onPrerequisitesLanded !== undefined ? { onPrerequisitesLanded } : {}),
      ...(settings ? { executionSettings: settings } : {}), requestedBy, requireChaining: true });
  };
}

/** Answers a refused prerequisite change or deletion with its status, code and details; false for any other error. */
export function sendPrerequisiteError(res: Response, error: unknown): boolean {
  if (error instanceof PlanDeferredGenerationError) { res.status(error.status).json({ error: error.message, code: error.code }); return true; }
  if (!(error instanceof PlanPrerequisiteError)) return false;
  res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
  return true;
}
