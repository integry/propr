import { advanceFollowupHandoff, HANDOFF_AWAITING_OPERATOR, parseClaimedComments, parseSourceTaskIds, type FollowupHandoffRecord } from './followupHandoffStore.js';
import { recoveryPullClosed } from './followupHandoffDeliveryProof.js';
import type { ResumeFollowupHandoffParams, ResumeOutcome } from './followupHandoffResumeTypes.js';

export async function holdForOperator(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord, reason: string, attempts?: number): Promise<ResumeOutcome> {
    const advanced = await advanceFollowupHandoff(params.store, record, {
        status: HANDOFF_AWAITING_OPERATOR, status_reason: reason,
        ...(attempts === undefined ? {} : { recovery_attempts: attempts, recovery_not_before: null }),
    });
    if (!advanced) return { outcome: 'superseded' };
    await reportHandoffOnTaskTimeline(params, advanced, `awaiting operator: ${reason}`);
    params.log.warn({ taskId: record.task_id, repository: record.repository, pullRequest: record.pull_request, reason, worktreePath: record.worktree_path },
        'Follow-up handoff needs an operator decision; retained work is preserved');
    return { outcome: 'awaiting_operator', reason };
}

/** Best-effort recovery status on the originating task's timeline for the UI/API. */
export async function reportHandoffOnTaskTimeline(
    params: Pick<ResumeFollowupHandoffParams, 'stateManager' | 'log' | 'recoveredBy'>,
    record: FollowupHandoffRecord,
    nextAction: string,
): Promise<void> {
    try {
        const current = await params.stateManager.getTaskState(record.task_id);
        if (!current) return;
        // Host filesystem paths stay off the member-visible timeline; the
        // operator-only status API exposes the retained worktree path instead.
        await params.stateManager.updateHistoryMetadata(record.task_id, current.state, {
            followupPublicationHandoff: {
                phase: record.phase, status: record.status, statusReason: record.status_reason,
                branchName: record.branch_name,
                predecessorTaskIds: parseSourceTaskIds(record),
                ...(successorTaskId(params, record) ? { successorTaskId: successorTaskId(params, record) } : {}),
                nextAction,
            },
        });
    } catch (error) {
        params.log.warn({ taskId: record.task_id, error: (error as Error).message }, 'Could not record follow-up handoff status on the task timeline');
    }
}

export function successorTaskId(params: Pick<ResumeFollowupHandoffParams, 'recoveredBy'>, record: FollowupHandoffRecord): string | null {
    return params.recoveredBy ?? record.successor_task_id ?? null;
}

/** True (and logged) when the PR processing lease was lost: no further mutation may run. */
export function ownershipLost(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): boolean {
    if (!params.isOwnershipLost?.()) return false;
    params.log.warn({ taskId: record.task_id, repository: record.repository, pullRequest: record.pull_request },
        'Lost the PR processing lease during follow-up handoff recovery; stopping before further mutations');
    return true;
}

/** Retain the exact obligation, but stop automatic recovery after a durable finite budget. */
export async function retryPublicationEvidence(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<ResumeOutcome> {
    if (ownershipLost(params, record)) return { outcome: 'ownership_lost' };
    const attempts = (record.recovery_attempts ?? 0) + 1;
    if (attempts >= 5) return holdForOperator(params, record, 'remote_publication_evidence_unavailable', attempts);
    const advanced = await advanceFollowupHandoff(params.store, record, {
        recovery_attempts: attempts,
        recovery_not_before: (params.store.now ?? Date.now)() + 60_000 * 2 ** (attempts - 1),
    });
    if (!advanced) return { outcome: 'superseded' };
    await reportHandoffOnTaskTimeline(params, advanced, 'Remote publication evidence unavailable; retry scheduled');
    return { outcome: 'retry_pending' };
}

/** A previous recovery pass may have restored claims before a crash; withdrawing only
 * this handoff's claims is idempotent and keeps unrelated requests untouched. */
async function withdrawBlockedClaims(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<boolean> {
    try {
        await params.withdrawRestoredComments?.(record, parseClaimedComments(record));
        return true;
    } catch (error) {
        params.log.warn({ taskId: record.task_id, error: (error as Error).message }, 'Could not withdraw restored follow-up claims; publication remains blocked');
        return false;
    }
}

export async function closureHold(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord, withdrawClaims = false, includeDiscussion = false): Promise<ResumeOutcome | null> {
    let closed: boolean | undefined;
    try { closed = await recoveryPullClosed(params, record, includeDiscussion); }
    catch { /* An unreadable state is not closure or authority to requeue work. */ }
    if (ownershipLost(params, record)) return { outcome: 'ownership_lost' };
    if (closed === false) return null;
    const withdrawn = !withdrawClaims || await withdrawBlockedClaims(params, record);
    if (ownershipLost(params, record)) return { outcome: 'ownership_lost' };
    if (!withdrawn) return holdForOperator(params, record, 'publication_claim_withdrawal_failed');
    return closed ? holdForOperator(params, record, 'pr_closed') : retryPublicationEvidence(params, record);
}

/** Already-pushed work may settle its existing receipt without another push. */
export async function prePublicationHold(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<ResumeOutcome | null> {
    if (!['agent_running', 'agent_exited', 'committed'].includes(record.phase)) return null;
    if ((record.recovery_not_before ?? 0) > (params.store.now ?? Date.now)()) return { outcome: 'retry_pending' };
    return closureHold(params, record, record.phase !== 'committed');
}
