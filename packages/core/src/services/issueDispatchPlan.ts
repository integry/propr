/**
 * The plan issue of a refused dispatch.
 *
 * A plan issue changes only while it points at that dispatch
 * (`plan_issues.issue_dispatch_id`), is not finished, and no other run took it
 * over. The dispatch must have nothing left that can run: its dispatcher is
 * over and no execution it is responsible for is live. It is evaluated each
 * time a dispatcher or an execution ends, in whichever order they do, so the
 * last one to end releases the plan issue, whether or not it was the refused
 * one.
 */
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { PlanIssueStatus, publishPlanIssueActivity } from '../config/planIssueManager.js';
import { notifyEpicQueue, updatePlanIssuesWithStatusJournal } from '../config/planIssueStatusJournal.js';
import { isLiveDispatch, type IssueDispatchRow } from '../queue/issueDispatch.js';
import { LIVE_EXECUTION_STATES, type IssueExecutionRow } from '../queue/issueExecutions.js';
import { diskPressureRefusedReason, markEpicQueueIssueDispatchRefused } from './taskPlanning/epicQueueBlockedHead.js';

export interface PlanIssueRelease {
    /** The plan issue was taken out of `processing`. */
    planIssueReleased: boolean;
    /** The plan's active execution now shows the issue as blocked. */
    queueBlocked: boolean;
}

/** Plan issue states a refusal may still change; every other state is finished or owned by later work. */
const NON_TERMINAL: string[] = [PlanIssueStatus.PENDING, PlanIssueStatus.PROCESSING];

interface LinkedPlanIssue {
    id: number; draft_id: string; repository: string; issue_number: number; status: string;
    task_id: string | null; issue_dispatch_task_id: string | null;
}

/** Whether the dispatch ended refused, without any execution that ran to its end or can still run. */
async function endedRefused(trx: Knex, dispatchId: string, parent: IssueDispatchRow | undefined): Promise<IssueExecutionRow[] | null> {
    if (parent && isLiveDispatch(parent)) return null;
    const executions = await trx<IssueExecutionRow>('issue_dispatch_executions').where({ dispatch_id: dispatchId });
    // Claimed, but its dispatcher ended before the queue had it: it can no longer start, as its record is ended with the release.
    const neverAdded = (row: IssueExecutionRow) => row.state === 'queued' && row.enqueued_at === null;
    if (executions.some(row => row.state === 'completed' || (LIVE_EXECUTION_STATES.includes(row.state) && !neverAdded(row)))) return null;
    return parent?.state === 'refused' || executions.some(row => row.state === 'refused') ? executions : null;
}

/** No task was recorded since the plan issue was linked, or the recorded one is this dispatch's. */
async function isOwn(trx: Knex, planIssue: LinkedPlanIssue, correlationIds: string[]): Promise<boolean> {
    if (!planIssue.task_id || planIssue.task_id === planIssue.issue_dispatch_task_id) return true;
    const task = await trx('tasks').where({ task_id: planIssue.task_id }).first('correlation_id') as { correlation_id: string | null } | undefined;
    return Boolean(task?.correlation_id && correlationIds.includes(task.correlation_id));
}

async function releaseOne(trx: Knex, planIssue: LinkedPlanIssue, now: () => number): Promise<PlanIssueRelease> {
    const { draft_id: draftId, issue_number: issueNumber } = planIssue;
    // Blocked with a renewed claim: once the issue is pending again, the recovery sweep must not dispatch it again at once.
    const queueBlocked = await markEpicQueueIssueDispatchRefused({ draftId, issueNumber, reason: diskPressureRefusedReason(issueNumber) }, { database: trx, now });
    const planIssueReleased = planIssue.status === PlanIssueStatus.PROCESSING && await updatePlanIssuesWithStatusJournal(
        rows => rows.where({ id: planIssue.id, status: PlanIssueStatus.PROCESSING }),
        { status: PlanIssueStatus.PENDING, updated_at: trx.fn.now() }, PlanIssueStatus.PENDING, { database: trx },
    ) > 0;
    return { planIssueReleased, queueBlocked };
}

/**
 * Releases the plan issue of a dispatch that ended refused: its queued
 * execution blocked on the reason and, while it is `processing`, back to
 * `pending`. Everything is read and written in one transaction, so a takeover
 * lands either before it, and is seen, or after it.
 */
export async function releaseRefusedDispatch(
    dispatchId: string, { database = db, now = Date.now }: { database?: Knex; now?: () => number } = {},
): Promise<PlanIssueRelease> {
    const released: LinkedPlanIssue[] = [];
    const outcome: PlanIssueRelease = { planIssueReleased: false, queueBlocked: false };
    await database.transaction(async trx => {
        const parent = await trx<IssueDispatchRow>('issue_dispatch').where({ dispatch_id: dispatchId }).first();
        const executions = await endedRefused(trx, dispatchId, parent);
        if (!executions) return;
        const timestamp = now();
        await trx('issue_dispatch_executions').where({ dispatch_id: dispatchId, state: 'queued' }).whereNull('enqueued_at')
            .update({ state: 'abandoned', finished_at: timestamp, updated_at: timestamp, revision: trx.raw('revision + 1') });
        const correlationIds = [parent?.correlation_id, ...executions.map(row => row.correlation_id)].filter((id): id is string => Boolean(id));
        const linked = await trx<LinkedPlanIssue & { issue_dispatch_id: string }>('plan_issues')
            .where({ issue_dispatch_id: dispatchId }).whereIn('status', NON_TERMINAL) as LinkedPlanIssue[];
        for (const planIssue of linked) {
            if (!await isOwn(trx, planIssue, correlationIds)) {
                logger.info({ draftId: planIssue.draft_id, issueNumber: planIssue.issue_number, taskId: planIssue.task_id }, 'Another run took over the refused plan issue; leaving it as is');
                continue;
            }
            const result = await releaseOne(trx, planIssue, now);
            outcome.planIssueReleased ||= result.planIssueReleased;
            outcome.queueBlocked ||= result.queueBlocked;
            // Settled: no later evaluation of this dispatch concerns it.
            await trx('plan_issues').where({ id: planIssue.id }).update({ issue_dispatch_id: null, issue_dispatch_task_id: null });
            if (result.planIssueReleased) released.push(planIssue);
        }
    });
    for (const planIssue of released) await propagateRelease(planIssue);
    return outcome;
}

/**
 * Settles every plan issue still linked to a dispatch, including one whose
 * dispatch row was since replaced. A release is otherwise attempted only right
 * after an end is recorded; a worker that stops in between, or a release that
 * fails, would leave the plan issue linked with nothing left to run. Each
 * dispatch goes through `releaseRefusedDispatch`, so its eligibility and
 * ownership checks still decide. Returns how many dispatches changed a plan issue.
 */
export async function releaseLinkedRefusedDispatches(
    deps: { database?: Knex; now?: () => number } = {},
): Promise<number> {
    const { database = db } = deps;
    const links = await database('plan_issues').whereNotNull('issue_dispatch_id').whereIn('status', NON_TERMINAL)
        .distinct('issue_dispatch_id') as { issue_dispatch_id: string }[];
    let changed = 0;
    for (const { issue_dispatch_id: dispatchId } of links) {
        try {
            const result = await releaseRefusedDispatch(dispatchId, deps);
            if (result.planIssueReleased || result.queueBlocked) changed += 1;
        } catch (error) {
            logger.warn({ dispatchId, error: (error as Error).message }, 'Could not release the plan issue of a refused issue dispatch');
        }
    }
    return changed;
}

/** Follow-on effects of the status change, for this row's draft only; best effort, the release stands. */
async function propagateRelease({ draft_id: draftId, issue_number: issueNumber, repository }: LinkedPlanIssue): Promise<void> {
    try {
        await notifyEpicQueue(draftId, issueNumber, PlanIssueStatus.PENDING);
        await (await import('./taskPlanningService.js')).checkAndUpdateDraftStatus(draftId);
        await publishPlanIssueActivity(repository, draftId, PlanIssueStatus.PENDING);
    } catch (error) {
        logger.warn({ draftId, issueNumber, error: (error as Error).message }, 'Could not propagate the release of a refused plan issue');
    }
}
