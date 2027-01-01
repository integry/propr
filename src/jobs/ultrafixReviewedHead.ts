import { getAuthenticatedOctokit, retryConfigs, withRetry } from '@propr/core';
import type { Logger } from 'pino';

type ReviewHead = {
    owner: string; repo: string; pullRequestNumber: number; reviewedHead?: string; correlatedLogger: Logger;
};
type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;

/** Read the current PR head rather than carrying a pre-await snapshot into a decision. */
export async function reviewedHeadStillCurrent(params: ReviewHead, supplied?: Octokit): Promise<boolean> {
    const { owner, repo, pullRequestNumber, reviewedHead, correlatedLogger } = params;
    // Fix/validation and pre-existing callers without attested review evidence.
    // The review worker always supplies the SHA it handed to its reviewers.
    if (reviewedHead === undefined) return true;
    if (!reviewedHead) return false;
    try {
        const octokit = supplied ?? await withRetry(() => getAuthenticatedOctokit(), retryConfigs.githubApi, 'get_reviewed_head_client');
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: pullRequestNumber });
        return data.head?.sha === reviewedHead;
    } catch (error) {
        correlatedLogger.warn({ pullRequestNumber, error: (error as Error).message }, 'Could not verify the reviewed head');
        return false;
    }
}

export const REVIEWED_HEAD_CHANGED = 'reviewed_head_changed_or_unavailable';

/** A queued step must not be published under superseded review evidence. */
export class ReviewedHeadChangedError extends Error {
    constructor() { super(REVIEWED_HEAD_CHANGED); }
}
