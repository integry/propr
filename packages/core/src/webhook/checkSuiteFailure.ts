/** Reads the check runs behind a check suite that completed without passing. */
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { getNonBlockingChecksForRepository, isAutoCiFollowupEnabledForRepository } from '../daemon/configLoader.js';
import { retryConfigs, withRetry } from '../utils/retryHandler.js';
import { buildCheckRunEvidence, isFailingCheckRunConclusion, type CiFailureEvidence } from './ciFailureFollowup.js';
import { isNonBlockingCheck } from './nonBlockingChecks.js';
import { isProprReviewCheckRun } from './proprReviewCheck.js';

const PASSING_CHECK_RUN_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

export interface CheckSuiteFailures {
    /** Failed runs the repository did not mark non-blocking; empty unless CI follow-ups are enabled. */
    failures: CiFailureEvidence[];
    /** Only non-blocking checks kept the suite from passing, so it does not hold automation back. */
    onlyNonBlocking: boolean;
}

export async function readCheckSuiteFailures(owner: string, repo: string, suite: { id: number }): Promise<CheckSuiteFailures> {
    const [followups, nonBlocking] = await Promise.all([
        isAutoCiFollowupEnabledForRepository(owner, repo),
        getNonBlockingChecksForRepository(owner, repo),
    ]);
    if (!followups && nonBlocking.length === 0) return { failures: [], onlyNonBlocking: false };

    const octokit = await getAuthenticatedOctokit();
    const runs = await withRetry(
        () => octokit.paginate('GET /repos/{owner}/{repo}/check-suites/{check_suite_id}/check-runs', {
            owner, repo, check_suite_id: suite.id, filter: 'latest', per_page: 100,
        }),
        retryConfigs.githubApi,
        'list_check_suite_runs',
    );
    // ProPR's own review status is not CI (proprReviewCheck.ts).
    const unsuccessful = runs.filter(run => run.status === 'completed' && !PASSING_CHECK_RUN_CONCLUSIONS.has(run.conclusion ?? '')
        && !isProprReviewCheckRun(run));
    const blocking = unsuccessful.filter(run => !isNonBlockingCheck(run.name, nonBlocking));
    return {
        failures: followups
            ? blocking.filter(run => isFailingCheckRunConclusion(run.conclusion)).map(run => buildCheckRunEvidence(owner, repo, run))
            : [],
        onlyNonBlocking: unsuccessful.length > 0 && blocking.length === 0,
    };
}
