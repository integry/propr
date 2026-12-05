/**
 * Plan spend ceiling: an optional bound, in USD, on what a plan may spend.
 *
 * The ceiling is the plan's own `context_config.maxPlanCostUsd`, or the instance
 * `default_max_plan_cost_usd` for a plan that sets none (0 or absent means none).
 * Before the plan dispatches an issue its spend (`readPlanSpend`) is compared with
 * the ceiling. Once spend reaches it the issue is not dispatched and the plan is
 * paused with reason `spend_ceiling`; the pause is a guarded write, so however many
 * drivers (webhook, sweep, resume) observe the ceiling, one pause, one Inbox
 * notification and one journal event result. Running tasks and the review and fix
 * cycles of open pull requests are not touched: the ceiling only stops new issues.
 *
 * Under a ceiling, each dispatched issue's implementation run is capped at the
 * remaining plan budget when that is lower than its own cap (`planBudget`).
 */

import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { getConfig } from '../../config/configStore.js';
import { formatUsd, parseCostCapUsd } from '../../budget/runCostCap.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { readPlanSpend } from './planSpend.js';

/** `task_drafts.pause_reason` of a pause made by the spend ceiling; a manual pause has none. */
export const PLAN_PAUSE_REASON_SPEND_CEILING = 'spend_ceiling';
/** Error code of a start or resume refused because the plan's spend reached its ceiling. */
export const PLAN_SPEND_CEILING_REACHED = 'PLAN_SPEND_CEILING_REACHED';

export type PlanSpendCeilingSource = 'plan' | 'instance_default';

export interface PlanSpendCeiling {
  ceilingUsd: number;
  /** `plan`: the plan's own `maxPlanCostUsd`; `instance_default`: `default_max_plan_cost_usd`. */
  source: PlanSpendCeilingSource;
}

export interface PlanSpendCeilingStatus extends PlanSpendCeiling {
  spentUsd: number;
  /** What the plan may still spend before the ceiling; 0 once it is reached. */
  remainingUsd: number;
  reached: boolean;
}

/** Recorded in `task_drafts.pause_details` by a spend-ceiling pause. */
export interface PlanSpendPauseDetails {
  spentUsd: number;
  ceilingUsd: number;
  source: PlanSpendCeilingSource;
}

export interface PlanSpendCeilingDeps {
  database?: Knex;
  now?: () => number;
  /** Instance `default_max_plan_cost_usd`. */
  loadInstanceCeiling?: () => Promise<unknown>;
  /** The plan's total spend in USD, or null when the plan is missing. */
  readSpend?: (draftId: string, database: Knex) => Promise<number | null>;
  /** Remembers the remaining plan budget of a dispatched issue for its implementation run. */
  storePlanBudget?: (repository: string, issueNumber: number, remainingUsd: number) => Promise<void>;
  /** Raises the owner's Inbox notification after a spend-ceiling pause. */
  notify?: (pause: PlanSpendPause) => Promise<void>;
}

export interface PlanSpendPause extends PlanSpendPauseDetails {
  draftId: string;
  pausedAt: string;
  draft: { user_id?: string | null; repository?: string | null; name?: string | null };
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

export function parseContextConfigRecord(value: unknown): Record<string, unknown> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The ceiling that applies: the plan's own, else the instance default, else none. */
export function resolvePlanSpendCeiling(contextConfig: unknown, instanceDefault: unknown): PlanSpendCeiling | null {
  const own = parseCostCapUsd(parseContextConfigRecord(contextConfig).maxPlanCostUsd, 'maxPlanCostUsd');
  if (own !== undefined) return { ceilingUsd: own, source: 'plan' };
  const fallback = parseCostCapUsd(instanceDefault, 'default_max_plan_cost_usd');
  return fallback !== undefined ? { ceilingUsd: fallback, source: 'instance_default' } : null;
}

/** Pure decision: may the plan dispatch another issue, and with what remaining budget. */
export function decidePlanSpendDispatch(spentUsd: number, ceiling: PlanSpendCeiling | null): { allowed: boolean; remainingUsd: number | null } {
  if (!ceiling) return { allowed: true, remainingUsd: null };
  const spent = Number.isFinite(spentUsd) && spentUsd > 0 ? spentUsd : 0;
  const remainingUsd = round(Math.max(0, ceiling.ceilingUsd - spent));
  return { allowed: spent < ceiling.ceilingUsd && remainingUsd > 0, remainingUsd };
}

/** The message of a refused start or resume, naming both amounts. */
export function planSpendCeilingMessage(spentUsd: number, ceilingUsd: number): string {
  return `This plan has spent ${formatUsd(spentUsd)}, which reached its spend ceiling of ${formatUsd(ceilingUsd)}. `
    + 'Raise or clear the ceiling (maxPlanCostUsd in the plan execution settings) to continue.';
}

/** Parses `task_drafts.pause_details`; null for a manual pause or a malformed value. */
export function parsePlanPauseDetails(value: unknown): PlanSpendPauseDetails | null {
  const record = parseContextConfigRecord(value);
  const spentUsd = Number(record.spentUsd), ceilingUsd = Number(record.ceilingUsd);
  if (!Number.isFinite(spentUsd) || !Number.isFinite(ceilingUsd)) return null;
  return { spentUsd, ceilingUsd, source: record.source === 'instance_default' ? 'instance_default' : 'plan' };
}

const defaultReadSpend = async (draftId: string, database: Knex): Promise<number | null> =>
  (await readPlanSpend(draftId, { database }))?.totalUsd ?? null;

/**
 * The plan's ceiling with its spend, or null when no ceiling applies (the spend is then
 * not read at all, so a plan without a ceiling costs one draft read per dispatch).
 */
export async function readPlanSpendCeilingStatus(draftId: string, deps: PlanSpendCeilingDeps = {}): Promise<PlanSpendCeilingStatus | null> {
  const database = deps.database ?? db;
  const draft = await database('task_drafts').where({ draft_id: draftId }).first('context_config');
  if (!draft) return null;
  const own = resolvePlanSpendCeiling(draft.context_config, undefined);
  const ceiling = own ?? resolvePlanSpendCeiling(undefined,
    await (deps.loadInstanceCeiling ?? (() => getConfig<unknown>('default_max_plan_cost_usd', 0)))());
  if (!ceiling) return null;
  const spentUsd = await (deps.readSpend ?? defaultReadSpend)(draftId, database);
  if (spentUsd === null) return null;
  const decision = decidePlanSpendDispatch(spentUsd, ceiling);
  return { ...ceiling, spentUsd: round(spentUsd), remainingUsd: decision.remainingUsd ?? 0, reached: !decision.allowed };
}

async function notifySpendCeilingPause(pause: PlanSpendPause): Promise<void> {
  const { notifyPlanSpendCeilingPause } = await import('./planSpendCeilingNotify.js');
  await notifyPlanSpendCeilingPause(pause);
}

/**
 * Pauses the plan for its spend ceiling. Only the write that turns `paused` on records
 * the reason, journals the `plan` / `paused` event (in the same transaction) and then
 * notifies the owner; a plan already paused, manually or by an earlier observer, is left
 * as it is. Returns whether this call paused the plan.
 */
export async function pausePlanForSpendCeiling(draftId: string, status: PlanSpendPauseDetails, deps: PlanSpendCeilingDeps = {}): Promise<boolean> {
  const database = deps.database ?? db;
  const pausedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const details: PlanSpendPauseDetails = { spentUsd: status.spentUsd, ceilingUsd: status.ceilingUsd, source: status.source };
  const work = async (trx: Knex) => {
    const changed = await trx('task_drafts').where({ draft_id: draftId, paused: false }).update({ paused: true, paused_at: pausedAt,
      pause_reason: PLAN_PAUSE_REASON_SPEND_CEILING, pause_details: JSON.stringify(details), updated_at: trx.fn.now() });
    if (!changed) return null;
    const draft = await trx('task_drafts').where({ draft_id: draftId }).first('user_id', 'repository', 'name') ?? {};
    if (typeof draft.repository === 'string' && draft.repository.includes('/')) {
      await appendRepositoryEvent(trx, { repository: draft.repository, domain: 'plan', type: 'paused', entityId: draftId, planId: draftId,
        payload: { reason: PLAN_PAUSE_REASON_SPEND_CEILING, ...details }, dedupeKey: `plan:${draftId}:paused:${pausedAt}`, occurredAt: pausedAt });
    }
    return draft as PlanSpendPause['draft'];
  };
  const draft = (database as Knex.Transaction).isTransaction ? await work(database) : await database.transaction(trx => work(trx));
  if (!draft) return false;
  logger.info({ draftId, ...details }, 'Plan paused: spend ceiling reached');
  try {
    await (deps.notify ?? notifySpendCeilingPause)({ draftId, pausedAt, draft, ...details });
  } catch (error) {
    logger.warn({ draftId, error: (error as Error).message }, 'Could not notify the plan owner of the spend-ceiling pause');
  }
  return true;
}

async function defaultStorePlanBudget(repository: string, issueNumber: number, remainingUsd: number): Promise<void> {
  const { storeIssuePlanBudget } = await import('../../budget/runCostCapStore.js');
  await storeIssuePlanBudget(repository, issueNumber, remainingUsd);
}

type StartIssue<T> = (input: T) => Promise<void>;

/**
 * The guard every plan dispatch path calls before it claims an issue. Returns null when
 * the issue must not be dispatched (the spend reached the ceiling: the plan is now paused),
 * otherwise the start function to dispatch with: unchanged without a ceiling, or one that
 * first stores the remaining plan budget for the issue's implementation run.
 */
export async function gatePlanDispatch<T extends { repository: string; issueNumber: number }>(draftId: string, start: StartIssue<T>,
  deps: PlanSpendCeilingDeps = {}): Promise<StartIssue<T> | null> {
  const status = await readPlanSpendCeilingStatus(draftId, deps);
  if (!status) return start;
  if (status.reached) {
    await pausePlanForSpendCeiling(draftId, status, deps);
    return null;
  }
  const store = deps.storePlanBudget ?? defaultStorePlanBudget;
  return async input => {
    await store(input.repository, input.issueNumber, status.remainingUsd);
    await start(input);
  };
}
