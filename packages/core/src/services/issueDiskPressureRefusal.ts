import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { worktreeDiskPressureDetails } from '../storage/lifecycle.js';
import { PlanIssueStatus, publishPlanIssueActivity } from '../config/planIssueManager.js';
import { notifyEpicQueue, updatePlanIssuesWithStatusJournal } from '../config/planIssueStatusJournal.js';
import { diskPressureRefusedReason, markEpicQueueIssueDispatchRefused } from './taskPlanning/epicQueueBlockedHead.js';

export interface DiskPressureRefusalOctokit {
    request(route: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface RefusedIssueJob {
    id?: string;
    /** Creation time of this job instance (BullMQ's `timestamp`); identifies it among jobs reusing its ID. */
    timestamp?: number;
    data: {
        repoOwner?: string; repoName?: string; number?: number; triggeringLabel?: string; correlationId?: string;
        dispatchId?: string; dispatchGeneration?: number;
        diskPressureDeferrals?: number; diskPressureSince?: number; diskPressureDetails?: string;
        /** An earlier attempt passed admission and entered the processor. */
        issueJobAdmitted?: boolean;
    };
}

export interface DiskPressureRefusalOutcome {
    commented: boolean;
    /** The plan issue was taken out of `processing`. */
    planIssueReleased: boolean;
    /** The plan's active execution now shows the issue as blocked. */
    queueBlocked: boolean;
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
    { inPlan, now = Date.now(), details = null, startedAt }:
        { inPlan: boolean; now?: number; details?: string | null; startedAt?: number | null },
): string {
    const label = job.data.triggeringLabel || 'AI';
    const startedBefore = startedAt != null || (startedAt === undefined && job.data.issueJobAdmitted === true);
    return [
        ...(startedBefore
            ? [
                '❌ **ProPR stopped retrying this issue: the worker had no free disk space.**',
                '',
                'The latest attempt was refused because the disk that holds the worker\'s working copies is nearly full,'
                    + ` after an earlier attempt of this run had already started.${waitedText(job, now)}`
                    + ' Work from the earlier attempt (a task, a branch, commits or a pull request) may remain.',
            ]
            : startedAt === null ? [
                '❌ **ProPR could not start on this issue: the worker had no free disk space.**',
                '',
                'The ProPR worker refused to start this issue because the disk that holds its working copies is nearly full.'
                    + `${waitedText(job, now)} No attempt of this run started, so nothing was changed: no branch, commit or pull request was created.`,
            ] : ['❌ **The worker refused the latest attempt because it had no free disk space.**' + waitedText(job, now)]),
        '',
        ...(details ? ['Measured at the last refusal:', '', '```', details, '```', ''] : []),
        `Once space has been freed on the worker host, remove the \`${label}\` label from this issue and add it again`
            + (inPlan ? ', or retry the issue from its plan.' : '.'),
    ].join('\n');
}

type Log = { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };

/** Plan issue states a refusal may still change; every other state is finished or owned by later work. */
const NON_TERMINAL = [PlanIssueStatus.PENDING, PlanIssueStatus.PROCESSING];

async function releasePlanIssue(
    { database, now, log }: { database: Knex; now: () => number; log: Log }, job: RefusedIssueJob, repository: string, issueNumber: number,
) {
    const { dispatchId, dispatchGeneration } = job.data;
    const empty = { draftId: null, released: false, queueBlocked: false, startedAt: undefined as number | null | undefined };
    if (!dispatchId || dispatchGeneration === undefined) return empty;
    const settled = await database.transaction(async trx => {
        const owner = trx('issue_dispatch').where({ dispatch_id: dispatchId, generation: dispatchGeneration });
        // Acquire the write lock before reading either ownership or the plan reservation.
        if (!await owner.clone().update({ dispatch_id: dispatchId })) return empty;
        const { started_at: startedAt } = await owner.first('started_at');
        const plan = await trx('plan_issues').where({ dispatch_id: dispatchId, repository, issue_number: issueNumber })
            .whereIn('status', NON_TERMINAL).first('draft_id', 'id');
        if (!plan) return { ...empty, startedAt };
        const draftId = String(plan.draft_id);
        const queueBlocked = await markEpicQueueIssueDispatchRefused(
            { draftId, issueNumber, reason: diskPressureRefusedReason(issueNumber) }, { database: trx, now });
        const released = await updatePlanIssuesWithStatusJournal(
            rows => rows.where({ id: plan.id, dispatch_id: dispatchId, status: PlanIssueStatus.PROCESSING }),
            { status: PlanIssueStatus.PENDING, updated_at: trx.fn.now() }, PlanIssueStatus.PENDING, { database: trx },
        ) > 0;
        await trx('plan_issues').where({ id: plan.id, dispatch_id: dispatchId }).update({ dispatch_id: null });
        return { draftId, released, queueBlocked, startedAt };
    });
    const { draftId } = settled;
    if (!draftId || !settled.released) return settled;
    // Follow-on effects of the status change, for this row's draft only; best effort, the release stands.
    try {
        await notifyEpicQueue(draftId, issueNumber, PlanIssueStatus.PENDING);
        await (await import('./taskPlanningService.js')).checkAndUpdateDraftStatus(draftId);
        await publishPlanIssueActivity(repository, draftId, PlanIssueStatus.PENDING);
    } catch (error) {
        log.warn({ draftId, issueNumber, error: (error as Error).message }, 'Could not propagate the release of a refused plan issue');
    }
    return settled;
}

export async function reportIssueDiskPressureRefusal(
    job: RefusedIssueJob,
    { octokit, database = db, now = Date.now, error }: {
        octokit?: DiskPressureRefusalOctokit; database?: Knex; now?: () => number; error?: unknown;
    } = {},
): Promise<DiskPressureRefusalOutcome> {
    const details = refusalDetails(job, error);
    const { repoOwner, repoName, number } = job.data;
    const log = job.data.correlationId ? logger.withCorrelation(job.data.correlationId) : logger;
    const outcome: DiskPressureRefusalOutcome = { commented: false, planIssueReleased: false, queueBlocked: false };
    if (!repoOwner || !repoName || typeof number !== 'number') return outcome;
    const repository = `${repoOwner}/${repoName}`;
    let inPlan = false;
    let startedAt: number | null | undefined;
    try {
        const plan = await releasePlanIssue({ database, now, log }, job, repository, number);
        startedAt = plan.startedAt;
        inPlan = plan.draftId !== null;
        outcome.planIssueReleased = plan.released;
        outcome.queueBlocked = plan.queueBlocked;
    } catch (error) {
        log.warn({ jobId: job.id, repository, issueNumber: number, error: (error as Error).message }, 'Could not update the plan issue of an issue job refused for disk pressure');
    }
    try {
        const client = octokit ?? await (await import('../auth/githubAuth.js')).getAuthenticatedOctokit();
        await client.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner: repoOwner, repo: repoName, issue_number: number, body: diskPressureRefusalCommentBody(job, { inPlan, now: now(), details, startedAt }),
        });
        outcome.commented = true;
    } catch (error) {
        log.error({ jobId: job.id, repository, issueNumber: number, error: (error as Error).message }, 'Failed to report an issue job refused for disk pressure on the issue');
    }
    log.warn({ jobId: job.id, repository, issueNumber: number, ...outcome, ...(details ? { diskPressureDetails: details } : {}) },
        `Reported an issue job refused for disk pressure${details ? ` (${details})` : ''}`);
    return outcome;
}
