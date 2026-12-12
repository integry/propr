import type { Knex } from 'knex';
import { db, issueDispatchLedger, kickIssueDispatchPublication, type IssueJobData } from '@propr/core';
import { createTaskReplacementStore } from './store.js';
import type { TaskReplacementService } from './service.js';

type Ledger = ReturnType<typeof issueDispatchLedger>;
type Pending = Awaited<ReturnType<Ledger['pendingProviderRetries']>>[number];

/** A versioned task must never use the legacy queue path. Reuse the
 * replacement service's persisted successor ID so an interrupted handoff
 * replays precisely the same child. */
export async function enqueueDurableIssueReplacement(data: IssueJobData, jobId: string, database: Knex = db): Promise<boolean> {
    if (!data.replacesTaskId) return false;
    const source = await database('issue_dispatch_jobs').where({ task_key: data.replacesTaskId })
        .whereNotNull('provider_retry_error').first('id', 'dispatch_id');
    if (!source) {
        if (await database('issue_dispatch_jobs').where({ task_key: data.replacesTaskId }).first('id')) {
            throw new Error('Issue replacement has no verified runtime stop receipt');
        }
        return false;
    }
    const delivered = await database('issue_dispatch_jobs').where({
        id: jobId, handoff_from: source.id, dispatch_id: source.dispatch_id,
    }).first('id');
    const ledger = issueDispatchLedger(database);
    if (delivered) {
        kickIssueDispatchPublication(ledger, source.dispatch_id);
        return true;
    }
    const pending = (await ledger.pendingProviderRetries()).find(entry => entry.owner.jobId === source.id);
    if (!pending) throw new Error('Replacement no longer owns its predecessor');
    const receipt = await ledger.handoffExecution(pending.owner, {
        payload: { ...data, dispatchId: source.dispatch_id }, successorId: jobId, notBefore: 0, reason: 'provider_transient',
    });
    if (receipt.outcome === 'stale') throw new Error('Issue replacement handoff lost ownership');
    kickIssueDispatchPublication(ledger, source.dispatch_id);
    return true;
}

export async function settleDurableProviderRetry(
    ledger: Ledger, pending: Pending, service: TaskReplacementService, database: Knex = db,
): Promise<void> {
    const { taskId, error, owner } = pending;
    const task = await createTaskReplacementStore(database).loadTask(taskId);
    if (!task || !task.latestState) throw new Error('Can not verify the predecessor task state for its provider retry');
    if (task.replacedByTaskId) return; // the replacement service's delivery sweep owns it
    if (task.latestState !== 'failed') {
        if (['cancelled', 'completed'].includes(task.latestState)) await ledger.finish(owner, 'failed', task.latestState);
        return;
    }
    const outcome = await service.complete({ taskId, error, cause: 'provider_transient' });
    if (outcome.action === 'skipped') await ledger.finish(owner, 'failed', `provider: ${error}`);
    // 'none' can mean a concurrent attempt has claimed a replacement. Its
    // pending-delivery receipt, not this caller, decides when to release.
}
