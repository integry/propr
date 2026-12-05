/**
 * Collapse superseded check runs from repeated runs of the same GitHub Actions
 * workflow on the same commit SHA.
 *
 * `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` returns check runs from
 * every check suite on the head commit. When a repository has any workflow
 * listening to `pull_request: [edited]` (such as a base-change CI guard or a PR
 * title/body linter), every ProPR status block edit creates a new check suite
 * with the same job names (`passed` or `skipped`). Counting every historical
 * suite inflates `checks: N passed, M skipped` on every edit, which makes the
 * next status sync see a changed count and edit the PR body again in an
 * infinite loop until the GitHub App installation rate limit is exhausted.
 *
 * Distinct workflows sharing a job name are never merged: runs collapse only
 * across check suites of the same resolved GitHub Actions `workflow_id` (a newer
 * workflow run superseding an older one). Runs of one suite never collapse: two
 * jobs of a workflow may declare the same name, and GitHub's listing (its
 * default `filter=latest`) already leaves out the attempts a re-run replaced.
 */

import { GitHubRateLimitError } from '../../auth/githubRateLimit.js';
import logger from '../../utils/logger.js';

export interface DeduplicableCheckRun {
    id?: number;
    name?: string;
    started_at?: string | null;
    check_suite?: { id?: number } | null;
}

const suiteIdOf = (run: DeduplicableCheckRun): number | null =>
    typeof run.check_suite?.id === 'number' ? run.check_suite.id : null;

/**
 * Whether `later` ran after `earlier`. Check run ids increase monotonically;
 * start timestamps are the fallback when ids are absent.
 */
export function checkRunStartedAfter(later: DeduplicableCheckRun, earlier: DeduplicableCheckRun): boolean {
    if (typeof later.id === 'number' && typeof earlier.id === 'number') return later.id > earlier.id;
    const laterStart = Date.parse(later.started_at ?? '');
    const earlierStart = Date.parse(earlier.started_at ?? '');
    return Number.isFinite(laterStart) && Number.isFinite(earlierStart) && laterStart > earlierStart;
}

function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K | null | undefined): Map<K, T[]> {
    const groups = new Map<K, T[]>();
    for (const item of items) {
        const key = keyOf(item);
        if (key === null || key === undefined) continue;
        const list = groups.get(key);
        if (list) list.push(item);
        else groups.set(key, [item]);
    }
    return groups;
}

/**
 * The suites worth resolving to a workflow: only those whose check name also
 * appears in another suite, avoiding extra API calls in the common case.
 */
function suitesSharingNames<T extends DeduplicableCheckRun>(byName: ReadonlyMap<string, T[]>): Set<number> {
    const wanted = new Set<number>();
    for (const group of byName.values()) {
        if (group.length < 2) continue;
        const suites = groupBy(group, suiteIdOf);
        if (suites.size > 1) for (const suite of suites.keys()) wanted.add(suite);
    }
    return wanted;
}

/**
 * Replacement needs every newer run to follow every older one: a job re-run in an
 * older suite interleaves the two, and either may hold the current verdict. A suite
 * with fewer same-name runs (some not registered yet, or cancelled and left out of
 * the listing) cannot account for every job of the other.
 */
const replaces = (newer: readonly DeduplicableCheckRun[], older: readonly DeduplicableCheckRun[]): boolean =>
    newer.length >= older.length && newer.every(later => older.every(earlier => checkRunStartedAfter(later, earlier)));

function supersededRuns<T extends DeduplicableCheckRun>(byName: ReadonlyMap<string, T[]>, workflows: ReadonlyMap<number, number>): Set<T> {
    const superseded = new Set<T>();
    for (const group of byName.values()) {
        const bySuite = groupBy(group, suiteIdOf);
        for (const [suite, older] of bySuite) {
            const workflow = workflows.get(suite);
            if (workflow === undefined) continue;
            const replaced = [...bySuite].some(([otherSuite, newer]) =>
                otherSuite !== suite && workflows.get(otherSuite) === workflow && replaces(newer, older));
            if (replaced) for (const run of older) superseded.add(run);
        }
    }
    return superseded;
}

/**
 * Memoize a suite -> workflow_id loader so the cancelled-run replacement and the
 * same-workflow deduplication of one status read share their lookups.
 */
export function cachedSuiteWorkflows(
    load: (suites: ReadonlySet<number>) => Promise<Map<number, number>>,
): (suites: ReadonlySet<number>) => Promise<Map<number, number>> {
    let cached: Map<number, number> | null = null;
    return async suites => {
        if (cached && [...suites].every(suite => cached!.has(suite))) return cached;
        const resolved = await load(suites);
        cached = cached ? new Map([...cached, ...resolved]) : resolved;
        return cached;
    };
}

/**
 * For each check name, drop the runs of a suite that a newer suite of the same
 * workflow replaced. A suite's same-name runs are kept or dropped as one group,
 * because nothing pairs its individual jobs with those of another suite. Runs
 * without a suite, and suites without a resolved workflow, are left untouched.
 */
export async function collapseSupersededWorkflowRuns<T extends DeduplicableCheckRun>(
    runs: readonly T[],
    workflowsOf: (suites: ReadonlySet<number>) => Promise<Map<number, number>>,
): Promise<T[]> {
    const byName = groupBy(runs, run => run.name || null);
    const wantedSuites = suitesSharingNames(byName);
    if (wantedSuites.size === 0) return [...runs];

    let workflows: Map<number, number>;
    try {
        workflows = await workflowsOf(wantedSuites);
    } catch (error) {
        if (error instanceof GitHubRateLimitError) throw error;
        logger.warn(
            { error: (error as Error).message },
            'Could not read workflow runs for check deduplication; keeping duplicate-suite runs separate',
        );
        return [...runs];
    }
    const superseded = supersededRuns(byName, workflows);
    return runs.filter(run => !superseded.has(run));
}
