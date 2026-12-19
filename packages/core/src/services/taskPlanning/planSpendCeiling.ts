/**
 * Plan spend ceiling: an optional bound, in USD, on what a plan may spend.
 *
 * The ceiling is the plan's own `context_config.maxPlanCostUsd`, or the instance
 * `default_max_plan_cost_usd` for a plan that sets none (0 or absent means none).
 * Before the plan dispatches an issue its spend (`readPlanSpend`'s total: model
 * cost plus the compute cost of the plan's runs) is compared with the ceiling. Once spend reaches it the issue is not dispatched and the plan is
 * paused with reason `spend_ceiling`; the pause is a guarded write, so however many
 * drivers (webhook, sweep, resume) observe the ceiling, one pause, one Inbox
 * notification and one journal event result. Running tasks and the review and fix
 * cycles of open pull requests are not touched: the ceiling only stops new issues.
 *
 * Under a ceiling, each dispatched issue's implementation run is capped at the
 * remaining plan budget when that is lower than its own cap (`planBudget`). Without one,
 * the dispatch clears any budget an earlier dispatch of the same issue stored, so a
 * cleared ceiling never keeps capping a restarted issue.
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
  /** The plan's total spend in USD (model and compute cost), or null when the plan is missing. */
  readSpend?: (draftId: string, database: Knex) => Promise<number | null>;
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
 * Delivers the owed notification of one spend-ceiling pause, then releases the obligation
 * (`pause_notification_pending`) of that same pause only. A failed delivery keeps it owed for
 * the recovery sweep; the notification's deduplication key (the plan and `pausedAt`) keeps a
 * repeated delivery to one card. `pausedAtValue` is `paused_at` as stored, to match that pause.
 */
async function deliverSpendCeilingNotification(pause: PlanSpendPause, pausedAtValue: unknown, database: Knex,
  notify: (pause: PlanSpendPause) => Promise<void>): Promise<boolean> {
  try {
    await notify(pause);
  } catch (error) {
    logger.warn({ draftId: pause.draftId, error: (error as Error).message }, 'Could not notify the plan owner of the spend-ceiling pause; the sweep retries');
    return false;
  }
  try {
    await database('task_drafts').where({ draft_id: pause.draftId, paused: true, pause_reason: PLAN_PAUSE_REASON_SPEND_CEILING,
      pause_notification_pending: true, paused_at: pausedAtValue as string }).update({ pause_notification_pending: false });
  } catch (error) {
    // Delivered; the sweep may deliver it again, which the deduplication key absorbs.
    logger.warn({ draftId: pause.draftId, error: (error as Error).message }, 'Could not record the spend-ceiling pause notification as delivered');
  }
  return true;
}

/**
 * Pauses the plan for its spend ceiling. Only the write that turns `paused` on records
 * the reason and the owed owner notification, journals the `plan` / `paused` event (in the
 * same transaction) and then notifies the owner; a plan already paused, manually or by an
 * earlier observer, is left as it is. A notification that fails stays owed and is retried by
 * `deliverPendingPlanSpendCeilingNotifications`. Returns whether this call paused the plan.
 */
export async function pausePlanForSpendCeiling(draftId: string, status: PlanSpendPauseDetails, deps: PlanSpendCeilingDeps = {}): Promise<boolean> {
  const database = deps.database ?? db;
  const pausedAt = new Date((deps.now ?? Date.now)()).toISOString();
  const details: PlanSpendPauseDetails = { spentUsd: status.spentUsd, ceilingUsd: status.ceilingUsd, source: status.source };
  const work = async (trx: Knex) => {
    const changed = await trx('task_drafts').where({ draft_id: draftId, paused: false }).update({ paused: true, paused_at: pausedAt,
      pause_reason: PLAN_PAUSE_REASON_SPEND_CEILING, pause_details: JSON.stringify(details), pause_notification_pending: true,
      updated_at: trx.fn.now() });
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
  await deliverSpendCeilingNotification({ draftId, pausedAt, draft, ...details }, pausedAt, database, deps.notify ?? notifySpendCeilingPause);
  return true;
}

/**
 * Delivers the owner notifications of spend-ceiling pauses still owed: a delivery that failed,
 * or a process that stopped between the pause and its notification. Run by the epic queue
 * recovery sweep. A pause younger than `graceMs` is left to the delivery that follows its write;
 * a plan resumed (or paused again by hand) since no longer owes one. Returns how many it delivered.
 */
export async function deliverPendingPlanSpendCeilingNotifications({ database = db, now = Date.now, graceMs = 60_000, notify, limit = 100 }:
  { database?: Knex; now?: () => number; graceMs?: number; notify?: (pause: PlanSpendPause) => Promise<void>; limit?: number } = {}): Promise<number> {
  const rows = await database('task_drafts').where({ paused: true, pause_reason: PLAN_PAUSE_REASON_SPEND_CEILING, pause_notification_pending: true })
    .orderBy('draft_id').limit(limit).select('draft_id', 'paused_at', 'pause_details', 'user_id', 'repository', 'name') as Array<{
      draft_id: string; paused_at: unknown; pause_details: unknown; user_id?: string | null; repository?: string | null; name?: string | null }>;
  let delivered = 0;
  for (const row of rows) {
    const pausedAtMs = row.paused_at instanceof Date ? row.paused_at.getTime() : Date.parse(String(row.paused_at));
    const details = parsePlanPauseDetails(row.pause_details);
    if (!Number.isFinite(pausedAtMs) || pausedAtMs > now() - graceMs || !details) continue;
    const pause: PlanSpendPause = { draftId: row.draft_id, pausedAt: new Date(pausedAtMs).toISOString(),
      draft: { user_id: row.user_id ?? null, repository: row.repository ?? null, name: row.name ?? null }, ...details };
    if (await deliverSpendCeilingNotification(pause, row.paused_at, database, notify ?? notifySpendCeilingPause)) delivered++;
  }
  return delivered;
}

type StartIssue<T> = (input: T) => Promise<void>;

/**
 * The guard every plan dispatch path calls before it claims an issue. Returns null when
 * the issue must not be dispatched (the spend reached the ceiling: the plan is now paused),
 * otherwise the start function to dispatch with. It passes the start `planBudgetUsd`: the
 * remaining plan budget under a ceiling, or null without one. The start stores it for the
 * issue's implementation run before it starts the issue; null clears a budget an earlier
 * dispatch of the issue stored (`labelPlanIssueForProcessing`).
 */
export async function gatePlanDispatch<T extends { repository: string; issueNumber: number; planBudgetUsd?: number | null }>(draftId: string,
  start: StartIssue<T>, deps: PlanSpendCeilingDeps = {}): Promise<StartIssue<T> | null> {
  const status = await readPlanSpendCeilingStatus(draftId, deps);
  if (status?.reached) {
    await pausePlanForSpendCeiling(draftId, status, deps);
    return null;
  }
  const planBudgetUsd = status ? status.remainingUsd : null;
  return input => start({ ...input, planBudgetUsd });
}
