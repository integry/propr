import type { Knex } from 'knex';
import type { DispatchIdentity, DispatchOwnership, DispatchProjection, DispatchSettlement, issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { updatePlanIssuesWithStatusJournal } from '../config/planIssueStatusJournal.js';
import { blockQueueIssue, ownedIssue } from './taskPlanning/epicQueueState.js';

export interface DispatchOccurrences {
    repository: string;
    issueNumber: number;
    plan?: {
        id: number;
        draftId: string;
        /** Task observed when the caller prepared its reservation. */
        taskId: string | null;
        updatedAt?: string;
        startProcessing?: boolean;
        epic?: { executionId: string; position: number; dispatchedAt: number };
    };
    submission?: { id: string; initialClaim?: string; retryOfTask?: string };
}

function matchedIssue(trx: Knex, table: string, occurrence: DispatchOccurrences) {
    return trx(table).whereRaw('lower(repository) = ?', [occurrence.repository.toLowerCase()]).where('issue_number', occurrence.issueNumber);
}

function activePlanIssue(trx: Knex, occurrence: DispatchOccurrences, plan: NonNullable<DispatchOccurrences['plan']>) {
    return matchedIssue(trx, 'plan_issues', occurrence).where({ id: plan.id, draft_id: plan.draftId }).whereIn('status', ['pending', 'processing']);
}

const hasSameTask = (row: Knex.QueryBuilder, taskId: string | null) => taskId ? row.where('task_id', taskId) : row.whereNull('task_id');

function pendingSubmission(trx: Knex, occurrence: DispatchOccurrences, id: string) {
    return matchedIssue(trx, 'task_submissions', occurrence).where({ id, state: 'queued', dispatch_complete: false })
        .whereNull('task_id').whereNull('latest_task_id').whereNull('dispatch_claim');
}

function epicKeys(occurrence: DispatchOccurrences, plan: NonNullable<DispatchOccurrences['plan']>, epic: NonNullable<NonNullable<DispatchOccurrences['plan']>['epic']>) {
    return {
        owner: { draftId: plan.draftId, executionId: epic.executionId },
        item: { issueNumber: occurrence.issueNumber, position: epic.position },
        dispatchedAt: epic.dispatchedAt,
    };
}

/** Passed to ledger.reserve: a stale caller cannot claim a different plan or
 * submission occurrence. This function performs no external side effect. */
export function bindDispatchOccurrences(occurrence: DispatchOccurrences) {
    return async (trx: Knex.Transaction, identity: DispatchIdentity): Promise<void> => {
        const { plan, submission } = occurrence;
        if (plan) {
            if (plan.epic) {
                const { owner, item, dispatchedAt } = epicKeys(occurrence, plan, plan.epic);
                const boundEpic = await ownedIssue(trx, owner, item).where({ dispatched_at: dispatchedAt }).whereIn('state', ['dispatched', 'blocked']).first('issue_number');
                if (!boundEpic) throw new Error('Epic dispatch occurrence changed before reservation');
            }
            const target = hasSameTask(activePlanIssue(trx, occurrence, plan), plan.taskId).whereNull('issue_dispatch_id');
            if (plan.updatedAt !== undefined) void target.where({ updated_at: plan.updatedAt });
            const bound = await target.update({
                issue_dispatch_id: identity.dispatch_id,
                ...(plan.startProcessing ? { status: 'processing' } : {}),
            });
            if (bound !== 1) throw new Error('Plan issue changed before dispatch reservation');
        }
        if (submission) {
            const retry = submission.retryOfTask;
            const base = retry
                ? matchedIssue(trx, 'task_submissions', occurrence).where({ id: submission.id, latest_task_id: retry })
                    .whereIn('state', ['queued', 'failed']).whereNull('dispatch_claim')
                : submission.initialClaim
                ? matchedIssue(trx, 'task_submissions', occurrence).where({
                    id: submission.id, state: 'issue_created', dispatch_complete: false, dispatch_claim: submission.initialClaim,
                }).whereNull('task_id').whereNull('latest_task_id')
                : pendingSubmission(trx, occurrence, submission.id);
            const binding = {
                issue_dispatch_id: identity.dispatch_id,
                ...(submission.initialClaim || retry ? { state: 'queued', error: null, dispatch_claim: null } : {}),
            };
            const bound = await base.whereNull('issue_dispatch_id').update(binding);
            if (bound !== 1) throw new Error('Submission changed before dispatch reservation');
        }
    };
}

export function dispatchDiskRefusalReason(issueNumber: number, startedAt: number | null): string {
    return `Issue #${issueNumber}: the worker refused an attempt because its working-copy disk had no free space. `
        + (startedAt === null ? '' : 'An earlier execution started and its work may remain. ')
        + 'Free space on the worker host, then retry the issue.';
}

async function settlePlan(trx: Knex.Transaction, identity: DispatchIdentity, occurrence: DispatchOccurrences, {
    plan, evidence, refusal, now,
}: { plan: NonNullable<DispatchOccurrences['plan']>; evidence: DispatchSettlement; refusal: boolean; now: () => number }) {
    const target = () => matchedIssue(trx, 'plan_issues', occurrence).where({
        id: plan.id, draft_id: plan.draftId, issue_dispatch_id: identity.dispatch_id,
    });
    const row = await target().first<{ status: string; task_id: string | null }>('status', 'task_id');
    if (!row) return;
    const runKeys = new Set(evidence.jobs.filter(job => job.kind === 'execution').flatMap(job => [job.task_key, job.run_key]).filter(Boolean));
    const stillOwned = row.task_id === plan.taskId || runKeys.has(row.task_id);
    if (!refusal || !stillOwned || !['pending', 'processing'].includes(row.status)) {
        await target().update({ issue_dispatch_id: null });
        return;
    }
    if (plan.epic) {
        const { owner, item, dispatchedAt } = epicKeys(occurrence, plan, plan.epic);
        const reason = dispatchDiskRefusalReason(occurrence.issueNumber, evidence.startedAt);
        const timestamp = now();
        const blocked = await blockQueueIssue(trx, owner, item, {
            kind: 'dispatch_failed', reason, timestamp,
            guard: query => { void query.where({ dispatched_at: dispatchedAt }); },
        });
        if (!blocked) {
            // The occurrence was replaced or settled. Do not reset the shared plan row.
            await target().update({ issue_dispatch_id: null });
            return;
        }
        await ownedIssue(trx, owner, item).where({ dispatched_at: dispatchedAt, state: 'blocked', blocked_kind: 'dispatch_failed' })
            .update({ dispatched_at: timestamp });
    }
    await updatePlanIssuesWithStatusJournal(
        query => hasSameTask(query.where({
            id: plan.id, draft_id: plan.draftId, issue_dispatch_id: identity.dispatch_id, status: row.status,
        }), row.task_id),
        { status: 'pending', issue_dispatch_id: null, updated_at: trx.fn.now() }, 'pending', { database: trx },
    );
}

/** Passed to ledger.settle. Writes commit with release of the dispatch slot;
 * a thrown write leaves the prior dispatch recoverable after restart. */
export function projectDispatchOccurrences(occurrence: DispatchOccurrences, now = Date.now): DispatchProjection {
    return async (trx, identity, evidence) => {
        const superseded = new Set(evidence.jobs.map(job => job.handoff_from).filter(Boolean));
        const finalJobs = evidence.jobs.filter(job => !superseded.has(job.id));
        const executed = finalJobs.some(job => job.kind === 'execution' && job.state === 'completed');
        const refused = !executed && finalJobs.some(job => job.state === 'refused');
        if (refused) {
            const rejected = finalJobs.find(job => job.state === 'refused' && job.reason);
            await trx('issue_dispatch_refusal_reports').insert({
                dispatch_id: identity.dispatch_id, repository: occurrence.repository, issue_number: occurrence.issueNumber,
                started_at: evidence.startedAt, reason: dispatchDiskRefusalReason(occurrence.issueNumber, evidence.startedAt),
                measurement: rejected?.reason ?? null,
            }).onConflict('dispatch_id').ignore();
        }
        if (occurrence.plan) await settlePlan(trx, identity, occurrence, { plan: occurrence.plan, evidence, refusal: refused, now });
        const { submission } = occurrence;
        if (submission) {
            const target = { id: submission.id, issue_dispatch_id: identity.dispatch_id };
            const failed = finalJobs.find(job => job.state === 'failed' || job.state === 'refused');
            if (!executed && failed) {
                const ownedTasks = evidence.jobs.flatMap(job => [job.task_key, job.run_key]).filter((task): task is string => Boolean(task));
                if (submission.retryOfTask) ownedTasks.push(submission.retryOfTask);
                await matchedIssue(trx, 'task_submissions', occurrence).where(target).where({ state: 'queued' })
                    .whereNull('dispatch_claim')
                    .where(q => q.whereNull('latest_task_id').orWhereIn('latest_task_id', ownedTasks)).update({
                    state: 'failed',
                    error: refused ? dispatchDiskRefusalReason(occurrence.issueNumber, evidence.startedAt)
                        : `Issue dispatch failed: ${failed.reason ?? 'No execution completed.'}`,
                });
            }
            await matchedIssue(trx, 'task_submissions', occurrence).where(target).update({ issue_dispatch_id: null });
        }
    };
}

type Ledger = ReturnType<typeof issueDispatchLedger>;
type Reservation = Parameters<Ledger['reserve']>[0];

/** Store the occurrence snapshot as part of the accepted request, not in an
 * in-memory callback only. The recovery process uses this same fenced scope. */
export function reserveProjectedDispatch(ledger: Ledger, request: Reservation, occurrence: DispatchOccurrences) {
    return ledger.reserve({ ...request, intent: { request: request.intent, occurrence } }, bindDispatchOccurrences(occurrence));
}

export function settleProjectedDispatch(ledger: Ledger, identity: DispatchIdentity, now = Date.now): Promise<boolean> {
    return ledger.settle(identity, (trx, active, evidence) => {
        const saved = evidence.intent as { occurrence?: DispatchOccurrences } | null;
        if (!saved?.occurrence || typeof saved.occurrence.repository !== 'string' || !Number.isSafeInteger(saved.occurrence.issueNumber)) {
            throw new Error('Issue dispatch missing its recorded occurrence');
        }
        return projectDispatchOccurrences(saved.occurrence, now)(trx, active, evidence);
    });
}

/** Project task ownership only onto the exact rows already bound by reserve.
 * A sibling remains a valid runner but cannot overwrite another sibling's
 * plan link; its claim is still retained as refusal/settlement evidence. */
export function bindProjectedDispatchTask(ledger: Ledger, owner: DispatchOwnership, task: string): Promise<boolean> {
    return ledger.bindTask(owner, task, async (trx, dispatch) => {
        await trx('plan_issues').where({ issue_dispatch_id: dispatch.dispatch_id })
            .whereIn('status', ['pending', 'processing']).whereNull('task_id')
            .update({ task_id: task, updated_at: trx.fn.now() });
        await trx('task_submissions').where({ issue_dispatch_id: dispatch.dispatch_id }).where({ state: 'queued' })
            .update({
                task_id: trx.raw('coalesce(task_id, ?)', [task]),
                latest_task_id: task,
            });
    });
}
