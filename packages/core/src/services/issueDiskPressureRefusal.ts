/**
 * The comment on an issue whose job the worker refused for disk pressure until
 * its wait for free space ran out (`issueDiskPressureDeferral.ts`): the refused
 * attempt never reached its processor, so nothing else tells the issue. What
 * the run had started before comes from its records (`started_at`), never from
 * the refusal itself. The failed job is kept for inspection; a new trigger
 * starts a dispatch with a job of its own.
 */
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { worktreeDiskPressureDetails } from '../storage/lifecycle.js';
import { dispatchRepository } from '../queue/issueDispatch.js';

export interface DiskPressureRefusalOctokit {
    request(route: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface RefusedIssueJob {
    id?: string;
    data: {
        repoOwner?: string; repoName?: string; number?: number; triggeringLabel?: string; correlationId?: string;
        diskPressureDeferrals?: number; diskPressureSince?: number; diskPressureDetails?: string;
        /** An earlier attempt passed admission and entered the processor. */
        issueJobAdmitted?: boolean;
    };
}

function waitedText(job: RefusedIssueJob, now: number): string {
    const since = job.data.diskPressureSince;
    if (typeof since !== 'number') return '';
    const minutes = Math.max(1, Math.round((now - since) / 60_000));
    return ` It waited about ${minutes} minute${minutes === 1 ? '' : 's'} for space to be freed, then gave up.`;
}

/** What admission measured at the final refusal (from the error), or at the latest recorded one. */
export function refusalDetails(job: RefusedIssueJob, error?: unknown): string | null {
    return worktreeDiskPressureDetails(error) ?? (typeof job.data.diskPressureDetails === 'string' ? job.data.diskPressureDetails : null);
}

export function diskPressureRefusalCommentBody(
    job: RefusedIssueJob,
    { inPlan, started, now = Date.now(), details = null }: { inPlan: boolean; started: boolean; now?: number; details?: string | null },
): string {
    const label = job.data.triggeringLabel || 'AI';
    return [
        ...(started
            ? [
                '❌ **ProPR stopped retrying this issue: the worker had no free disk space.**',
                '',
                'The latest attempt was refused because the disk that holds the worker\'s working copies is nearly full,'
                    + ` after an earlier attempt of this run had already started.${waitedText(job, now)}`
                    + ' Work from the earlier attempt (a task, a branch, commits or a pull request) may remain.',
            ]
            : [
                '❌ **ProPR could not start on this issue: the worker had no free disk space.**',
                '',
                'The ProPR worker refused to start this issue because the disk that holds its working copies is nearly full.'
                    + `${waitedText(job, now)} No attempt of this run started, so nothing was changed: no branch, commit or pull request was created.`,
            ]),
        '',
        ...(details ? ['Measured at the last refusal:', '', '```', details, '```', ''] : []),
        `To retry once space has been freed on the worker host, remove the \`${label}\` label from this issue and add it again`
            + (inPlan ? ', or retry the issue from its plan.' : '.'),
    ].join('\n');
}

async function isPlanIssue(database: Knex, repository: string, issueNumber: number): Promise<boolean> {
    return Boolean(await database('plan_issues').whereRaw('lower(repository) = ?', [repository]).where({ issue_number: issueNumber }).first('id'));
}

/** Posts the refusal on its issue. `started`: an attempt of the run entered its processor. Best effort; returns whether it was posted. */
export async function commentIssueDiskPressureRefusal(
    job: RefusedIssueJob,
    { octokit, database = db, now = Date.now, error, started }: {
        octokit?: DiskPressureRefusalOctokit; database?: Knex; now?: () => number; error?: unknown; started: boolean;
    },
): Promise<boolean> {
    const { repoOwner, repoName, number } = job.data;
    if (!repoOwner || !repoName || typeof number !== 'number') return false;
    const details = refusalDetails(job, error);
    const log = job.data.correlationId ? logger.withCorrelation(job.data.correlationId) : logger;
    const target = { jobId: job.id, repository: `${repoOwner}/${repoName}`, issueNumber: number };
    let commented = false;
    try {
        const inPlan = await isPlanIssue(database, dispatchRepository(repoOwner, repoName), number).catch(() => false);
        const client = octokit ?? await (await import('../auth/githubAuth.js')).getAuthenticatedOctokit();
        await client.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner: repoOwner, repo: repoName, issue_number: number, body: diskPressureRefusalCommentBody(job, { inPlan, started, now: now(), details }),
        });
        commented = true;
    } catch (commentError) {
        log.error({ ...target, error: (commentError as Error).message }, 'Failed to report an issue job refused for disk pressure on the issue');
    }
    log.warn({ ...target, started, commented, ...(details ? { diskPressureDetails: details } : {}) },
        `Reported an issue job refused for disk pressure${details ? ` (${details})` : ''}`);
    return commented;
}
