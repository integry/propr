import type { Knex } from 'knex';
import { parseDependsOnIssues, parseUnresolvedDependsOn, parseStoredExternalIssueRefs, serializeDependsOnIssues } from '@propr/shared';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { loadPlanDependencyLinksReadback } from '../../config/configManagerPlanDependencyLinks.js';
import { listBlockedByIssues, type GitHubRequest, type PlanDependencyLinksResult } from '../planDependencyLinks.js';
import { epicQueueSchedule, getEpicExecutionQueue, hasExternalBlockersColumn, isSettled, ownedIssue, parseExternalBlockers, type EpicExecutionQueue, type EpicQueueIssue } from './epicQueueState.js';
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
 * The context_config key recording that a plan's GitHub links were read back successfully. A plan published
 * without dependencies has no link sync to show it is authoritative, and its first read-back may import
 * dependencies; this record keeps it authoritative afterwards. A new publication drops it.
 */
export const DEPENDENCY_LINKS_READBACK_KEY = 'dependencyLinksReadback';

/** Whether the plan's context records a successful read-back (see DEPENDENCY_LINKS_READBACK_KEY). */
export function hasDependencyLinksReadback(context: Record<string, unknown>): boolean {
  const record = context[DEPENDENCY_LINKS_READBACK_KEY];
  return Boolean(record && typeof record === 'object' && (record as { authoritative?: unknown }).authoritative === true);
}

/**
 * Whether the plan's GitHub links can be trusted as its dependencies: every link was written at
 * publish. A plan with no recorded link sync qualifies when it records no dependency (links were
 * never needed) or when an earlier read-back of it succeeded (the dependencies it records were read
 * from GitHub); one that records dependencies but neither never wrote them.
 */
export function planDependencyLinksAuthority(dependencyLinks: unknown, hasStoredDependencies: boolean, readBackBefore = false):
  { authoritative: true } | { authoritative: false; reason: string } {
  const result = dependencyLinks as Partial<PlanDependencyLinksResult> | null | undefined;
  if (result && Array.isArray(result.links)) {
    const failed = result.links.filter(link => link?.status === 'failed').length;
    return failed
      ? { authoritative: false, reason: `${failed} GitHub "blocked by" link${failed === 1 ? ' was' : 's were'} not created at publish; the stored dependencies stay authoritative.` }
      : { authoritative: true };
  }
  return hasStoredDependencies && !readBackBefore
    ? { authoritative: false, reason: 'The plan\'s GitHub "blocked by" links were not recorded at publish; the stored dependencies stay authoritative.' }
    : { authoritative: true };
}

/** What get_plan reports about read-back: which copy of the dependencies is authoritative. */
export function summarizePlanDependencyReadback(context: Record<string, unknown>, stored: { hasStoredDependencies: boolean; enabled: boolean }) {
  if (!stored.enabled) return { enabled: false, authoritative: 'database', reason: 'plan_dependency_links_readback is off.' };
  const authority = planDependencyLinksAuthority(context.dependencyLinks, stored.hasStoredDependencies, hasDependencyLinksReadback(context));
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
    hasStoredDependencies: rows.some(row => parseDependsOnIssues(row.depends_on_issues).length > 0 || parseStoredExternalIssueRefs(row.depends_on_issues).length > 0),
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
const blockerKey = (blocker: Pick<EpicExternalBlocker, 'repository' | 'number'>) => `${blocker.repository.toLowerCase()}#${blocker.number}`;
const blockerSignature = (blocker: EpicExternalBlocker) => JSON.stringify([blockerKey(blocker), blocker.id, blocker.declared === true]);
function sameBlockers(left: readonly EpicExternalBlocker[], right: readonly EpicExternalBlocker[]): boolean {
  const expected = right.map(blockerSignature).sort();
  return left.length === right.length && left.map(blockerSignature).sort().every((signature, index) => signature === expected[index]);
}

async function readDeclaredBlocker(ref: { repository: string; number: number }, request?: GitHubRequest): Promise<EpicExternalBlocker | null> {
  const unknown: EpicExternalBlocker = { ...ref, id: null, declared: true };
  // New foreign references require caller authority. Denied/unknown remains held.
  if (!request) return unknown;
  try {
    const [owner, repo] = ref.repository.split('/');
    const { data } = await request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: ref.number });
    const issue = data as { id?: unknown; state?: unknown; pull_request?: unknown };
    if (!issue?.pull_request && typeof issue?.id === 'number' && Number.isSafeInteger(issue.id) && issue.id > 0) {
      if (issue.state === 'closed') return null;
      if (issue.state === 'open') return { ...ref, id: issue.id, declared: true };
    }
  } catch { /* Denied or unknown remains a blocker, without leaking the read failure. */ }
  return unknown;
}

/** A local declaration is never erased by a missing native link, denied read, or disabled read-back. */
async function declaredExternalBlockers(rows: readonly PlanIssueRow[], selected: readonly number[], repository: string,
  { request, queue }: { request?: GitHubRequest; queue?: EpicExecutionQueue | null }): Promise<Map<number, EpicExternalBlocker[]>> {
  const result = new Map<number, EpicExternalBlocker[]>();
  const observations = new Map<string, EpicExternalBlocker | null>();
  for (const row of rows) {
    if (!selected.includes(row.issue_number)) continue;
    const refs = parseStoredExternalIssueRefs(row.depends_on_issues);
    if (!refs.length) continue;
    const pending: EpicExternalBlocker[] = [];
    for (const ref of refs) {
      const inPlan = sameRepository(ref.repository, repository) && rows.some(other => other.issue_number === ref.number);
      if (inPlan && ref.number !== row.issue_number) continue; // already an explicit internal merge prerequisite
      if (inPlan) { pending.push({ ...ref, id: null, declared: true }); continue; } // self-reference stays held
      const key = blockerKey(ref);
      // A background refresh lacks caller authority. Preserve the active execution's known
      // identity, or its prior confirmed-closed absence, rather than resetting it to unknown.
      if (queue && !request) {
        const previous = queue.items.find(item => item.issueNumber === row.issue_number)?.externalBlockers.find(blocker => blockerKey(blocker) === key);
        if (previous) pending.push({ ...previous, declared: true });
        continue;
      }
      if (!observations.has(key)) observations.set(key, await readDeclaredBlocker(ref, request));
      const blocker = observations.get(key);
      if (blocker) pending.push(blocker);
    }
    result.set(row.issue_number, pending);
  }
  return result;
}


async function defaultRequest(): Promise<GitHubRequest> {
  const octokit = await getAuthenticatedOctokit();
  return (route, parameters) => octokit.request(route, parameters) as Promise<{ data: unknown }>;
}

/** The unstarted issues of an execution: unclaimed, unsettled, and pending in the plan. */
function unstartedQueueIssues(queue: EpicExecutionQueue, rows: readonly PlanIssueRow[]): number[] {
  const pending = new Set(rows.filter(row => row.status === PENDING).map(row => row.issue_number));
  return queue.items.filter(item => item.dispatchedAt === null && !isSettled(item) && pending.has(item.issueNumber)).map(item => item.issueNumber);
}

async function readNativeDependencies({ repository, rows, toRead, declared, request }: { repository: string; rows: readonly PlanIssueRow[]; toRead: number[]; declared: ReadonlyMap<number, EpicExternalBlocker[]>; request: GitHubRequest }) {
  const [owner, repo] = repository.split('/');
  const planIssues = new Set(rows.map(row => row.issue_number));
  const dependsOn = new Map<number, number[]>();
  const externalBlockers = new Map<number, EpicExternalBlocker[]>();
  for (const issue of toRead) {
    const blockers = await listBlockedByIssues(request, owner, repo, issue);
    const inPlan = (blocker: { repository: string; number: number }) => sameRepository(blocker.repository, repository) && planIssues.has(blocker.number);
    const refs = parseStoredExternalIssueRefs(rows.find(row => row.issue_number === issue)?.depends_on_issues);
    const declaredKeys = new Set(refs.map(blockerKey));
    const declaredInPlan = refs.filter(inPlan).map(ref => ref.number).filter(number => number !== issue);
    dependsOn.set(issue, [...new Set([...blockers.filter(inPlan).map(blocker => blocker.number).filter(number => number !== issue), ...declaredInPlan])]);
    // Native-only links may be rewired; explicit declarations use their separate authorized observations.
    const external = blockers.filter(blocker => !inPlan(blocker) && blocker.state !== 'closed' && !declaredKeys.has(blockerKey(blocker)))
      .map(({ repository: blockerRepository, number, id }): EpicExternalBlocker => ({ repository: blockerRepository, number, id }));
    // An explicit rejected/unknown lookup remains held, even if a native link disappeared.
    for (const blocker of declared.get(issue) ?? []) {
      const existing = external.findIndex(other => blockerKey(other) === blockerKey(blocker));
      if (existing < 0) external.push(blocker);
      else external[existing] = blocker;
    }
    externalBlockers.set(issue, external);
  }
  return { dependsOn, externalBlockers };
}

function storedDependencyAuthority(context: Record<string, unknown>, stored: ReadonlyMap<number, number[]>, rows: readonly PlanIssueRow[]) {
  return planDependencyLinksAuthority(context.dependencyLinks, [...stored.values()].some(list => list.length > 0) ||
    rows.some(row => parseStoredExternalIssueRefs(row.depends_on_issues).length > 0), hasDependencyLinksReadback(context));
}

/**
 * Reads the "blocked by" links of the plan's unstarted issues and, when every read succeeded and
 * the result is acyclic, stores them. With an active graph execution (`queue`) its unclaimed rows
 * are updated in the same transaction. Never throws for a GitHub failure.
 */
export async function readBackPlanDependencyLinks(draftId: string, options: PlanDependencyReadbackOptions & { queue?: EpicExecutionQueue | null } = {}):
  Promise<PlanDependencyReadbackResult> {
  const database = options.database ?? db;
  const enabled = options.enabled ?? await loadPlanDependencyLinksReadback();
  const draft = await database('task_drafts').where({ draft_id: draftId }).first('repository', 'context_config');
  if (!draft) return enabled ? { status: 'nothing_to_read', reason: 'Plan not found.' } : { status: 'disabled' };
  const rows: PlanIssueRow[] = await database('plan_issues').where({ draft_id: draftId })
    .select('issue_number', 'status', 'depends_on_issues').orderBy('id');
  const stored = new Map(rows.map(row => [row.issue_number, parseDependsOnIssues(row.depends_on_issues)]));
  const context = parseContext(draft.context_config);
  const pendingRows = new Set(rows.filter(row => row.status === PENDING).map(row => row.issue_number));
  const toRead = options.queue ? unstartedQueueIssues(options.queue, rows)
    : (options.issues ?? []).filter(issue => pendingRows.has(issue));
  const repository = String(draft.repository ?? options.queue?.repository ?? '');
  const declared = await declaredExternalBlockers(rows, toRead, repository, options);
  const fallback = async (result: PlanDependencyReadbackResult): Promise<PlanDependencyReadbackResult> => {
    // Native authority may be unavailable, but an explicitly authorized recheck still updates
    // the local declaration's queue state without touching any numeric prerequisites or authority.
    if (options.queue && options.request && declared.size) {
      const changed = await storeDeclaredRefresh(database, draftId, options.queue, declared);
      return { ...result, changed, externalBlockers: declared };
    }
    return { ...result, ...(declared.size ? { externalBlockers: declared } : {}) };
  };
  if (!enabled) return fallback({ status: 'disabled' });
  const authority = storedDependencyAuthority(context, stored, rows);
  if (!authority.authoritative) return fallback({ status: 'not_authoritative', reason: authority.reason });
  if (!toRead.length) return { status: 'nothing_to_read' };
  let native: Awaited<ReturnType<typeof readNativeDependencies>>;
  try {
    native = await readNativeDependencies({ repository, rows, toRead, declared, request: options.request ?? await defaultRequest() });
  } catch (error) {
    const message = (error as Error).message;
    logger.warn({ draftId, repository, error: message },
      'Could not read the plan\'s GitHub "blocked by" links; scheduling keeps the stored dependencies');
    return fallback({ status: 'read_failed', reason: message });
  }

  const { dependsOn, externalBlockers } = native;
  const graph = new Map(stored);
  for (const [issue, prerequisites] of dependsOn) graph.set(issue, prerequisites);
  const cycle = findIssueCycle(graph);
  if (cycle) {
    logger.warn({ draftId, repository, cycle }, 'The plan\'s GitHub "blocked by" links form a cycle; scheduling keeps the stored dependencies');
    return fallback({ status: 'cycle', cycle, reason: `The GitHub "blocked by" links form a cycle: ${describeIssueCycle(cycle)}.` });
  }

  const changed = await storeReadBack(database, { draftId, rows, queue: options.queue ?? null, dependsOn, externalBlockers });
  if (changed.length) logger.info({ draftId, repository, changed }, 'Applied the plan\'s GitHub "blocked by" links to its unstarted issues');
  return { status: 'applied', changed, dependsOn, externalBlockers };
}

/** Refresh only external declaration observations if the native dependency graph cannot be read. */
async function storeDeclaredRefresh(database: Knex, draftId: string, queue: EpicExecutionQueue,
  declared: ReadonlyMap<number, EpicExternalBlocker[]>): Promise<number[]> {
  const work = async (trx: Knex) => {
    const locked = await lockExecution(trx, draftId, queue);
    if (!locked || !await hasExternalBlockersColumn(trx)) return [];
    const changed: number[] = [];
    for (const [number, blockers] of declared) {
      if (!locked.eligible.has(number)) continue;
      const item = locked.current.items.find(candidate => candidate.issueNumber === number);
      const previous = queue.items.find(candidate => candidate.issueNumber === number);
      if (!item || !previous || !sameBlockers(item.externalBlockers, previous.externalBlockers)) continue;
      const keys = new Set(parseStoredExternalIssueRefs(locked.rows.find(row => row.issue_number === number)?.depends_on_issues).map(blockerKey));
      const next = [...item.externalBlockers.filter(blocker => !keys.has(blockerKey(blocker))), ...blockers];
      if (sameBlockers(next, item.externalBlockers)) continue;
      const updated = await ownedIssue(trx, locked.current, item).whereNull('dispatched_at').where({ state: 'pending' })
        .update({ external_blockers: JSON.stringify(next), updated_at: Date.now() });
      if (updated) changed.push(number);
    }
    return changed;
  };
  return (database as Knex.Transaction).isTransaction ? work(database) : database.transaction(trx => work(trx));
}

/** Thrown inside the store transaction to roll back an issue whose two representations could not both change. */
class ReadBackConflict extends Error {}

/**
 * Stores what was read. Without an execution (a plan start) only the plan rows of still-pending issues change.
 * With one, the execution row is locked as the scheduler's claim locks it, and the execution and plan rows are
 * read again under that lock: an issue claimed, started or settled while the links were read keeps both its
 * plan prerequisites and its execution prerequisites; an issue still unstarted gets both, or (on a conflict
 * that the lock cannot rule out) the whole pass changes nothing.
 */
async function storeReadBack(database: Knex, input: { draftId: string; rows: readonly PlanIssueRow[]; queue: EpicExecutionQueue | null;
  dependsOn: ReadonlyMap<number, number[]>; externalBlockers: ReadonlyMap<number, EpicExternalBlocker[]> }): Promise<number[]> {
  const { draftId, queue } = input;
  const changed = new Set<number>();
  const work = async (trx: Knex) => {
    changed.clear();
    const locked = queue ? await lockExecution(trx, draftId, queue) : null;
    if (queue && !locked) return;
    const scope: StoreScope = { trx, draftId, rows: locked?.rows ?? input.rows, current: locked?.current ?? null,
      external: locked ? await hasExternalBlockersColumn(trx) : false };
    for (const [issue, prerequisites] of input.dependsOn) {
      if (locked && !locked.eligible.has(issue)) continue;
      // A caller-authorized closure or denial may have changed an observation while native
      // reads were in flight. A background refresh must not restore its stale snapshot.
      if (locked && queue) {
        const previous = queue.items.find(item => item.issueNumber === issue);
        const now = locked.current.items.find(item => item.issueNumber === issue);
        if (!previous || !now || !sameBlockers(previous.externalBlockers, now.externalBlockers)) continue;
      }
      if (await storeIssue(scope, issue, prerequisites, input.externalBlockers.get(issue) ?? [])) changed.add(issue);
    }
    await recordReadBack(trx, draftId);
  };
  try {
    await ((database as Knex.Transaction).isTransaction ? work(database) : database.transaction(trx => work(trx)));
  } catch (error) {
    if (!(error instanceof ReadBackConflict)) throw error;
    logger.warn({ draftId, error: error.message }, 'A plan issue started while its GitHub "blocked by" links were stored; nothing changed');
    return [];
  }
  return [...changed].sort((left, right) => left - right);
}

type StoreScope = { trx: Knex; draftId: string; rows: readonly PlanIssueRow[]; current: EpicExecutionQueue | null; external: boolean };

/**
 * One read issue: its execution row (when there is an execution) and its plan row. The execution row changes first;
 * when it cannot, the plan row is left alone, and a plan row that cannot follow a changed execution row undoes both.
 * Returns whether anything changed.
 */
async function storeIssue({ trx, draftId, rows, current, external }: StoreScope, issue: number, prerequisites: number[],
  blockers: EpicExternalBlocker[]): Promise<boolean> {
  const item = current?.items.find(candidate => candidate.issueNumber === issue && candidate.dispatchedAt === null && !isSettled(candidate));
  if (current && !item) return false;
  let changed = false;
  if (item && !(sameNumbers(item.dependsOn, prerequisites) && sameBlockers(item.externalBlockers, blockers))) {
    const updated = await ownedIssue(trx, current!, item).whereNull('dispatched_at').where({ state: 'pending' })
      .update({ depends_on: JSON.stringify(prerequisites), ...(external ? { external_blockers: JSON.stringify(blockers) } : {}), updated_at: Date.now() });
    // Claimed although the lock is held: the plan row must not change alone.
    if (!updated) return false;
    changed = true;
  }
  const row = rows.find(candidate => candidate.issue_number === issue);
  if (!row || sameNumbers(parseDependsOnIssues(row.depends_on_issues), prerequisites)) return changed;
  // Only a still-unstarted issue is rewired; prerequisites that were never published are kept as recorded.
  const updated = await trx('plan_issues').where({ draft_id: draftId, issue_number: issue, status: PENDING })
    .update({ depends_on_issues: serializeDependsOnIssues(prerequisites, parseUnresolvedDependsOn(row.depends_on_issues), parseStoredExternalIssueRefs(row.depends_on_issues)) });
  // The execution row changed but the plan row did not: undo both.
  if (!updated && item) throw new ReadBackConflict(`Issue #${issue} changed while its links were stored.`);
  return changed || updated > 0;
}

/**
 * Locks an active graph execution's row (as the scheduler's claim does) and reads it and the plan rows again
 * under the lock; null when the execution is no longer the plan's active graph one.
 */
async function lockExecution(trx: Knex, draftId: string, queue: EpicExecutionQueue):
  Promise<{ current: EpicExecutionQueue; rows: PlanIssueRow[]; eligible: Set<number> } | null> {
  const locked = await trx('epic_execution_queues').where({ draft_id: draftId, execution_id: queue.executionId, status: 'active' })
    .forUpdate().first('draft_id');
  if (!locked) return null;
  const current = await getEpicExecutionQueue(draftId, { database: trx });
  if (current?.executionId !== queue.executionId || current.mode !== 'graph') return null;
  const rows: PlanIssueRow[] = await trx('plan_issues').where({ draft_id: draftId }).forUpdate()
    .select('issue_number', 'status', 'depends_on_issues').orderBy('id');
  return { current, rows, eligible: new Set(unstartedQueueIssues(current, rows)) };
}

/**
 * Records a successful read-back on a plan whose authority does not come from a link sync at publish
 * (it was published without dependencies), so the dependencies it imports keep it authoritative.
 */
async function recordReadBack(trx: Knex, draftId: string): Promise<void> {
  const draft = await trx('task_drafts').where({ draft_id: draftId }).forUpdate().first('context_config');
  if (!draft) return;
  const context = parseContext(draft.context_config);
  const links = context.dependencyLinks as Partial<PlanDependencyLinksResult> | null | undefined;
  if ((links && Array.isArray(links.links)) || hasDependencyLinksReadback(context)) return;
  await trx('task_drafts').where({ draft_id: draftId })
    .update({ context_config: JSON.stringify({ ...context, [DEPENDENCY_LINKS_READBACK_KEY]: { authoritative: true, at: Date.now() } }) });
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

const blockerIdentity = (blocker: EpicExternalBlocker) => `${blockerKey(blocker)}@${blocker.id ?? 'unknown'}`;

function isClosedBlocker(blocker: EpicExternalBlocker, data: unknown): boolean {
  const issue = data as { state?: unknown; id?: unknown; pull_request?: unknown };
  const exactId = typeof issue?.id === 'number' && Number.isSafeInteger(issue.id) && issue.id > 0 && (blocker.id === null || issue.id === blocker.id);
  return issue?.state === 'closed' && !issue.pull_request && (exactId || (!blocker.declared && blocker.id !== null && issue.id === undefined));
}

async function collectClosedBlockers(queue: EpicExecutionQueue, blockers: readonly EpicExternalBlocker[], callerRequest?: GitHubRequest): Promise<Set<string>> {
  let request = callerRequest;
  const closed = new Set<string>();
  const looked = new Set<string>();
  let configured: Set<string> | undefined;
  for (const blocker of blockers) {
    const key = blockerIdentity(blocker);
    if (blocker.declared && sameRepository(blocker.repository, queue.repository) && queue.issues.includes(blocker.number)) continue;
    if (looked.has(key)) continue;
    looked.add(key);
    // Unknown foreign references need a caller-authorized lookup, not the broad installation token.
    if (!callerRequest && blocker.declared && !sameRepository(blocker.repository, queue.repository)) {
      if (blocker.id === null) continue;
      try {
        const { loadMonitoredReposRaw } = await import('../../config/configManager.js');
        configured ??= new Set((await loadMonitoredReposRaw()).filter(repo => repo.enabled).map(repo => repo.name.toLowerCase()));
        if (!configured.has(blocker.repository.toLowerCase())) continue;
      } catch { continue; }
    }
    const [owner, repo] = blocker.repository.split('/');
    try {
      const response = await (request ??= await defaultRequest())('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: blocker.number });
      if (isClosedBlocker(blocker, response.data)) closed.add(key);
    } catch (error) {
      logger.warn({ draftId: queue.draftId, blocker: externalBlockerLabel(blocker), error: (error as Error).message },
        'Could not look up an external blocker of an epic issue; it keeps blocking');
    }
  }
  return closed;
}

async function storeClosedBlockers(database: Knex, queue: EpicExecutionQueue, item: EpicQueueIssue, remaining: EpicExternalBlocker[]): Promise<boolean> {
  const ownedPending = () => ownedIssue(database, queue, item).whereNull('dispatched_at').where({ state: 'pending' });
  const current = await ownedPending().first('external_blockers') as { external_blockers?: string | null } | undefined;
  if (!current || !sameBlockers(parseExternalBlockers(current.external_blockers), item.externalBlockers)) return false;
  // JSON object keys can have a different insertion order from the queue parser. The actual raw
  // snapshot is the CAS token, but only after its complete semantic identity matches this observer.
  return Boolean(await ownedPending().where({ external_blockers: current.external_blockers })
    .update({ external_blockers: JSON.stringify(remaining), updated_at: Date.now() }));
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
  const closed = await collectClosedBlockers(queue, candidates.flatMap(item => item.externalBlockers), options.request);
  if (!closed.size) return [];
  const work = async (trx: Knex) => {
    // Serialize with native and caller-authorized refreshes after all remote reads, never while awaiting GitHub.
    const locked = await lockExecution(trx, queue.draftId, queue);
    if (!locked) return [];
    const released: number[] = [];
    for (const item of candidates) {
      if (!locked.eligible.has(item.issueNumber)) continue;
      const remaining = item.externalBlockers.filter(blocker => !closed.has(blockerIdentity(blocker)));
      if (remaining.length === item.externalBlockers.length) continue;
      const updated = await storeClosedBlockers(trx, queue, item, remaining);
      if (updated && !remaining.length) released.push(item.issueNumber);
    }
    return released;
  };
  return (database as Knex.Transaction).isTransaction ? work(database) : database.transaction(trx => work(trx));
}
