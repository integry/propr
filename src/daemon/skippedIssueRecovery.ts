import type { Redis } from 'ioredis';
import {
    clearAgentIntakeIssueSkips, fetchDeferredDirectIssue, fetchIssuesForRepo, generateCorrelationId, getAuthenticatedOctokit,
    getGitHubPollingRetryAt, getRepos, GitHubRateLimitError, isMonitoredRepository, logger, normalizeMonitoredRepositoryName, processDetectedIssue,
    readAgentIntakeBlocker, readAgentIntakeSkips, readDueDeferredIssueLabels, settleDeferredIssueLabel, type AgentIntakeBlocker, type DeferredIssueLabelSource,
} from '@propr/core';

export async function readSkippedIssuesByRepository(redis: Redis): Promise<Map<string, Map<number, string[]>>> {
    const repos = new Map<string, Map<number, string[]>>();
    for (const { member, skip } of await readAgentIntakeSkips(redis, 'issue', undefined, false)) {
        const issues = repos.get(skip.repository) ?? new Map<number, string[]>();
        if (!repos.has(skip.repository)) repos.set(skip.repository, issues);
        issues.set(skip.number, [...(issues.get(skip.number) ?? []), member]);
    }
    return repos;
}

export async function scanIssueRepository(
    octokit: Parameters<typeof fetchIssuesForRepo>[0],
    repository: string,
    correlationId: string,
    { redis, readBlocker, skipped, onlySkipped = false }: {
        redis: Redis;
        readBlocker: () => Promise<AgentIntakeBlocker | null>;
        skipped?: ReadonlyMap<number, string[]>;
        onlySkipped?: boolean;
    },
): ReturnType<typeof fetchIssuesForRepo> {
    const clear = (numbers: number[]) =>
        clearAgentIntakeIssueSkips(redis, numbers.flatMap(number => skipped?.get(number) ?? []));
    const issues = await fetchIssuesForRepo(octokit, repository, correlationId, skipped?.size ? {
        // A recovery-only scan runs under webhook/relay intake, not the regular polling loop.
        issueNumbers: new Set(skipped.keys()), includeOtherIssues: !onlySkipped, eventIntake: onlySkipped, onNoLongerEligible: clear,
    } : undefined);
    for (const issue of issues) {
        const result = await processDetectedIssue(issue, correlationId, redis, readBlocker);
        if (result.status === 'accepted' || result.reason === 'job_already_queued'
            || result.reason === 'user_not_allowed') {
            await clear([issue.number]);
        }
    }
    return issues;
}

const MAX_DEFERRED_ISSUES_PER_PASS = 5;
const MIN_DEFERRED_RECHECK_MS = 60_000;
const DEFERRED_ISSUE_RETENTION_MS = 30 * 86400_000;

async function recoverDeferredIssues(
    redis: Redis, readBlocker: () => Promise<AgentIntakeBlocker | null>, source: DeferredIssueLabelSource,
): Promise<void> {
    const settle = (member: string, nextCheck?: number) => settleDeferredIssueLabel(redis, member, nextCheck, source);
    const due = await readDueDeferredIssueLabels(redis, Date.now(), MAX_DEFERRED_ISSUES_PER_PASS, source);
    for (const { member, receipt } of due) {
        if (getGitHubPollingRetryAt() > Date.now() || await readBlocker()) return;
        const repository = normalizeMonitoredRepositoryName(receipt.repository);
        if (Date.now() - receipt.retryAt >= DEFERRED_ISSUE_RETENTION_MS) {
            logger.warn({ repository: receipt.repository, issueNumber: receipt.number }, 'Deferred issue label expired without verified recovery');
            await settle(member);
            continue;
        }
        const nextCheck = Date.now() + MIN_DEFERRED_RECHECK_MS;
        if (!isMonitoredRepository(repository)) {
            // A disabled or unreadable scope authorizes no GitHub work. The
            // cache's empty fallback cannot distinguish that from an outage.
            await settle(member, nextCheck);
            continue;
        }
        try {
            const correlationId = generateCorrelationId();
            const issue = await fetchDeferredDirectIssue(await getAuthenticatedOctokit(), repository, receipt, correlationId);
            if (issue === 'retry' || issue === 'discard') {
                await settle(member, issue === 'retry' ? nextCheck : undefined);
                continue;
            }
            const result = await processDetectedIssue(issue, correlationId, redis, readBlocker);
            const settled = result.status === 'accepted' || ['job_already_queued', 'user_not_allowed', 'issue_has_terminal_label',
                'dispatch_replay', 'no_processing_label', 'epic_tracking_issue'].includes(result.reason ?? '');
            await settle(member, settled ? undefined : nextCheck);
        } catch (error) {
            if (error instanceof GitHubRateLimitError) {
                await settle(member, Math.max(nextCheck, error.retryAt));
                return;
            }
            await settle(member, nextCheck);
            logger.warn({ repository, issueNumber: receipt.number, ...(source === 'direct' ? { error: (error as Error).message } : {}) },
                'Deferred issue label could not be verified; retaining for recheck');
        }
    }
}

/** Webhook mode rechecks only issues observed while paused. */
export async function recoverSkippedIssues(redis: Redis, includeDirect = false): Promise<void> {
    const readBlocker = () => readAgentIntakeBlocker(redis);
    if (getGitHubPollingRetryAt() > Date.now() || await readBlocker()) return;
    await recoverDeferredIssues(redis, readBlocker, includeDirect ? 'direct' : 'connect');
    if (getGitHubPollingRetryAt() > Date.now() || await readBlocker()) return;
    const skipped = await readSkippedIssuesByRepository(redis);
    const repos = getRepos().filter(repository => skipped.has(repository.toLowerCase()));
    if (!repos.length) return;
    const octokit = await getAuthenticatedOctokit();
    const correlationId = generateCorrelationId();
    for (const repository of repos) {
        await scanIssueRepository(octokit, repository, correlationId, {
            redis, readBlocker, skipped: skipped.get(repository.toLowerCase()), onlySkipped: true,
        });
    }
}

export function scheduleSkippedIssueRecovery({ redis, intervalMs, includeDirect = false }: { redis: Redis; intervalMs: number; includeDirect?: boolean }): () => Promise<void> {
    let running: Promise<void> | undefined;
    const scan = (): void => {
        running ??= recoverSkippedIssues(redis, includeDirect)
            .catch(error => logger.warn({ error: (error as Error).message }, 'Could not recheck issues skipped while intake was paused'))
            .finally(() => { running = undefined; });
    };
    const interval = setInterval(scan, intervalMs);
    scan();
    return async () => {
        clearInterval(interval);
        await running;
    };
}
