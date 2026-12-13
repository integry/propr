import type { IssueJobData } from '@propr/core';
import { resolveGithubEventIntakeMode } from '@propr/shared';

type UpdateBoundary = Pick<IssueJobData, 'pollingOnly' | 'issueUpdatesSince' | 'issueBodySnapshot'>;

/**
 * API, retry and plugin-created tasks can bypass issue detection entirely.
 * Only an unbound dispatch inherits the deployment mode. A webhook snapshot
 * or a retry's saved boundary must never be relaxed by a different worker.
 */
export function issueUpdateFields(job: UpdateBoundary, timestamp: number, body: string | null | undefined): UpdateBoundary {
    const hasBoundary = job.issueUpdatesSince !== undefined || job.issueBodySnapshot !== undefined;
    if (!hasBoundary) {
        const pollingOnly = job.pollingOnly ?? (resolveGithubEventIntakeMode({
            eventIntakeMode: process.env.GITHUB_EVENT_INTAKE_MODE,
        }).mode === 'polling');
        if (pollingOnly) return { pollingOnly: true };
    }
    return {
        pollingOnly: false,
        issueUpdatesSince: job.issueUpdatesSince ?? timestamp,
        issueBodySnapshot: job.issueBodySnapshot ?? { body: body ?? null },
    };
}
