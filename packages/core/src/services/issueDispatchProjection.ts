import type { Knex } from 'knex';
import type { DispatchIdentity, DispatchOwnership, DispatchProjection, DispatchSettlement, issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { updatePlanIssuesWithStatusJournal } from '../config/planIssueStatusJournal.js';
import { verifyTasklessPredecessor, type TasklessTerminal } from './tasklessSubmissionTerminal.js';
import { agentBlockedHeadReason } from './taskPlanning/epicQueueBlockedHead.js';
import { blockQueueIssue, ownedIssue, unblockQueueIssue } from './taskPlanning/epicQueueState.js';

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
        settings?: { agent_alias?: string; model_name?: string; run_ultrafix?: boolean; ultrafix_goal?: number | null; ultrafix_max_cycles?: number | null };
        epic?: { executionId: string; position: number; dispatchedAt: number };
    };
    submission?: { id: string; initialClaim?: string; retryOfTask?: string; retryOfDispatch?: TasklessTerminal };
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

/** The active slot, saved occurrence, exact plan row and optional epic claim must
 * all still agree when a worker mutates a plan. Recheck those predicates in
 * the SQL write, not just when looking up the occurrence before it. */
export async function activeDispatchPlan(database: Knex, dispatchId: string, repository: string, issueNumber: number) {
    const attempt = await database('issue_dispatch_attempts').where({ id: dispatchId }).first<{ intent: string }>('intent');
    const occurrence = attempt && (JSON.parse(attempt.intent) as { occurrence?: DispatchOccurrences } | null)?.occurrence;
    const plan = occurrence?.plan;
    if (!occurrence || !plan || occurrence.repository.toLowerCase() !== repository.toLowerCase() || occurrence.issueNumber !== issueNumber) return null;
    const scope = matchedIssue(database, 'plan_issues', occurrence).where({
        id: plan.id, draft_id: plan.draftId, issue_dispatch_id: dispatchId,
    }).whereNotIn('status', ['merged', 'closed'])
        .whereExists(database('issue_dispatch').where({ dispatch_id: dispatchId }).select('generation'))
        .where(q => {
            hasSameTask(q, plan.taskId).orWhereIn('task_id', database('issue_dispatch_jobs')
                .where({ dispatch_id: dispatchId, kind: 'execution' }).whereNotNull('task_key').select('task_key'));
        });
    if (plan.epic) {
        const { owner, item, dispatchedAt } = epicKeys(occurrence, plan, plan.epic);
        scope.whereExists(ownedIssue(database, owner, item).where({ dispatched_at: dispatchedAt })
            .whereIn('state', ['dispatched', 'blocked']).select('issue_number'));
    }
    return { rows: scope };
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
            } else if (plan.startProcessing) {
                // A manual start cannot silently adopt a queue head that became
                // dispatched after ingress inspected the plan.
                const claimed = await trx('epic_execution_queue_issues as item')
                    .join('epic_execution_queues as queue', function () {
                        this.on('item.draft_id', '=', 'queue.draft_id').andOn('item.execution_id', '=', 'queue.execution_id');
                    }).where({ 'item.draft_id': plan.draftId, 'item.issue_number': occurrence.issueNumber, 'queue.status': 'active' })
                    .whereIn('item.state', ['dispatched', 'blocked']).whereNotNull('item.dispatched_at').first('item.issue_number');
                if (claimed) throw new Error('Active epic dispatch occurrence requires its exact claim');
            }
            const target = hasSameTask(activePlanIssue(trx, occurrence, plan), plan.taskId).whereNull('issue_dispatch_id');
            if (plan.updatedAt !== undefined) void target.where({ updated_at: plan.updatedAt });
            const bound = await target.update({
                issue_dispatch_id: identity.dispatch_id,
                ...plan.settings,
                ...(plan.startProcessing ? { status: 'processing' } : {}),
            });
            if (bound !== 1) throw new Error('Plan issue changed before dispatch reservation');
        }
        if (submission) {
            await verifyTasklessPredecessor(trx, identity, occurrence);
            const retry = submission.retryOfTask;
            const base = retry
                ? matchedIssue(trx, 'task_submissions', occurrence).where({ id: submission.id, latest_task_id: retry })
                    .whereIn('state', ['queued', 'failed']).whereNull('dispatch_claim')
                : submission.retryOfDispatch
                ? matchedIssue(trx, 'task_submissions', occurrence).where({ id: submission.id, state: 'failed' })
                    .whereNull('dispatch_claim').whereNull('task_id').whereNull('latest_task_id')
                    .whereExists(trx('issue_dispatch_attempts as prior')
                        .where({ 'prior.id': submission.retryOfDispatch.id, 'prior.issue': identity.issue, 'prior.generation': identity.generation - 1 })
                        .whereNotNull('prior.settled_at').whereNull('prior.started_at').select('prior.id'))
                : submission.initialClaim
                ? matchedIssue(trx, 'task_submissions', occurrence).where({
                    id: submission.id, state: 'issue_created', dispatch_complete: false, dispatch_claim: submission.initialClaim,
                }).whereNull('task_id').whereNull('latest_task_id')
                : pendingSubmission(trx, occurrence, submission.id);
            const binding = {
                issue_dispatch_id: identity.dispatch_id,
                ...(submission.initialClaim || retry || submission.retryOfDispatch ? { state: 'queued', error: null, dispatch_claim: null } : {}),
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

// The webhook defers closure while a dispatch owns the row. Its preflight
// guard or running child may be the only durable witness to that closure.
// Other withdrawals (label removal, user cancellation) remain retryable.
const planClosingFailures = new Set(['claude_processing_failed', 'preflight: cancelled_issue_closed', 'cancelled_issue_closed']);

/** Ignore handoff predecessors: only the outcomes of each final sibling
 * count. A published PR takes precedence over no-change or failure. */
function matrixResult(evidence: DispatchSettlement, queued: boolean) {
    const superseded = new Set(evidence.jobs.map(job => job.handoff_from).filter(Boolean));
    const children = evidence.jobs.filter(job => job.kind === 'execution' && !superseded.has(job.id));
    const prResults = children.filter(job => job.state === 'completed')
        .map(job => /^(?:complete_with_pr|partial_with_pr)(?::([1-9]\d*))?$/u.exec(job.reason ?? ''))
        .filter(match => match !== null);
    const hasPr = prResults.length > 0;
    const prNumber = prResults.map(match => Number(match[1])).find(n => Number.isSafeInteger(n) && n > 0);
    const successful = hasPr || children.some(job => job.state === 'completed');
    const blockedRun = !successful && children.some(job => job.state === 'failed' && job.reason === 'blocked');
    const allFailed = children.length > 0
        ? children.every(job => job.state === 'failed' && planClosingFailures.has(job.reason ?? ''))
        : evidence.jobs.length === 1 && evidence.jobs.some(job => job.kind === 'parent' && job.effects_started_at === null
            && job.state === 'failed' && job.reason === 'cancelled_issue_closed');
    const mergeNoChange = !hasPr && children.some(job => job.state === 'completed' && (job.reason === 'no_change_auto_merge'
        || (queued && job.reason === 'no_change_completed')));
    // A terminal request with no successful implementation, PR, or reported
    // blocker must not release the slot while leaving the plan "processing".
    const retryable = !hasPr && !mergeNoChange && !blockedRun && !allFailed;
    return { successful, blockedRun, allFailed, mergeNoChange, hasPr, prNumber, retryable };
}

const linkedReview = (status: string) => ['under_review', 'in_refinement', 'refinement_processing'].includes(status);
type MatrixResult = ReturnType<typeof matrixResult>;

async function observedPRMerge(database: Knex, repository: string, prNumber: number): Promise<boolean> {
    // PR merges are permanent. Unlike the mirror's mutable "closed" outcome,
    // a merged_at timestamp or merge event cannot be invalidated by a reopen.
    const [durable, journal] = await Promise.all([
        database('notification_pull_request_state').where({ pr_number: prNumber })
            .whereRaw('lower(repository) = ?', [repository.toLowerCase()]).whereNotNull('merged_at').first('pr_number'),
        database('repository_events').where({ domain: 'pull_request', type: 'merged', entity_id: String(prNumber), pr_number: prNumber })
            .whereRaw('lower(repository) = ?', [repository.toLowerCase()]).first('seq'),
    ]);
    return Boolean(durable || journal);
}

async function projectedPlanOutcome(trx: Knex.Transaction, occurrence: DispatchOccurrences, row: {
    status: string; pr_number: number | null;
}, { matrix, refusal }: { matrix: MatrixResult; refusal: boolean }): Promise<{ status: string; pr_number?: number } | null> {
    const linked = linkedReview(row.status);
    const prNumber = linked ? row.pr_number : matrix.prNumber;
    if (prNumber && await observedPRMerge(trx, occurrence.repository, prNumber)) return { status: 'merged', pr_number: prNumber };
    // A linked PR (including a sibling's) owns review/merge/closure.
    if (linked) return null;
    if (prNumber) return { status: 'under_review', pr_number: prNumber };
    if (refusal || matrix.retryable) return { status: 'pending' };
    if (matrix.mergeNoChange) return { status: 'merged' };
    return matrix.allFailed ? { status: 'closed' } : null;
}

async function settleEpic(trx: Knex.Transaction, occurrence: DispatchOccurrences, plan: NonNullable<DispatchOccurrences['plan']>,
    { refusal, retryable, successful, allFailed, blockedRun, status, startedAt, now }: {
        refusal: boolean; retryable: boolean; successful: boolean; allFailed: boolean; blockedRun: boolean; status: string; startedAt: number | null; now: () => number;
    }) {
    if (!plan.epic) return true;
    const { owner, item, dispatchedAt } = epicKeys(occurrence, plan, plan.epic);
    const exact = await ownedIssue(trx, owner, item).where({ dispatched_at: dispatchedAt }).whereIn('state', ['dispatched', 'blocked']).first('state');
    if (!exact) {
        return false;
    }
    const timestamp = now();
    const dispatchFailed = refusal || retryable;
    if ((dispatchFailed || blockedRun) && !linkedReview(status)) {
        const blocked = await blockQueueIssue(trx, owner, item, {
            kind: dispatchFailed ? 'dispatch_failed' : 'agent_blocked',
            reason: refusal ? dispatchDiskRefusalReason(occurrence.issueNumber, startedAt)
                : retryable ? `Issue #${occurrence.issueNumber} did not complete its dispatch. Check the run and retry the issue.`
                : agentBlockedHeadReason(occurrence.issueNumber),
            timestamp, guard: query => { void query.where({ dispatched_at: dispatchedAt }); },
        });
        if (!blocked) {
            return false;
        }
        if (dispatchFailed) await ownedIssue(trx, owner, item).where({ dispatched_at: dispatchedAt, state: 'blocked', blocked_kind: 'dispatch_failed' })
            .update({ dispatched_at: timestamp });
    } else if (successful || allFailed || linkedReview(status)) {
        // The occurrence was checked inside this transaction; do not touch another kind of hold.
        await unblockQueueIssue(trx, owner, item, { timestamp, kinds: ['agent_blocked'] });
    }
    return true;
}

async function settlePlan(trx: Knex.Transaction, identity: DispatchIdentity, occurrence: DispatchOccurrences, {
    plan, evidence, refusal, now,
}: { plan: NonNullable<DispatchOccurrences['plan']>; evidence: DispatchSettlement; refusal: boolean; now: () => number }) {
    const target = () => matchedIssue(trx, 'plan_issues', occurrence).where({
        id: plan.id, draft_id: plan.draftId, issue_dispatch_id: identity.dispatch_id,
    });
    const row = await target().first<{ status: string; task_id: string | null; pr_number: number | null; updated_at: string | null }>(
        'status', 'task_id', 'pr_number', 'updated_at',
    );
    if (!row) return;
    const runKeys = new Set(evidence.jobs.filter(job => job.kind === 'execution').flatMap(job => [job.task_key, job.run_key]).filter(Boolean));
    const stillOwned = row.task_id === plan.taskId || runKeys.has(row.task_id);
    const release = () => target().update({ issue_dispatch_id: null });
    if (!stillOwned || !(['pending', 'processing'].includes(row.status) || linkedReview(row.status))) {
        await release();
        return;
    }
    const matrix = matrixResult(evidence, Boolean(plan.epic));
    if (!await settleEpic(trx, occurrence, plan, { ...matrix, refusal, status: row.status, startedAt: evidence.startedAt, now })) {
        await release();
        return;
    }
    const next = await projectedPlanOutcome(trx, occurrence, row, { matrix, refusal });
    if (!next) {
        const attributedTask = evidence.jobs.some(job => job.kind === 'execution' && job.task_key === row.task_id);
        if (row.status === 'processing' && row.task_id && row.updated_at && attributedTask && (matrix.blockedRun || matrix.hasPr)) {
            await trx('issue_dispatch_parked_plans').insert({
                dispatch_id: identity.dispatch_id, plan_issue_id: plan.id, draft_id: plan.draftId, task_id: row.task_id,
                revision: row.updated_at, reason: matrix.blockedRun ? 'agent_blocked' : 'pr_link_unverified',
            });
        }
        await release();
        return;
    }
    const changed = await updatePlanIssuesWithStatusJournal(
        query => hasSameTask(query.where({
            id: plan.id, draft_id: plan.draftId, issue_dispatch_id: identity.dispatch_id, status: row.status,
        }), row.task_id),
        { ...next, issue_dispatch_id: null, updated_at: trx.fn.now() }, next.status, { database: trx },
    );
    if (changed && next.status !== row.status) await trx('issue_dispatch_plan_refreshes')
        .insert({ dispatch_id: identity.dispatch_id, draft_id: plan.draftId }).onConflict('dispatch_id').ignore();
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
export function reserveProjectedDispatch(
    ledger: Ledger, request: Reservation, occurrence: DispatchOccurrences, validate?: (trx: Knex.Transaction) => Promise<void>,
) {
    return ledger.reserve({ ...request, intent: { request: request.intent, occurrence } }, async (trx, identity) => {
        await validate?.(trx);
        await bindDispatchOccurrences(occurrence)(trx, identity);
    });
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
        const attempt = await trx('issue_dispatch_attempts').where({ id: dispatch.dispatch_id }).first('intent');
        const occurrence: DispatchOccurrences | undefined = attempt && JSON.parse(attempt.intent)?.occurrence;
        const plan = occurrence?.plan;
        if (occurrence && plan) {
            const scope = await activeDispatchPlan(trx, dispatch.dispatch_id, occurrence.repository, occurrence.issueNumber);
            if (scope) {
                const child = await trx('issue_dispatch_jobs').where({ id: owner.jobId, dispatch_id: dispatch.dispatch_id }).first('handoff_from');
                const predecessor = child?.handoff_from ? await trx('issue_dispatch_jobs')
                    .where({ id: child.handoff_from, dispatch_id: dispatch.dispatch_id }).first('task_key') : null;
                // Only an initial child can take the observed task, or its
                // successor can take the task it replaces. Unrelated siblings
                // and a different epic occurrence retain their own links.
                const target = scope.rows.whereIn('status', ['pending', 'processing']);
                const currentTask = predecessor?.task_key ?? plan.taskId;
                await hasSameTask(target, currentTask).update({ task_id: task, updated_at: trx.fn.now() });
            }
        }
        await trx('task_submissions').where({ issue_dispatch_id: dispatch.dispatch_id }).where({ state: 'queued' })
            .update({
                task_id: trx.raw('coalesce(task_id, ?)', [task]),
                latest_task_id: task,
            });
    });
}
