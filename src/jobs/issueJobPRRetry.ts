import type { Logger } from 'pino';
import type { IssueJobData, RepoValidationResult, WorktreeInfo } from '@propr/core';
import { getAuthenticatedOctokit, linkPRToPlanIssue } from '@propr/core';
import { initialPullRequestStatusBlock, initialPullRequestTitle, withPullRequestStatusBlock } from '../github/pullRequestBodyWriter.js';
import { addPullRequestProcessingLabels, pullRequestLabelNames } from './pullRequestProcessingLabels.js';

export interface RetryPRCreationOptions {
    worktreeInfo: WorktreeInfo;
    issueRef: IssueJobData;
    repoValidation: RepoValidationResult;
    correlatedLogger: Logger;
    /**
     * The processing label and model label normal creation adds. Without the
     * processing label, follow-up comments on the recovered pull request are
     * ignored by intake.
     */
    labels?: string[];
}

/** Once GitHub confirms the PR, trying to link the plan cannot change that
 * result. Durable settlement can repair a missed link using the PR number. */
async function linkRetriedPR(issueRef: IssueJobData, prNumber: number, log: Logger): Promise<void> {
    const { repoOwner, repoName, number, durableDispatchId } = issueRef;
    const repository = `${repoOwner}/${repoName}`;
    try {
        const scope = durableDispatchId === undefined ? [] as const : [durableDispatchId] as const;
        await linkPRToPlanIssue(repository, number, prNumber, ...scope);
    } catch (error) {
        log.warn({ issueNumber: number, prNumber, error: (error as Error).message }, 'Failed to link the retried PR to its plan issue');
    }
}

/**
 * Retries PR creation via GitHub API when the initial PR creation failed.
 * This is a fallback that uses direct API calls instead of having Claude create the PR.
 * Returns the created or already existing PR, or null.
 */
export async function retryPRCreationViaAPI(options: RetryPRCreationOptions): Promise<{ number: number } | null> {
    const { worktreeInfo, issueRef, repoValidation, correlatedLogger, labels = [] } = options;

    const targetBaseBranch = issueRef.baseBranch || repoValidation.repoData?.defaultBranch || 'main';

    correlatedLogger.info({
        issueNumber: issueRef.number,
        branchName: worktreeInfo.branchName,
        baseBranch: targetBaseBranch
    }, 'Retrying PR creation via GitHub API');

    // Kept outside the try so post-creation failures still report the created PR.
    let createdPrNumber: number | null = null;
    try {
        const octokit = await getAuthenticatedOctokit();
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
        // Same as normal issue creation: the PR opens with its status block already first.
        const statusBlock = await initialPullRequestStatusBlock(repository);

        const prResponse = await octokit.request('POST /repos/{owner}/{repo}/pulls', {
            owner: issueRef.repoOwner,
            repo: issueRef.repoName,
            title: await initialPullRequestTitle(repository, `Fix issue #${issueRef.number}`),
            head: worktreeInfo.branchName,
            base: targetBaseBranch,
            body: withPullRequestStatusBlock(`Resolves #${issueRef.number}\n\n_PR created via retry mechanism_`, statusBlock)
        });

        const prNumber = prResponse.data.number;
        createdPrNumber = prNumber;
        correlatedLogger.info({ issueNumber: issueRef.number, prNumber }, 'PR creation retry successful');
        await addPullRequestProcessingLabels(octokit, { repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, prNumber }, labels, { correlatedLogger, presentLabels: pullRequestLabelNames(prResponse.data.labels) });

        await linkRetriedPR(issueRef, prNumber, correlatedLogger);
        return { number: prNumber };
    } catch (error) {
        const err = error as Error & { status?: number };

        // If PR already exists (422), try to find it
        if (createdPrNumber !== null) {
            correlatedLogger.warn({ issueNumber: issueRef.number, prNumber: createdPrNumber, error: err.message }, 'Could not finish post-processing the retried PR');
            return { number: createdPrNumber };
        }
        if (err.status === 422) {
            correlatedLogger.info({ issueNumber: issueRef.number }, 'PR already exists, searching for it');

            const octokit = await getAuthenticatedOctokit();
            const existingPRs = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
                owner: issueRef.repoOwner,
                repo: issueRef.repoName,
                head: `${issueRef.repoOwner}:${worktreeInfo.branchName}`,
                state: 'open'
            });

            if (existingPRs.data.length > 0) {
                const existingPR = existingPRs.data[0];
                correlatedLogger.info({ issueNumber: issueRef.number, prNumber: existingPR.number }, 'Found existing PR');

                await addPullRequestProcessingLabels(octokit, { repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, prNumber: existingPR.number }, labels, { correlatedLogger, presentLabels: pullRequestLabelNames(existingPR.labels) });
                await linkRetriedPR(issueRef, existingPR.number, correlatedLogger);
                return { number: existingPR.number };
            }
        } else {
            correlatedLogger.error({
                issueNumber: issueRef.number,
                branchName: worktreeInfo.branchName,
                error: err.message,
                status: err.status
            }, 'PR creation retry failed');
        }
    }
    return null;
}
