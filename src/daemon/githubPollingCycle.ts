import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
    agentIntakeSkipBlocker,
    detectVerifiedBotUsername,
    generateCorrelationId,
    getAuthenticatedOctokit,
    getFollowupKeywords,
    getBotUsername,
    getPrimaryProcessingLabels,
    getUserWhitelist,
    getGitHubPollingRetryAt,
    getRepos,
    isMonitoredRepository,
    handleError,
    logger,
    readAgentIntakeBlocker,
    readPrOriginRegistry,
    retryConfigs,
    withRetry,
} from '@propr/core';
import { pollLabelledPullRequests } from '../polling/polledAutoMerge.js';
import { pollForPullRequestComments } from '../polling/prCommentPolling.js';
import type { DetectedIssue } from './issueDetection.js';
import { readSkippedIssuesByRepository, scanIssueRepository } from './skippedIssueRecovery.js';
import { reconcileTaskIntentsSafely } from './taskIntentReconciliation.js';

interface PollingCycleOptions {
    redisClient: Redis;
    enablePullRequestComments: boolean;
    modelLabelPattern: string;
}

export async function runGitHubPollingCycle(
    { redisClient, enablePullRequestComments, modelLabelPattern }: PollingCycleOptions,
    signal?: AbortSignal,
): Promise<DetectedIssue[]> {
    const correlationId = generateCorrelationId();
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);

    if (signal?.aborted || getGitHubPollingRetryAt() > Date.now()) return [];
    correlatedLogger.info('Starting GitHub issue polling cycle...');

    let octokit;
    try {
        octokit = await withRetry(
            () => getAuthenticatedOctokit(),
            { ...retryConfigs.githubApi, correlationId },
            'get_authenticated_octokit'
        );
    } catch (authError) {
        handleError(authError, 'Failed to get authenticated Octokit instance', { correlationId });
        return [];
    }

    const allDetectedIssues: DetectedIssue[] = [];
    const repos = getRepos();
    const intakeBlocker = await readAgentIntakeBlocker(redisClient);
    // A worker that is still starting is no reason to skip: the work is queued.
    const readBlocker = async () => agentIntakeSkipBlocker(intakeBlocker ?? await readAgentIntakeBlocker(redisClient));
    const skipped = intakeBlocker ? undefined : await readSkippedIssuesByRepository(redisClient);
    await reconcileTaskIntentsSafely(redisClient, repos, Boolean(intakeBlocker));

    for (const repoFullName of repos) {
        if (signal?.aborted || getGitHubPollingRetryAt() > Date.now()) break;
        correlatedLogger.debug({ repository: repoFullName }, 'Polling repository');

        try {
            const issues = await scanIssueRepository(octokit, repoFullName, correlationId, {
                redis: redisClient, readBlocker, skipped: skipped?.get(repoFullName.toLowerCase()),
            });
            allDetectedIssues.push(...issues);

            const stopPolling = () => Boolean(signal?.aborted) || getGitHubPollingRetryAt() > Date.now() || !isMonitoredRepository(repoFullName);
            if (stopPolling()) continue;
            if (enablePullRequestComments) {
                await pollForPullRequestComments(octokit, repoFullName, correlationId, {
                    redisClient,
                    resolveReceiptAuthor: detectVerifiedBotUsername,
                    PR_FOLLOWUP_TRIGGER_KEYWORDS: getFollowupKeywords(),
                    MODEL_LABEL_PATTERN: modelLabelPattern,
                    readIntakeBlocker: readBlocker,
                    inCooldown: stopPolling,
                    routingPolicy: [getPrimaryProcessingLabels(), getUserWhitelist(), getBotUsername(), process.env.GITHUB_USER_BLACKLIST],
                    readPrOrigins: readPrOriginRegistry,
                });
            } else if (!await readBlocker() && !stopPolling()) {
                const [owner, repo] = repoFullName.split('/');
                await pollLabelledPullRequests(octokit, { owner, repo, correlationId, inCooldown: stopPolling, readPrOrigins: readPrOriginRegistry });
            }

        } catch (error) {
            handleError(error, `Error polling repository ${repoFullName}`, { correlationId });
        }
    }

    correlatedLogger.info({
        totalIssues: allDetectedIssues.length,
        repositories: repos.length
    }, 'Polling cycle completed');

    return allDetectedIssues;
}
