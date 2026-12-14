import type { Redis } from 'ioredis';
import {
    clearAgentIntakeIssueSkips, fetchIssuesForRepo, generateCorrelationId, getAuthenticatedOctokit,
    getRepos, logger, processDetectedIssue, readAgentIntakeBlocker, readAgentIntakeSkips,
    type AgentIntakeBlocker,
} from '@propr/core';

export async function readSkippedIssuesByRepository(redis: Redis): Promise<Map<string, Map<number, string[]>>> {
    const repos = new Map<string, Map<number, string[]>>();
    for (const { member, skip } of await readAgentIntakeSkips(redis, 'issue')) {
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

/** Webhook mode rechecks only issues observed while paused. */
export async function recoverSkippedIssues(redis: Redis): Promise<void> {
    const readBlocker = () => readAgentIntakeBlocker(redis);
    if (await readBlocker()) return;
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

export function scheduleSkippedIssueRecovery({ redis, intervalMs }: { redis: Redis; intervalMs: number }): () => Promise<void> {
    let running: Promise<void> | undefined;
    const scan = (): void => {
        running ??= recoverSkippedIssues(redis)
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
