import type { Knex } from 'knex';
import { parseExistingContextConfig, type TaskDraftConfig } from '@propr/core';
import { EPIC_ON_COMPLETE_REQUIRES_EPIC, EPIC_ON_COMPLETE_VALUES, isEpicOnComplete, type EpicOnComplete } from '@propr/shared';
import {
  buildNormalizedUltrafixUpdate,
  ULTRAFIX_GOAL_MAX,
  ULTRAFIX_GOAL_MIN,
  ULTRAFIX_MAX_CYCLES_MIN,
  validateRunUltrafixValue,
  validateUltrafixPayload,
  validateUltrafixValue
} from './planIssueRouteUtils.js';
import { parseMaxPlanCostUsd, PlanSpendCeilingValidationError } from './planSpendCeilingGate.js';
import { ultrafixRoleOptions, type UltrafixRoles, isUltrafixValidationMode, ultrafixValidationModeError, type UltrafixValidationMode } from '@propr/shared';

export class ExecutionSettingsValidationError extends Error {}
export class ExecutionSettingsContextConfigError extends Error {}

export type DraftExecutionConfig = Partial<TaskDraftConfig> & UltrafixRoles & {
  useEpic?: boolean;
  autoMerge?: boolean;
  /** What happens to the epic PR when the epic completes: `none` (default), `review` or `merge`. */
  epicOnComplete?: EpicOnComplete;
  runUltrafix?: boolean;
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  /**
   * When the plan's Ultrafix loops validate findings before a fix; passed on as the
   * `validate=` key of each pull request's automatic `/ultrafix`. Absent or null: the instance value.
   */
  ultrafixValidation?: UltrafixValidationMode | null;
  /** The plan spend ceiling in USD; absent or null means none (the instance default applies). */
  maxPlanCostUsd?: number | null;
};

function parseExecutionConfigRecord(contextConfig: unknown): Record<string, unknown> {
  if (!contextConfig) return {};
  if (typeof contextConfig !== 'string') {
    if (typeof contextConfig === 'object' && !Array.isArray(contextConfig)) {
      return { ...(contextConfig as Record<string, unknown>) };
    }
    throw new ExecutionSettingsContextConfigError('Failed to parse existing execution settings: context_config must be a JSON object');
  }

  try {
    const parsed = JSON.parse(contextConfig) as unknown;
    if (!parsed) return {};
    if (typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new ExecutionSettingsContextConfigError('Failed to parse existing execution settings: context_config must be a JSON object');
  } catch (error) {
    if (error instanceof ExecutionSettingsContextConfigError) throw error;
    throw new ExecutionSettingsContextConfigError(`Failed to parse existing execution settings: ${(error as Error).message}`);
  }
}

function parseOptionalBoolean(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ExecutionSettingsValidationError(`${fieldName} must be a boolean`);
  return value;
}

function parseOptionalEpicOnComplete(value: unknown): EpicOnComplete | undefined {
  if (value === undefined) return undefined;
  if (!isEpicOnComplete(value)) {
    throw new ExecutionSettingsValidationError(`epicOnComplete must be one of: ${EPIC_ON_COMPLETE_VALUES.join(', ')}`);
  }
  return value;
}

/**
 * Sets `epicOnComplete` when the request names it. A policy other than `none` is refused unless the
 * plan (after this update) uses an epic; a stored policy on a plan whose epic is turned off has no effect.
 */
function applyEpicOnComplete(config: DraftExecutionConfig, epicOnComplete: EpicOnComplete | undefined): DraftExecutionConfig {
  if (epicOnComplete === undefined) return config;
  if (epicOnComplete !== 'none' && config.useEpic !== true) throw new ExecutionSettingsValidationError(EPIC_ON_COMPLETE_REQUIRES_EPIC);
  return { ...config, epicOnComplete };
}

function validateUltrafixSettings(body: Record<string, unknown>): void {
  const runUltrafixError = validateRunUltrafixValue(body.runUltrafix, 'runUltrafix');
  if (runUltrafixError) throw new ExecutionSettingsValidationError(runUltrafixError);
  const ultrafixGoalError = validateUltrafixValue(body.ultrafixGoal, 'ultrafixGoal', {
    minimum: ULTRAFIX_GOAL_MIN,
    maximum: ULTRAFIX_GOAL_MAX
  });
  if (ultrafixGoalError) throw new ExecutionSettingsValidationError(ultrafixGoalError);
  const ultrafixMaxCyclesError = validateUltrafixValue(body.ultrafixMaxCycles, 'ultrafixMaxCycles', {
    minimum: ULTRAFIX_MAX_CYCLES_MIN
  });
  if (ultrafixMaxCyclesError) throw new ExecutionSettingsValidationError(ultrafixMaxCyclesError);
  const ultrafixPayloadError = validateUltrafixPayload({
    runUltrafix: body.runUltrafix as boolean | number | null | undefined,
    ultrafixGoal: body.ultrafixGoal as number | null | undefined,
    ultrafixMaxCycles: body.ultrafixMaxCycles as number | null | undefined,
    fieldNames: { run: 'runUltrafix', goal: 'ultrafixGoal', maxCycles: 'ultrafixMaxCycles' }
  });
  if (ultrafixPayloadError) throw new ExecutionSettingsValidationError(ultrafixPayloadError);
}

function applyOptionalExecutionBooleans(
  config: DraftExecutionConfig,
  existingConfig: DraftExecutionConfig,
  useEpic: boolean | undefined,
  autoMerge: boolean | undefined
): DraftExecutionConfig {
  if (useEpic !== undefined || existingConfig.useEpic !== undefined) config.useEpic = useEpic ?? existingConfig.useEpic;
  if (autoMerge !== undefined || existingConfig.autoMerge !== undefined) config.autoMerge = autoMerge ?? existingConfig.autoMerge;
  return config;
}

function resolveNextUltrafixConfig(
  existingConfig: DraftExecutionConfig,
  body: Record<string, unknown>
): Pick<DraftExecutionConfig, 'runUltrafix' | 'ultrafixGoal' | 'ultrafixMaxCycles'> {
  const hasUltrafixGoal = Object.prototype.hasOwnProperty.call(body, 'ultrafixGoal');
  const hasUltrafixMaxCycles = Object.prototype.hasOwnProperty.call(body, 'ultrafixMaxCycles');
  const hasRunUltrafix = Object.prototype.hasOwnProperty.call(body, 'runUltrafix');
  const clearAllUltrafixSettings = hasRunUltrafix && body.runUltrafix === null;
  const clearUltrafixGoal = hasUltrafixGoal && body.ultrafixGoal === null;
  const normalizedUltrafixUpdate = buildNormalizedUltrafixUpdate({
    runUltrafix: body.runUltrafix as boolean | number | null | undefined,
    ultrafixGoal: body.ultrafixGoal as number | null | undefined,
    ultrafixMaxCycles: body.ultrafixMaxCycles as number | null | undefined,
    hasRunUltrafix,
    hasUltrafixGoal,
    hasUltrafixMaxCycles,
    promoteRunUltrafixOnOverrides: false
  });
  const runUltrafix = normalizedUltrafixUpdate.runUltrafix !== undefined
    ? normalizedUltrafixUpdate.runUltrafix ?? undefined
    : existingConfig.runUltrafix;
  const ultrafixGoal = clearAllUltrafixSettings
    ? null
    : normalizedUltrafixUpdate.ultrafixGoal !== undefined ? normalizedUltrafixUpdate.ultrafixGoal : existingConfig.ultrafixGoal;
  const ultrafixMaxCycles = clearAllUltrafixSettings || (clearUltrafixGoal && !hasUltrafixMaxCycles)
    ? null
    : normalizedUltrafixUpdate.ultrafixMaxCycles !== undefined ? normalizedUltrafixUpdate.ultrafixMaxCycles : existingConfig.ultrafixMaxCycles;
  return { runUltrafix, ultrafixGoal, ultrafixMaxCycles };
}

export function buildUpdatedExecutionConfig(
  existingConfig: DraftExecutionConfig,
  body: Record<string, unknown>,
): DraftExecutionConfig {
  const useEpic = parseOptionalBoolean(body.useEpic, 'useEpic');
  const autoMerge = parseOptionalBoolean(body.autoMerge, 'autoMerge');
  const epicOnComplete = parseOptionalEpicOnComplete(body.epicOnComplete);
  validateUltrafixSettings(body);

  const nextUltrafixConfig = resolveNextUltrafixConfig(existingConfig, body);
  const hasUltrafixOverrides = nextUltrafixConfig.ultrafixGoal !== null && nextUltrafixConfig.ultrafixGoal !== undefined
    || nextUltrafixConfig.ultrafixMaxCycles !== null && nextUltrafixConfig.ultrafixMaxCycles !== undefined;

  if (nextUltrafixConfig.runUltrafix !== true && hasUltrafixOverrides) {
    throw new ExecutionSettingsValidationError('runUltrafix must be true when ultrafixGoal or ultrafixMaxCycles is set');
  }

  let roles: UltrafixRoles;
  try { roles = ultrafixRoleOptions(body); } catch (error) { throw new ExecutionSettingsValidationError((error as Error).message); }
  return applyEpicOnComplete(applyOptionalExecutionBooleans({
    ...existingConfig,
    ...nextUltrafixConfig,
    ...roles,
    ...resolveNextUltrafixValidation(existingConfig, body),
    ...resolveNextSpendCeiling(existingConfig, body)
  }, existingConfig, useEpic, autoMerge), epicOnComplete);
}

/** `ultrafixValidation`: absent keeps the stored mode; null clears it so the instance value applies. */
function resolveNextUltrafixValidation(existingConfig: DraftExecutionConfig, body: Record<string, unknown>): Pick<DraftExecutionConfig, 'ultrafixValidation'> {
  if (!Object.prototype.hasOwnProperty.call(body, 'ultrafixValidation')) {
    return existingConfig.ultrafixValidation !== undefined ? { ultrafixValidation: existingConfig.ultrafixValidation } : {};
  }
  const value = body.ultrafixValidation;
  if (value === null) return { ultrafixValidation: null };
  if (!isUltrafixValidationMode(value)) throw new ExecutionSettingsValidationError(ultrafixValidationModeError('ultrafixValidation', value));
  return { ultrafixValidation: value };
}

/** `maxPlanCostUsd`: absent keeps the stored ceiling; null or 0 clears it. */
function resolveNextSpendCeiling(existingConfig: DraftExecutionConfig, body: Record<string, unknown>): Pick<DraftExecutionConfig, 'maxPlanCostUsd'> {
  let next: number | null | undefined;
  try {
    next = parseMaxPlanCostUsd(body.maxPlanCostUsd);
  } catch (error) {
    if (error instanceof PlanSpendCeilingValidationError) throw new ExecutionSettingsValidationError(error.message);
    throw error;
  }
  if (next === undefined) return existingConfig.maxPlanCostUsd !== undefined ? { maxPlanCostUsd: existingConfig.maxPlanCostUsd } : {};
  return { maxPlanCostUsd: next };
}

export function mergeExecutionContextConfig(
  contextConfig: unknown,
  updatedConfig: DraftExecutionConfig
): DraftExecutionConfig {
  const merged: DraftExecutionConfig = {
    ...parseExecutionConfigRecord(contextConfig),
    ...updatedConfig,
  };
  // A cleared ceiling is not stored, so the instance default applies again.
  if (merged.maxPlanCostUsd === null) delete merged.maxPlanCostUsd;
  // A cleared validation mode is not stored either: the instance value applies again.
  if (merged.ultrafixValidation === null) delete merged.ultrafixValidation;
  return merged;
}

export function parseExistingExecutionConfig(contextConfig: unknown): DraftExecutionConfig {
  const parsedConfig = parseExistingContextConfig(contextConfig as TaskDraftConfig | string | null | undefined);
  if (parsedConfig) return parsedConfig as DraftExecutionConfig;
  return parseExecutionConfigRecord(contextConfig) as DraftExecutionConfig;
}

/**
 * Records the settings an implementation start actually runs with on the draft, through the same
 * merge as the execution settings route, so Planner Studio shows the most recent start's settings.
 * Only the keys present in `settings` change; pass `database` as a transaction to commit them with the start.
 */
export async function persistDraftExecutionSettings(
  database: Knex | Knex.Transaction,
  draftId: string,
  settings: Pick<DraftExecutionConfig, 'useEpic' | 'autoMerge' | 'epicOnComplete' | 'runUltrafix' | 'ultrafixGoal' | 'ultrafixMaxCycles' | 'ultrafixValidation' | keyof UltrafixRoles>
): Promise<DraftExecutionConfig | null> {
  const body = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
  if (!Object.keys(body).length) return null;
  const persist = async (trx: Knex.Transaction): Promise<DraftExecutionConfig | null> => {
    const draft = await trx('task_drafts').where({ draft_id: draftId }).first('context_config');
    if (!draft) return null;
    const updatedConfig = buildUpdatedExecutionConfig(parseExistingExecutionConfig(draft.context_config), body);
    const persistedConfig = mergeExecutionContextConfig(draft.context_config, updatedConfig);
    await trx('task_drafts').where({ draft_id: draftId })
      .update({ context_config: JSON.stringify(persistedConfig), updated_at: trx.fn.now() });
    return updatedConfig;
  };
  // MCP already owns the start transaction. REST starts have no outer transaction, so
  // acquire SQLite's write lock before reading context_config on the same connection.
  if (database.isTransaction) return persist(database as Knex.Transaction);
  return database.transaction(persist);
}
