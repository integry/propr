import type { PullRequestEvent } from '@octokit/webhooks-types';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { db } from '../db/connection.js';
import { findPlanBaseBranchForEpicBranch } from '../services/planBaseBranchLookup.js';
import logger from '../utils/logger.js';
import type { EpicProgressTarget } from './epicMergeProgressRetry.js';

/*
 * Whether an aggregate epic PR merge landed in the epic's target branch (its
 * plan's base branch, else the repository default branch). A failed read is
 * never taken as proof the destination is unrelated.
 */

/**
 * Whether an epic PR merged into the branch its plan targets: the plan's base
 * branch, else the repository default branch. A merge into the default
 * branch is always handled, as before plans could set a base branch.
 * 'unknown' when the plan could not be read: that proves nothing about the
 * destination, so the caller keeps the update as a durable obligation.
 */
export async function mergedIntoEpicTarget(
    payload: PullRequestEvent,
    epicBranch: string,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<'yes' | 'no' | 'unknown'> {
    const base = payload.pull_request.base.ref;
    if (base === payload.repository.default_branch) return 'yes';
    try {
        return base === await findPlanBaseBranchForEpicBranch(payload.repository.full_name, epicBranch, db) ? 'yes' : 'no';
    } catch (error) {
        correlatedLogger.warn({ epicBranch, base, error: (error as Error).message }, 'Could not read the plan base branch of a merged epic PR; checking again under the progress lease');
        return 'unknown';
    }
}

/**
 * Whether a recorded aggregate epic PR merge landed in the epic's target
 * branch, read afresh: the plan's base branch, else the repository default
 * branch. Read failures propagate, so the obligation is kept for a retry;
 * false only once both reads prove the destination unrelated.
 */
export async function aggregateMergedIntoEpicTarget(target: EpicProgressTarget, epicPrNumber: number): Promise<boolean> {
    const { owner, repo, epicBranch } = target;
    const octokit = await getAuthenticatedOctokit();
    const epic = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber });
    const base = (epic.data as { base?: { ref?: unknown } }).base?.ref;
    if (typeof base !== 'string' || !base) throw new Error(`The base branch of epic PR #${epicPrNumber} could not be read`);
    if (base === await findPlanBaseBranchForEpicBranch(`${owner}/${repo}`, epicBranch, db)) return true;
    const repository = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
    const defaultBranch = (repository.data as { default_branch?: unknown }).default_branch;
    if (typeof defaultBranch !== 'string' || !defaultBranch) throw new Error(`The default branch of ${owner}/${repo} could not be read`);
    return base === defaultBranch;
}

/**
 * Applies the aggregate merge's progress update only if the merge landed in
 * the epic's target branch. An unrelated destination completes the
 * obligation without an update; a failed read keeps it for the retry sweep.
 */
export async function applyIfAggregateMergeTargeted(
    target: EpicProgressTarget,
    isTargeted: () => Promise<boolean>,
    apply: () => Promise<boolean>,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<boolean> {
    if (!await isTargeted()) {
        correlatedLogger.info({ ...target }, 'Epic PR merged into a branch that is neither its plan base nor the default branch; no progress update');
        return true;
    }
    return apply();
}
