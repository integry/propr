import type { Knex } from 'knex';
import { parseDependsOnIssues, parseUnresolvedDependsOn, serializeDependsOnIssues } from '@propr/shared';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { loadPlanDependencyLinksReadback } from '../../config/configManagerPlanDependencyLinks.js';
import { listBlockedByIssues, type GitHubRequest, type PlanDependencyLinksResult } from '../planDependencyLinks.js';
import { epicQueueSchedule, getEpicExecutionQueue, hasExternalBlockersColumn, isSettled, ownedIssue, type EpicExecutionQueue } from './epicQueueState.js';
import { externalBlockerLabel, type EpicExternalBlocker } from './epicQueueSchedule.js';

/**
 * Reads the GitHub "blocked by" links of a graph epic's not-yet-started issues back into
 * the plan, so dependencies a person rewired on GitHub (or a block on an issue outside the
 * plan) take effect. Runs when the plan starts, and when it is resumed or an issue retried;
 * the recovery sweep only rechecks external blockers (`recheckExternalBlockers`).
 *
 * - A blocker that is an issue of the plan replaces the issue's stored prerequisites
 *   (`plan_issues.depends_on_issues` and the execution's `depends_on` together).
 * - A blocker outside the plan (another repository, or an issue that is not part of the
 *   plan) that is still open is stored as an external blocker; the issue does not start
 *   while one is listed.
 *
 * Safeguards: only a plan whose links were all written at publish is read back (otherwise
 * the database copy stays authoritative); a failed read of any issue changes nothing for
 * the whole plan in that pass; links that form a cycle change nothing and are reported.
 */

export type PlanDependencyReadbackStatus =
  | 'disabled' // plan_dependency_links_readback is off: nothing was read
  | 'not_authoritative' // the links were not written completely at publish: the database copy stays authoritative
  | 'nothing_to_read' // no unstarted issue to read
  | 'read_failed' // a read failed: nothing changed
  | 'cycle' // the links form a cycle: nothing changed
  | 'applied'; // the links were read and stored (possibly without any change)

export interface PlanDependencyReadbackResult {
  status: PlanDependencyReadbackStatus;
  /** Why the links were not applied, for a log or a response. */
  reason?: string;
  /** The issues of a cycle, in order (the first one repeats the cycle's start). */
  cycle?: number[];
  /** Issues whose stored prerequisites or external blockers changed. */
  changed?: number[];
  /** Applied: the prerequisites of every issue that was read. */
  dependsOn?: Map<number, number[]>;
  /** Applied: the open external blockers of every issue that was read. */
  externalBlockers?: Map<number, EpicExternalBlocker[]>;
}

export interface PlanDependencyReadbackOptions {
  database?: Knex;
  /** GitHub REST access; defaults to the installation credential. */
  request?: GitHubRequest;
  /** Overrides the instance setting (tests). */
  enabled?: boolean;
  /** At a plan start: the selected issues. Otherwise the execution's unstarted issues are read. */
  issues?: readonly number[];
}

interface PlanIssueRow { issue_number: number; status: string; depends_on_issues?: unknown }

const PENDING = 'pending';

function parseContext(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Whether the plan's GitHub links can be trusted as its dependencies: every link was written at
 * publish. A plan with no recorded link sync qualifies only when it records no dependency (links
 * were never needed); one that records dependencies but no sync never wrote them.
 */
export function planDependencyLinksAuthority(dependencyLinks: unknown, hasStoredDependencies: boolean):
  { authoritative: true } | { authoritative: false; reason: string } {
  const result = dependencyLinks as Partial<PlanDependencyLinksResult> | null | undefined;
  if (result && Array.isArray(result.links)) {
    const failed = result.links.filter(link => link?.status === 'failed').length;
    return failed
      ? { authoritative: false, reason: `${failed} GitHub "blocked by" link${failed === 1 ? ' was' : 's were'} not created at publish; the stored dependencies stay authoritative.` }
      : { authoritative: true };
  }
  return hasStoredDependencies
    ? { authoritative: false, reason: 'The plan\'s GitHub "blocked by" links were not recorded at publish; the stored dependencies stay authoritative.' }
    : { authoritative: true };
}

/** What get_plan reports about read-back: which copy of the dependencies is authoritative. */
export function summarizePlanDependencyReadback(context: { dependencyLinks?: unknown }, stored: { hasStoredDependencies: boolean; enabled: boolean }) {
  if (!stored.enabled) return { enabled: false, authoritative: 'database', reason: 'plan_dependency_links_readback is off.' };
  const authority = planDependencyLinksAuthority(context.dependencyLinks, stored.hasStoredDependencies);
  return authority.authoritative
    ? { enabled: true, authoritative: 'github', reason: null }
    : { enabled: true, authoritative: 'database', reason: authority.reason };
}

/**
 * get_plan: whether the plan's dependencies are read back from its GitHub links or the stored copy is
 * authoritative, and why. Null for a plan without published issues.
 */
export async function readPlanDependencyReadbackSummary(draftId: string, contextConfig: unknown, database: Knex = db) {
  const rows: Array<{ depends_on_issues?: unknown }> = await database('plan_issues').where({ draft_id: draftId }).select('depends_on_issues');
  if (!rows.length) return null;
  return summarizePlanDependencyReadback(parseContext(contextConfig), {
    hasStoredDependencies: rows.some(row => parseDependsOnIssues(row.depends_on_issues).length > 0),
    enabled: await loadPlanDependencyLinksReadback(),
  });
}

/** A cycle in the issue graph (issue -> prerequisites), as the issues along it with the first repeated; null when acyclic. */
export function findIssueCycle(edges: ReadonlyMap<number, readonly number[]>): number[] | null {
  const state = new Map<number, 'visiting' | 'done'>();
  const path: number[] = [];
  const visit = (issue: number): number[] | null => {
    state.set(issue, 'visiting');
    path.push(issue);
    for (const prerequisite of edges.get(issue) ?? []) {
      if (!edges.has(prerequisite)) continue;
      const seen = state.get(prerequisite);
      if (seen === 'visiting') return [...path.slice(path.indexOf(prerequisite)), prerequisite];
      if (seen === undefined) {
        const found = visit(prerequisite);
        if (found) return found;
      }
    }
    path.pop();
    state.set(issue, 'done');
    return null;
  };
  for (const issue of [...edges.keys()].sort((left, right) => left - right)) {
    if (state.has(issue)) continue;
    const found = visit(issue);
    if (found) return found;
  }
  return null;
}

/** The message naming a cycle: `#3 -> #5 -> #3`. */
export function describeIssueCycle(cycle: readonly number[]): string {
  return cycle.map(issue => `#${issue}`).join(' -> ');
}

const sameRepository = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const sameNumbers = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length && [...left].sort((a, b) => a - b).every((value, index) => value === [...right].sort((a, b) => a - b)[index]);
const sameBlockers = (left: readonly EpicExternalBlocker[], right: readonly EpicExternalBlocker[]) =>
  sameNumbers(left.map(blocker => blocker.id), right.map(blocker => blocker.id));

async function defaultRequest(): Promise<GitHubRequest> {
  const octokit = await getAuthenticatedOctokit();
  return (route, parameters) => octokit.request(route, parameters) as Promise<{ data: unknown }>;
}

/** The unstarted issues of an execution: unclaimed, unsettled, and pending in the plan. */
function unstartedQueueIssues(queue: EpicExecutionQueue, rows: readonly PlanIssueRow[]): number[] {
  const pending = new Set(rows.filter(row => row.status === PENDING).map(row => row.issue_number));
  return queue.items.filter(item => item.dispatchedAt === null && !isSettled(item) && pending.has(item.issueNumber)).map(item => item.issueNumber);
}

/**
 * Reads the "blocked by" links of the plan's unstarted issues and, when every read succeeded and
 * the result is acyclic, stores them. With an active graph execution (`queue`) its unclaimed rows
 * are updated in the same transaction. Never throws for a GitHub failure.
 */
export async function readBackPlanDependencyLinks(draftId: string, options: PlanDependencyReadbackOptions & { queue?: EpicExecutionQueue | null } = {}):
  Promise<PlanDependencyReadbackResult> {
  const database = options.database ?? db;
  if (!(options.enabled ?? await loadPlanDependencyLinksReadback())) return { status: 'disabled' };
  const draft = await database('task_drafts').where({ draft_id: draftId }).first('repository', 'context_config');
  if (!draft) return { status: 'nothing_to_read', reason: 'Plan not found.' };
  const rows: PlanIssueRow[] = await database('plan_issues').where({ draft_id: draftId })
    .select('issue_number', 'status', 'depends_on_issues').orderBy('id');
  const stored = new Map(rows.map(row => [row.issue_number, parseDependsOnIssues(row.depends_on_issues)]));
  const authority = planDependencyLinksAuthority(parseContext(draft.context_config).dependencyLinks, [...stored.values()].some(list => list.length > 0));
  if (!authority.authoritative) return { status: 'not_authoritative', reason: authority.reason };

  const pendingRows = new Set(rows.filter(row => row.status === PENDING).map(row => row.issue_number));
  const toRead = options.queue ? unstartedQueueIssues(options.queue, rows)
    : (options.issues ?? []).filter(issue => pendingRows.has(issue));
  if (!toRead.length) return { status: 'nothing_to_read' };

  const repository = String(draft.repository ?? options.queue?.repository ?? '');
  const [owner, repo] = repository.split('/');
  const planIssues = new Set(rows.map(row => row.issue_number));
  const dependsOn = new Map<number, number[]>();
  const externalBlockers = new Map<number, EpicExternalBlocker[]>();
  try {
    const request = options.request ?? await defaultRequest();
    for (const issue of toRead) {
      const blockers = await listBlockedByIssues(request, owner, repo, issue);
      const inPlan = (blocker: { repository: string; number: number }) => sameRepository(blocker.repository, repository) && planIssues.has(blocker.number);
      dependsOn.set(issue, [...new Set(blockers.filter(inPlan).map(blocker => blocker.number).filter(number => number !== issue))]);
      // A closed issue outside the plan no longer blocks anything.
      externalBlockers.set(issue, blockers.filter(blocker => !inPlan(blocker) && blocker.state !== 'closed')
        .map(({ repository: blockerRepository, number, id }) => ({ repository: blockerRepository, number, id })));
    }
  } catch (error) {
    const message = (error as Error).message;
    logger.warn({ draftId, repository, error: message },
      'Could not read the plan\'s GitHub "blocked by" links; scheduling keeps the stored dependencies');
    return { status: 'read_failed', reason: message };
  }

  const graph = new Map(stored);
  for (const [issue, prerequisites] of dependsOn) graph.set(issue, prerequisites);
  const cycle = findIssueCycle(graph);
  if (cycle) {
    logger.warn({ draftId, repository, cycle }, 'The plan\'s GitHub "blocked by" links form a cycle; scheduling keeps the stored dependencies');
    return { status: 'cycle', cycle, reason: `The GitHub "blocked by" links form a cycle: ${describeIssueCycle(cycle)}.` };
  }

  const changed = await storeReadBack(database, { draftId, rows, queue: options.queue ?? null, dependsOn, externalBlockers });
  if (changed.length) logger.info({ draftId, repository, changed }, 'Applied the plan\'s GitHub "blocked by" links to its unstarted issues');
  return { status: 'applied', changed, dependsOn, externalBlockers };
}

async function storeReadBack(database: Knex, input: { draftId: string; rows: readonly PlanIssueRow[]; queue: EpicExecutionQueue | null;
  dependsOn: ReadonlyMap<number, number[]>; externalBlockers: ReadonlyMap<number, EpicExternalBlocker[]> }): Promise<number[]> {
  const { draftId, rows, queue } = input;
  const changed = new Set<number>();
  const work = async (trx: Knex) => {
    for (const [issue, prerequisites] of input.dependsOn) {
      const row = rows.find(candidate => candidate.issue_number === issue);
      if (!row || sameNumbers(parseDependsOnIssues(row.depends_on_issues), prerequisites)) continue;
      // Only a still-unstarted issue is rewired; prerequisites that were never published are kept as recorded.
      const updated = await trx('plan_issues').where({ draft_id: draftId, issue_number: issue, status: PENDING })
        .update({ depends_on_issues: serializeDependsOnIssues(prerequisites, parseUnresolvedDependsOn(row.depends_on_issues)) });
      if (updated) changed.add(issue);
    }
    if (!queue || queue.mode !== 'graph') return;
    const external = await hasExternalBlockersColumn(trx);
    for (const item of queue.items) {
      const prerequisites = input.dependsOn.get(item.issueNumber);
      const blockers = input.externalBlockers.get(item.issueNumber);
      if (!prerequisites || !blockers) continue;
      if (sameNumbers(item.dependsOn, prerequisites) && sameBlockers(item.externalBlockers, blockers)) continue;
      const updated = await ownedIssue(trx, queue, item).whereNull('dispatched_at').where({ state: 'pending' })
        .update({ depends_on: JSON.stringify(prerequisites), ...(external ? { external_blockers: JSON.stringify(blockers) } : {}), updated_at: Date.now() });
      if (updated) changed.add(item.issueNumber);
    }
  };
  await ((database as Knex.Transaction).isTransaction ? work(database) : database.transaction(trx => work(trx)));
  return [...changed].sort((left, right) => left - right);
}

/**
 * Resume and retry: re-reads the links of an active graph execution's unstarted issues. A failure
 * is logged and leaves the stored dependencies in place; the caller drives the execution either way.
 */
export async function refreshGraphDependencyLinks(draftId: string, options: Omit<PlanDependencyReadbackOptions, 'issues'> = {}):
  Promise<PlanDependencyReadbackResult | null> {
  const database = options.database ?? db;
  try {
    const queue = await getEpicExecutionQueue(draftId, { database });
    if (!queue || queue.mode !== 'graph' || queue.status !== 'active') return null;
    return await readBackPlanDependencyLinks(draftId, { ...options, database, queue });
  } catch (error) {
    logger.warn({ draftId, error: (error as Error).message }, 'Failed to read back the plan\'s GitHub "blocked by" links');
    return null;
  }
}

/**
 * The sweep's recheck: unstarted graph issues whose only unmet prerequisites are open external
 * blockers get those blockers' states looked up (once per blocker per pass); closed ones are dropped,
 * so the issue starts on the drive that follows. A failed lookup keeps its blocker.
 */
export async function recheckExternalBlockers(queue: EpicExecutionQueue, options: { database?: Knex; request?: GitHubRequest } = {}): Promise<number[]> {
  if (queue.mode !== 'graph' || queue.status !== 'active') return [];
  const schedule = epicQueueSchedule(queue);
  const candidates = queue.items.filter(item => item.dispatchedAt === null && item.state === 'pending'
    && (schedule.waiting.get(item.issueNumber) ?? []).length === 0 && (schedule.waitingExternal.get(item.issueNumber) ?? []).length > 0);
  if (!candidates.length) return [];
  const database = options.database ?? db;
  const request = options.request ?? await defaultRequest();
  const closed = new Set<number>();
  const looked = new Set<number>();
  for (const blocker of candidates.flatMap(item => item.externalBlockers)) {
    if (looked.has(blocker.id)) continue;
    looked.add(blocker.id);
    const [owner, repo] = blocker.repository.split('/');
    try {
      const response = await request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: blocker.number });
      if ((response.data as { state?: unknown })?.state === 'closed') closed.add(blocker.id);
    } catch (error) {
      logger.warn({ draftId: queue.draftId, blocker: externalBlockerLabel(blocker), error: (error as Error).message },
        'Could not look up an external blocker of an epic issue; it keeps blocking');
    }
  }
  if (!closed.size) return [];
  const released: number[] = [];
  for (const item of candidates) {
    const remaining = item.externalBlockers.filter(blocker => !closed.has(blocker.id));
    if (remaining.length === item.externalBlockers.length) continue;
    const updated = await ownedIssue(database, queue, item).whereNull('dispatched_at')
      .where({ external_blockers: JSON.stringify(item.externalBlockers) })
      .update({ external_blockers: JSON.stringify(remaining), updated_at: Date.now() });
    if (updated && !remaining.length) released.push(item.issueNumber);
  }
  return released;
}
