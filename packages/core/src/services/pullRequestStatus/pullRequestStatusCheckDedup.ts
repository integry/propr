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
    const byName = new Map<string, T[]>();
    for (const run of runs) {
        if (!run.name) continue;
        const list = byName.get(run.name);
        if (list) list.push(run);
        else byName.set(run.name, [run]);
    }

    // Only resolve suite -> workflow ids when the same check name appears across
    // multiple distinct check suites, avoiding extra API calls in the common case.
    const wantedSuites = new Set<number>();
    for (const group of byName.values()) {
        if (group.length < 2) continue;
        const suites = new Set<number>();
        for (const run of group) {
            const suite = suiteIdOf(run);
            if (suite !== null) suites.add(suite);
        }
        if (suites.size > 1) {
            for (const suite of suites) wantedSuites.add(suite);
        }
    }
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

    // Replacement needs every newer run to follow every older one: a job re-run in an
    // older suite interleaves the two, and either may hold the current verdict. A suite
    // with fewer same-name runs (some not registered yet, or cancelled and left out of
    // `runs`) cannot account for every job of the other.
    const replaces = (newer: readonly T[], older: readonly T[]): boolean => newer.length >= older.length
        && newer.every(later => older.every(earlier => checkRunStartedAfter(later, earlier)));

    const superseded = new Set<T>();
    for (const group of byName.values()) {
        const bySuite = new Map<number, T[]>();
        for (const run of group) {
            const suite = suiteIdOf(run);
            if (suite === null) continue;
            const list = bySuite.get(suite);
            if (list) list.push(run);
            else bySuite.set(suite, [run]);
        }
        for (const [suite, older] of bySuite) {
            const workflow = workflows.get(suite);
            if (workflow === undefined) continue;
            const replaced = [...bySuite].some(([otherSuite, newer]) =>
                otherSuite !== suite && workflows.get(otherSuite) === workflow && replaces(newer, older));
            if (replaced) for (const run of older) superseded.add(run);
        }
    }
    return runs.filter(run => !superseded.has(run));
}
