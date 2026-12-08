import type { PullRequestEvent } from '@octokit/webhooks-types';
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { isEpicBranch } from '../services/epicPRService.js';
import { recordEpicPullRequestLanding } from '../services/taskPlanning/planLanding.js';

/**
 * Records that the plan of an epic pull request landed when GitHub reports the epic PR merged,
 * whoever merged it and however (merge, squash or rebase), into whichever base branch. A pull
 * request closed without merging records nothing; a redelivered webhook records nothing more.
 * Never throws: a missed landing is recorded by the worker's recovery sweep.
 */
export async function recordPlanLandingOnEpicClose(
    payload: PullRequestEvent,
    correlatedLogger: Pick<typeof logger, 'info' | 'warn'>,
    { database = db }: { database?: Knex } = {},
): Promise<string[]> {
    if (payload.action !== 'closed' || !payload.pull_request.merged) return [];
    const headBranch = payload.pull_request.head?.ref;
    if (!headBranch || !isEpicBranch(headBranch)) return [];
    const pull = payload.pull_request as PullRequestEvent['pull_request'] & { merge_commit_sha?: string | null; merged_at?: string | null };
    try {
        return await recordEpicPullRequestLanding({
            repository: payload.repository.full_name,
            prNumber: pull.number,
            headBranch,
            baseBranch: pull.base.ref,
            merged: true,
            mergeSha: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : null,
            mergedAt: typeof pull.merged_at === 'string' ? pull.merged_at : null,
        }, { database, log: correlatedLogger });
    } catch (error) {
        correlatedLogger.warn({ prNumber: pull.number, error: (error as Error).message }, 'Could not record the plan landing of a merged epic PR');
        return [];
    }
}
