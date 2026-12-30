/**
 * The epic scheduler: which issues of an execution are ready, and which of them
 * to start now. Pure, so the same function decides readiness for the queue's
 * guarded dispatch, for recovery and for every status report.
 *
 * Every execution mode is one graph and one limit:
 * - sequential: a chain in queue order (each issue waits for the one before it), limit 1;
 * - parallel: no edges, no limit;
 * - graph: the plan's `dependsOn` edges, with an optional `max_parallel` limit.
 */
export type EpicExecutionMode = 'sequential' | 'parallel' | 'graph';
export type EpicScheduleIssueState = 'pending' | 'dispatched' | 'done' | 'blocked' | 'skipped';
/** How an issue stands in the schedule, as reported to callers. */
export type EpicScheduleState = 'waiting' | 'ready' | 'in_flight' | 'done' | 'skipped' | 'blocked';

/** An open issue outside the plan that blocks a plan issue (a GitHub "blocked by" link read back). */
export interface EpicExternalBlocker {
  /** `owner/repo` of the blocking issue. */
  repository: string;
  number: number;
  /** REST id, or null until a locally declared reference can be read with authority. */
  id: number | null;
  /** Persisted declaration, independent of successful GitHub native-link sync. */
  declared?: true;
}

export interface EpicScheduleIssue {
  issueNumber: number;
  position: number;
  state: EpicScheduleIssueState;
  /** Prerequisite issue numbers; the ones outside the execution are satisfied only by `mergedOutside`. */
  dependsOn: readonly number[];
  /** Holds a slot: the queue claimed it (or it is running) and it has not settled. */
  inFlight: boolean;
  /**
   * A skipped issue satisfies its dependents only when the skip said so (a chain always moves on);
   * otherwise its dependents keep waiting on it. Ignored for every other state.
   */
  satisfiesDependents?: boolean;
  /** Open issues outside the plan that block this issue; it is not started while any is listed. */
  externalBlockers?: readonly EpicExternalBlocker[];
}

export interface EpicScheduleInput {
  issues: readonly EpicScheduleIssue[];
  /** Prerequisites outside the execution that are merged. */
  mergedOutside?: ReadonlySet<number> | readonly number[];
  /** Most issues in flight at once; null or undefined is unbounded. */
  limit?: number | null;
  /**
   * Issues start in queue order (a sequential chain): an issue is never ready while an earlier issue is
   * unfinished (neither done nor skipped), even when its own edges are met (say an issue done out of order).
   */
  inOrder?: boolean;
}

export interface EpicSchedule {
  /** Issues to start now, in queue (publication) order, never more than the free slots. */
  start: number[];
  /** Every ready issue that is not in flight, in queue order (`start` is a prefix). */
  ready: number[];
  /** Issues that hold a slot. */
  inFlight: number[];
  /** Unstarted issues and the prerequisites each still waits for (empty when it waits only on external blockers). */
  waiting: Map<number, number[]>;
  /** Unstarted issues that wait on open external blockers, and those blockers. */
  waitingExternal: Map<number, EpicExternalBlocker[]>;
  /** Slots left after `start` (Infinity when unbounded). */
  freeSlots: number;
}

const settled = (state: EpicScheduleIssueState) => state === 'done' || state === 'skipped';

/** Whether a prerequisite in the execution lets its dependents start: done, or skipped as satisfied. */
export function satisfiesPrerequisite(issue: Pick<EpicScheduleIssue, 'state' | 'satisfiesDependents'>): boolean {
  return issue.state === 'done' || (issue.state === 'skipped' && issue.satisfiesDependents !== false);
}

/** The open external blockers an issue still waits for. */
export function unmetExternalBlockers(issue: Pick<EpicScheduleIssue, 'externalBlockers'>): EpicExternalBlocker[] {
  return [...(issue.externalBlockers ?? [])];
}

/**
 * Prerequisites the issue still waits for: an unsatisfied one in the execution, or an unmerged one outside it.
 * Open external blockers are unmet too; they are reported apart (`unmetExternalBlockers`), since they are no plan issue.
 * A prerequisite skipped as satisfied stands in for its own prerequisites (transitively), so a dependent never
 * overtakes an unfinished issue further up the chain: it waits on that unfinished ancestor instead.
 */
export function unmetPrerequisites(issue: EpicScheduleIssue, issues: readonly EpicScheduleIssue[],
  mergedOutside: ReadonlySet<number>): number[] {
  const byNumber = new Map(issues.map(candidate => [candidate.issueNumber, candidate]));
  const unmet: number[] = [];
  const visited = new Set<number>([issue.issueNumber]);
  const visit = (prerequisites: readonly number[]) => {
    for (const prerequisite of prerequisites) {
      if (visited.has(prerequisite)) continue;
      visited.add(prerequisite);
      const inExecution = byNumber.get(prerequisite);
      if (!inExecution) { if (!mergedOutside.has(prerequisite)) unmet.push(prerequisite); continue; }
      if (!satisfiesPrerequisite(inExecution)) unmet.push(prerequisite);
      else if (inExecution.state === 'skipped') visit(inExecution.dependsOn);
    }
  };
  visit(issue.dependsOn);
  return unmet;
}

/** The prerequisites an issue waits for that were skipped without satisfying their dependents. */
export function skippedPrerequisites(waitingOn: readonly number[], issues: readonly EpicScheduleIssue[]): number[] {
  return waitingOn.filter(prerequisite => issues.some(candidate => candidate.issueNumber === prerequisite && candidate.state === 'skipped'));
}

export function scheduleEpicIssues({ issues, mergedOutside = [], limit = null, inOrder = false }: EpicScheduleInput): EpicSchedule {
  const merged = mergedOutside instanceof Set ? mergedOutside : new Set(mergedOutside as readonly number[]);
  const ordered = [...issues].sort((left, right) => left.position - right.position);
  const inFlight = ordered.filter(issue => issue.inFlight && !settled(issue.state)).map(issue => issue.issueNumber);
  const waiting = new Map<number, number[]>();
  const waitingExternal = new Map<number, EpicExternalBlocker[]>();
  const ready: number[] = [];
  let unfinishedBefore: number | null = null;
  for (const issue of ordered) {
    const earlier = unfinishedBefore;
    if (!settled(issue.state)) unfinishedBefore = issue.issueNumber;
    if (issue.inFlight || issue.state !== 'pending') continue;
    const unmet = unmetPrerequisites(issue, ordered, merged);
    if (!unmet.length && inOrder && earlier !== null) unmet.push(earlier);
    const external = unmetExternalBlockers(issue);
    if (external.length) waitingExternal.set(issue.issueNumber, external);
    if (unmet.length || external.length) waiting.set(issue.issueNumber, unmet);
    else ready.push(issue.issueNumber);
  }
  const slots = limit === null || limit === undefined ? Infinity : Math.max(0, limit - inFlight.length);
  const start = ready.slice(0, slots === Infinity ? ready.length : slots);
  return { start, ready, inFlight, waiting, waitingExternal, freeSlots: slots - start.length };
}

/** How an external blocker is named to people: `owner/repo#12`. */
export function externalBlockerLabel(blocker: Pick<EpicExternalBlocker, 'repository' | 'number'>): string {
  return `${blocker.repository}#${blocker.number}`;
}

/** The blocked reason of an issue that waits on open issues outside the plan. */
export function externalBlockerReason(blockers: readonly EpicExternalBlocker[]): string | null {
  if (!blockers.length) return null;
  return `Waiting on ${blockers.map(externalBlockerLabel).join(', ')} outside this plan (${blockers.some(blocker => blocker.declared) ? 'declared prerequisites' : 'a GitHub "blocked by" link'}); it starts once ${blockers.length === 1 ? 'that issue is' : 'those issues are'} closed.`;
}

/** Each issue's prerequisites in an execution of the given mode; `recorded` holds the graph's own edges. */
export function executionEdges(mode: EpicExecutionMode, issues: ReadonlyArray<{ issueNumber: number; dependsOn?: readonly number[] }>): number[][] {
  if (mode === 'sequential') return issues.map((_, index) => index === 0 ? [] : [issues[index - 1].issueNumber]);
  if (mode === 'parallel') return issues.map(() => []);
  return issues.map(issue => [...(issue.dependsOn ?? [])]);
}

/** The in-flight limit of an execution: one for a chain, none for a parallel fan-out, the stored one for a graph. */
export function executionLimit(mode: EpicExecutionMode, maxParallel: number | null): number | null {
  if (mode === 'sequential') return 1;
  if (mode === 'parallel') return null;
  return maxParallel;
}

/** The reported schedule state of one issue. */
export function epicScheduleState(issue: EpicScheduleIssue, schedule: Pick<EpicSchedule, 'waiting'>): EpicScheduleState {
  if (issue.state === 'done' || issue.state === 'skipped' || issue.state === 'blocked') return issue.state;
  if (issue.inFlight || issue.state === 'dispatched') return 'in_flight';
  return schedule.waiting.has(issue.issueNumber) ? 'waiting' : 'ready';
}

/**
 * Orders a graph execution for its first dispatch: the first ready issue in publication
 * order heads the execution (it establishes the epic branch); the others keep their order.
 * Returns null when no issue is ready, with the prerequisites every issue waits for.
 */
export function orderGraphExecution(input: { issues: readonly number[]; dependsOn: ReadonlyMap<number, readonly number[]>;
  mergedOutside: ReadonlySet<number>; externalBlockers?: ReadonlyMap<number, readonly EpicExternalBlocker[]> }):
  { order: number[]; head: number } | { order: null; waiting: Map<number, number[]>; waitingExternal: Map<number, EpicExternalBlocker[]> } {
  const schedule = scheduleEpicIssues({
    issues: input.issues.map((issueNumber, position) => ({ issueNumber, position, state: 'pending', inFlight: false,
      dependsOn: input.dependsOn.get(issueNumber) ?? [], externalBlockers: input.externalBlockers?.get(issueNumber) ?? [] })),
    mergedOutside: input.mergedOutside, limit: 1,
  });
  const [head] = schedule.start;
  if (head === undefined) return { order: null, waiting: schedule.waiting, waitingExternal: schedule.waitingExternal };
  return { order: [head, ...input.issues.filter(issue => issue !== head)], head };
}
