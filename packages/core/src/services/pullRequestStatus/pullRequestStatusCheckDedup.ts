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
 * Distinct workflows sharing a job name are never merged: two runs collapse
 * only when they share both check name and check suite (re-runs) or resolved
 * GitHub Actions `workflow_id` (newer workflow run superseding an older one).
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
 * Keep only the newest run for each `(workflow_id, name)` (or `(suite_id, name)`
 * for same-suite re-runs), leaving runs without a shared suite/workflow untouched.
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
    let hasDuplicates = false;
    for (const group of byName.values()) {
        if (group.length < 2) continue;
        hasDuplicates = true;
        const suites = new Set<number>();
        for (const run of group) {
            const suite = suiteIdOf(run);
            if (suite !== null) suites.add(suite);
        }
        if (suites.size > 1) {
            for (const suite of suites) wantedSuites.add(suite);
        }
    }
    if (!hasDuplicates) return [...runs];

    let workflows: Map<number, number> | null = null;
    if (wantedSuites.size > 0) {
        try {
            workflows = await workflowsOf(wantedSuites);
        } catch (error) {
            if (error instanceof GitHubRateLimitError) throw error;
            logger.warn(
                { error: (error as Error).message },
                'Could not read workflow runs for check deduplication; keeping duplicate-suite runs separate',
            );
        }
    }

    const sameLogicalCheck = (a: T, b: T): boolean => {
        if (a.name !== b.name) return false;
        const suiteA = suiteIdOf(a);
        const suiteB = suiteIdOf(b);
        if (suiteA === null || suiteB === null) return false;
        if (suiteA === suiteB) return true;
        const workflowA = workflows?.get(suiteA);
        return workflowA !== undefined && workflowA === workflows?.get(suiteB);
    };

    return runs.filter(run => {
        if (!run.name || suiteIdOf(run) === null) return true;
        const group = byName.get(run.name);
        if (!group || group.length < 2) return true;
        return !group.some(other => other !== run && sameLogicalCheck(other, run) && checkRunStartedAfter(other, run));
    });
}
