import { getAuthenticatedOctokit, logger, safeAddLabel, safeRemoveLabel, type IssueJobData } from '@propr/core';

/** Apply only from a fenced parent; replay expresses the same desired label
 * state, and a delayed loser never reaches GitHub. */
export async function publishOwnedLabels(data: IssueJobData): Promise<void> {
    if (!data.durableLabels) return;
    const octokit = await getAuthenticatedOctokit();
    const context = {
        octokit,
        owner: data.repoOwner,
        repo: data.repoName,
        issueNumber: data.number,
        logger: logger.withCorrelation(data.correlationId ?? 'durable-dispatch'),
    };
    for (const label of data.durableLabels.remove ?? []) {
        if (!await safeRemoveLabel(context, label)) throw new Error(`Could not clear ${label} for accepted issue dispatch`);
    }
    for (const label of data.durableLabels.add) {
        if (!await safeAddLabel(context, label)) throw new Error(`Could not apply ${label} for accepted issue dispatch`);
    }
}
