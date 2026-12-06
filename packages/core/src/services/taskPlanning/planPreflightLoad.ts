/**
 * Loads what the plan start preflight decides on (the plan items, every plan issue with
 * its state and prerequisites, and the settings), runs the pure check, and records an
 * acknowledged override in the repository journal.
 */
import type { Knex } from 'knex';
import { parseDependsOnIssues, parseUnresolvedDependsOn } from '@propr/shared';
import { db } from '../../db/connection.js';
import { getConfig } from '../../config/configStore.js';
import { loadPlanUnattendedMaxIssues } from '../../config/configManagerUltrafix.js';
import { parseCostCapUsd } from '../../budget/runCostCap.js';
import { appendRepositoryEvent, type RepositoryEventAppendResult } from '../repositoryEventJournal.js';
import {
  planPreflightMode, runPlanPreflight,
  type PlanPreflightIssue, type PlanPreflightItem, type PlanPreflightMode, type PlanPreflightResult,
} from './planPreflight.js';

/** A preflight result with what it was computed for. */
export interface PlanPreflightReport extends PlanPreflightResult {
  /** The selected issues and the execution mode the result applies to. */
  assumes: { issues: number[]; executionMode: PlanPreflightMode };
}

interface PlanIssueRow { issue_number: number; status: string; depends_on_issues?: unknown; plan_item_id?: string | null; id?: number }

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); } catch { return null; }
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  const parsed = parseJson(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/** Plan item bodies by published issue number; an item without one is matched through its plan item id. */
export function planPreflightItems(planJson: unknown, issues: readonly PlanIssueRow[]): PlanPreflightItem[] {
  const entries = parseJson(planJson);
  if (!Array.isArray(entries)) return [];
  const issueByItemId = new Map(issues.filter(row => typeof row.plan_item_id === 'string' && row.plan_item_id)
    .map(row => [row.plan_item_id as string, row.issue_number]));
  return entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const { id, body, issue_number: issueNumber } = entry as { id?: unknown; body?: unknown; issue_number?: unknown };
    const number = typeof issueNumber === 'number' ? issueNumber : typeof id === 'string' ? issueByItemId.get(id) : undefined;
    return number === undefined ? [] : [{ issueNumber: number, body: typeof body === 'string' ? body : '' }];
  });
}

function preflightIssues(rows: readonly PlanIssueRow[]): PlanPreflightIssue[] {
  return rows.map(row => ({
    issueNumber: Number(row.issue_number), status: String(row.status),
    dependsOn: parseDependsOnIssues(row.depends_on_issues), unpublishedDependsOn: parseUnresolvedDependsOn(row.depends_on_issues),
  }));
}

/**
 * Runs the preflight for a start of `selected` issues (default: every pending issue) of a plan.
 * `mode` defaults to the plan's own execution settings, as an epic when it sets none.
 */
export async function evaluatePlanPreflight(draftId: string, options: {
  selected?: readonly number[]; mode?: PlanPreflightMode; database?: Knex;
  /** A cycle the start's read-back of the GitHub "blocked by" links found. */
  dependencyCycle?: readonly number[] | null;
} = {}): Promise<PlanPreflightReport | null> {
  const database = options.database ?? db;
  const draft = await database('task_drafts').where({ draft_id: draftId }).first('plan_json', 'context_config');
  if (!draft) return null;
  const rows: PlanIssueRow[] = await database('plan_issues').where({ draft_id: draftId })
    .select('id', 'issue_number', 'status', 'depends_on_issues', 'plan_item_id').orderBy('id');
  const context = objectOrEmpty(draft.context_config);
  const selected = options.selected ? [...options.selected] : rows.filter(row => row.status === 'pending').map(row => Number(row.issue_number));
  // A plan set to auto-merge without an epic starts as an auto-merge chain; anything else is assessed as an epic.
  const autoMergeOnly = context.useEpic === false && context.autoMerge === true;
  const mode = options.mode ?? planPreflightMode({ useEpic: !autoMergeOnly,
    epicExecution: typeof context.epicExecution === 'string' ? context.epicExecution : null });
  const [maxIssues, instanceCeiling] = await Promise.all([
    loadPlanUnattendedMaxIssues(), getConfig<unknown>('default_max_plan_cost_usd', 0),
  ]);
  const result = runPlanPreflight({
    items: planPreflightItems(draft.plan_json, rows), selected, issues: preflightIssues(rows), mode, dependencyCycle: options.dependencyCycle,
    settings: {
      maxIssues,
      planSpendCeilingUsd: parseCostCapUsd(context.maxPlanCostUsd, 'maxPlanCostUsd') ?? null,
      instanceSpendCeilingUsd: parseCostCapUsd(instanceCeiling, 'default_max_plan_cost_usd') ?? null,
    },
  });
  return { ...result, assumes: { issues: selected, executionMode: mode } };
}

/** Plans that are published (they have issues) and not finished get a preflight on read. */
const FINISHED_PLAN_STATUSES = new Set(['merged', 'failed']);

/** The preflight a plan read reports: null for unpublished or finished plans, or when nothing is pending. */
export async function readPlanPreflight(draftId: string, status: unknown, database: Knex = db): Promise<PlanPreflightReport | null> {
  if (typeof status === 'string' && FINISHED_PLAN_STATUSES.has(status)) return null;
  const report = await evaluatePlanPreflight(draftId, { database });
  return report && report.assumes.issues.length ? report : null;
}

/**
 * Records, as a `plan` / `preflight_acknowledged` journal event, that a start went ahead
 * despite preflight errors: which error codes (and issues) were acknowledged, and by whom.
 */
export async function recordPlanPreflightAcknowledged(params: {
  draftId: string; repository: string; report: PlanPreflightResult; acknowledgedBy: string; source: 'mcp' | 'rest';
  issues: readonly number[]; database?: Knex;
}): Promise<RepositoryEventAppendResult> {
  const { report } = params;
  return appendRepositoryEvent(params.database ?? db, {
    repository: params.repository, domain: 'plan', type: 'preflight_acknowledged', entityId: params.draftId, planId: params.draftId,
    payload: {
      codes: [...new Set(report.errors.map(entry => entry.code))],
      errorIssues: [...new Set(report.errors.flatMap(entry => entry.issueNumber === null ? [] : [entry.issueNumber]))].slice(0, 50),
      warningCodes: [...new Set(report.warnings.map(entry => entry.code))],
      issueCount: params.issues.length,
      acknowledgedBy: params.acknowledgedBy, source: params.source,
    },
    dedupeKey: null,
  });
}
