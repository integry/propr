import { createHash } from 'node:crypto';
import { DelayedError, UnrecoverableError, type Job, type Queue } from 'bullmq';
import {
    bindProjectedDispatchTask, consumeIssueDispatch, db, deferIssueJobOnDiskPressure, deliverIssueDispatches, endIssueDiskPressureWait, getIssueQueue, reconcileIssueDispatchEffects,
    isDurableIssueTriggerStillCurrent, isWorktreeDiskPressureError, issueDispatchLedger, logger, repositoryStorageLifecycle, worktreeDiskPressureDetails, type DispatchOwnership, type IssueDispatchEnvelope,
    type IssueJobData, type JobResult,
} from '@propr/core';
import type { MainJobData } from '../workerFactory.js';
import { publishOwnedFollowup } from './durableIssueFollowupComment.js';
import { publishOwnedLabels } from './durableIssueLabelProjection.js';
import { handleDispatch } from './issueJobDispatcher.js';
import { processGitHubIssueJob } from './processGitHubIssueJob.js';
import type { IssueExecutionLifecycle } from './issueJob/types.js';

type Ledger = ReturnType<typeof issueDispatchLedger>;
type VersionedJob = Job<IssueDispatchEnvelope>;

const malformed = () => new UnrecoverableError('Invalid persisted issue dispatch request');
const lostClaim = () => new UnrecoverableError('Issue dispatch lost its active claim');

function issueData(payload: unknown, owner: DispatchOwnership, kind: IssueDispatchEnvelope['kind']): IssueJobData {
    if (!payload || typeof payload !== 'object') throw malformed();
    const data = payload as IssueJobData;
    if (typeof data.repoOwner !== 'string' || typeof data.repoName !== 'string'
        || !data.repoOwner || !data.repoName || !Number.isSafeInteger(data.number) || data.number < 1
        || (data.isChildJob === true) !== (kind === 'execution')) throw malformed();
    return {
        ...data,
        ...(kind === 'parent' ? { dispatchId: owner.identity.dispatch_id } : {}),
    };
}

/** Reuse the production processor's progress and capacity APIs, but keep
 * each admissible payload update in SQLite, not in BullMQ's envelope. */
function processorJob(job: VersionedJob, data: IssueJobData, owner: DispatchOwnership, ledger: Ledger): Job<IssueJobData> {
    const facade = Object.create(job) as Job<IssueJobData>;
    facade.name = 'processGitHubIssue';
    facade.data = data;
    facade.updateData = async next => {
        if (!await ledger.saveRuntimePayload(owner, next)) throw lostClaim();
        facade.data = next;
    };
    facade.updateProgress = progress => job.updateProgress(progress);
    facade.moveToDelayed = async (when, token) => {
        if (!await ledger.allowRetry(owner, when)) throw lostClaim();
        await job.moveToDelayed(when, token);
    };
    return facade;
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

const delayed = (error: unknown) => error instanceof DelayedError || (error as { name?: string } | null)?.name === 'DelayedError';

async function runMatrix(job: Job<IssueJobData>, ledger: Ledger, owner: DispatchOwnership): Promise<JobResult> {
    return handleDispatch(job, async (children, receipt) => {
        const entries = children.map(child => {
            const key = JSON.stringify([child.data.agentAlias, child.data.modelName, child.data.baseBranch]);
            const suffix = createHash('sha256').update(key).digest('hex').slice(0, 12);
            return {
                key,
                payload: {
                    ...child.data, durableLabels: undefined, durableRouteLabels: undefined, durableFollowup: undefined,
                    correlationId: `${child.data.correlationId ?? owner.identity.dispatch_id}-${suffix}`,
                    dispatchId: owner.identity.dispatch_id,
                },
            };
        });
        if (!await ledger.completeParent(owner, entries, async (trx, dispatch) => {
            const submission = receipt.submission;
            if (submission) {
                const modified = await trx('task_submissions').where({
                    id: submission.id, issue_dispatch_id: dispatch.dispatch_id, retry_event_id: receipt.observedEventId,
                }).whereIn('state', ['queued', 'failed']).update({
                    dispatch_complete: true, state: 'queued', error: null,
                    ...(receipt.triggerEventId ? { retry_event_id: receipt.triggerEventId } : {}),
                });
                if (modified !== 1) throw new Error('The dispatch no longer owns its submission receipt');
            }
            if (receipt.request) {
                const modified = await trx('issue_retry_request_states')
                    .where({ id: receipt.request.id, requester_id: receipt.request.requesterId, comment_id: receipt.request.commentId })
                    .whereNull('consumed_at').update({ consumed_at: Date.now(), owed_issue: null, recorded_at: Date.now() });
                if (modified !== 1) throw new Error('The retry request is no longer available for this dispatch');
            }
        })) throw lostClaim();
    });
}

async function runChild(job: Job<IssueJobData>, ledger: Ledger, owner: DispatchOwnership): Promise<JobResult> {
    let handedOff = false;
    const lifecycle: IssueExecutionLifecycle = {
        async bindTask(taskId) {
            if (!await bindProjectedDispatchTask(ledger, owner, taskId)) throw lostClaim();
        },
        async startWork() {
            if (!await ledger.recordExecutionStart(owner)) throw lostClaim();
        },
        async waitForRateLimit(payload, retryAt) {
            // The agent returned a rate-limit outcome and the handler has
            // completed its external updates. Commit before processor cleanup
            // or Redis acknowledgement can interrupt the handoff.
            const receipt = await ledger.handoffExecution(owner, { payload, notBefore: retryAt, reason: 'rate_limit' });
            if (receipt.outcome === 'stale') throw lostClaim();
            handedOff = true;
        },
    };
    const result = await processGitHubIssueJob(job, lifecycle);
    if (handedOff) return result;
    const successful = ['complete_with_pr', 'claude_success_no_changes'].includes(result.status);
    if (!await ledger.finish(owner, successful ? 'completed' : 'failed', successful ? null : String(result.reason ?? result.status))) throw lostClaim();
    return result;
}

/** The production worker can execute this transport. It never uses the copy
 * of an issue request in Redis for launch. Admission/cutover policy lives on
 * the producer side; an unknown or duplicate delivery has no side effects. */
export async function processDurableIssueDispatch(
    job: VersionedJob,
    beforeProcess?: (job: Job<MainJobData>) => Promise<JobResult | null>,
    ledger = issueDispatchLedger(db),
): Promise<JobResult> {
    const receipt = await consumeIssueDispatch(ledger, job, async (owner, payload) => {
        try {
            const scoped = processorJob(job, issueData(payload, owner, job.data.kind), owner, ledger);
            return await deferIssueJobOnDiskPressure(scoped, () => repositoryStorageLifecycle.use(async () => {
                if (!await ledger.beginEffects(owner)) throw lostClaim();
                await endIssueDiskPressureWait(scoped);
                const stopped = await beforeProcess?.(scoped);
                if (stopped) {
                    if (!await ledger.finish(owner, 'failed', String(stopped.reason ?? stopped.status))) throw lostClaim();
                    return stopped;
                }
                if (job.data.kind === 'execution') return await runChild(scoped, ledger, owner);
                if (!await isDurableIssueTriggerStillCurrent(scoped.data)) {
                    if (!await ledger.finish(owner, 'failed', 'intent_not_current')) throw lostClaim();
                    return { status: 'cancelled', reason: 'intent_not_current' };
                }
                if (!await publishOwnedFollowup(scoped, owner.identity.dispatch_id)) {
                    await scoped.moveToDelayed(Date.now() + 60_000, job.token);
                    throw new DelayedError();
                }
                await publishOwnedLabels(scoped.data);
                const result = await runMatrix(scoped, ledger, owner);
                if (result.status !== 'dispatched') {
                    if (['retry_request_unreconciled', 'trigger_history_unordered'].includes(String(result.reason))) {
                        await scoped.moveToDelayed(Date.now() + 30_000, job.token);
                        throw new DelayedError();
                    }
                    if (!await ledger.finish(owner, 'failed', String(result.reason ?? result.status))) throw lostClaim();
                }
                return result;
            }, {
                filesystem: process.env.GIT_WORKTREES_BASE_PATH || '/tmp/git-processor/worktrees',
                reserveBytes: Number(process.env.WORKTREE_ADMISSION_RESERVE_BYTES || 2 * 1024 ** 3),
                taskBytes: Number(process.env.WORKTREE_TASK_BUDGET_BYTES || 1024 ** 3),
            }));
        } catch (error) {
            if (delayed(error)) throw error;
            const diskRefusal = isWorktreeDiskPressureError(error);
            if ((job.data.kind === 'parent' || diskRefusal) && !(error instanceof UnrecoverableError)
                && job.attemptsMade + 1 < (job.opts.attempts ?? 1)) {
                if (!await ledger.allowRetry(owner)) throw lostClaim();
                throw error;
            }
            if (diskRefusal) await ledger.finish(owner, 'refused', worktreeDiskPressureDetails(error) ?? reason(error));
            // An execution throwing is not sufficient proof that a remote
            // runtime or a replacement stopped. Preserve its claim for the
            // provider-aware reconciliation path rather than blindly replay.
            else if (job.data.kind === 'parent') await ledger.finish(owner, 'failed', reason(error));
            throw error;
        }
    });
    return receipt.outcome === 'processed' ? receipt.result : { status: 'skipped', reason: 'stale_dispatch_delivery' };
}

export async function recoverDurableIssueDispatches() {
    const effects = await reconcileIssueDispatchEffects();
    const ledger = issueDispatchLedger(db);
    if (!(await ledger.unsettled()).length) return effects;
    // This typed view addresses only versioned IDs recorded by the ledger.
    const queue = await getIssueQueue() as unknown as Queue<IssueDispatchEnvelope>;
    for (const { owner, effectsStarted } of await ledger.runningClaims()) {
        const delivery = await queue.getJob(owner.jobId);
        const state = await delivery?.getState();
        if (state === 'active' || state === 'waiting' || state === 'delayed' || state === 'prioritized') continue;
        if (!effectsStarted) {
            await ledger.revokeBeforeEffects(owner);
        } else {
            // A missing job or terminal transport state is not a runner exit
            // receipt. Do not retry; make this recoverable by investigation.
            logger.warn({ dispatchId: owner.identity.dispatch_id, jobId: owner.jobId, queueState: state ?? 'missing' },
                'Issue dispatch needs reconciliation: previous execution may still be active');
        }
    }
    await deliverIssueDispatches(ledger, queue, { includePublished: true });
    return effects;
}

export async function isVersionedIssueTask(taskId: string): Promise<boolean> {
    return Boolean(await db('issue_dispatch_jobs').where({ task_key: taskId }).first('id'));
}
