import { createHash } from 'node:crypto';
import path from 'node:path';
import { DelayedError, UnrecoverableError, type Job, type Queue } from 'bullmq';
import {
    bindProjectedDispatchTask, consumeIssueDispatch, currentDispatchProcessIdentity, DURABLE_ISSUE_JOB, db, deferIssueJobOnDiskPressure, deliverIssueDispatches, endIssueDiskPressureWait, getIssueQueue, reconcileIssueDispatchEffects, recoverInterruptedIssueDispatch,
    readDurableIssueTriggerWithdrawal, isWorktreeDiskPressureError, issueDispatchLedger, kickIssueDispatchPublication, issueExecutionKnownStopped, publishDurablePlanPreparation, logger, withIssueExecutionEvidence, repositoryStorageLifecycle, worktreeDiskPressureDetails, type DispatchOwnership, type IssueDispatchEnvelope,
    type IssueExecutionEvidence, type IssueJobData, type JobResult, type StagedLocalWorktreeStop,
} from '@propr/core';
import type { MainJobPreflight } from '../workerFactory.js';
import { getTaskReplacementService } from '../taskReplacement/index.js';
import { settleDurableProviderRetry } from '../taskReplacement/durableIssueReplacement.js';
import { isTransientProviderError } from '../taskReplacement/policy.js';
import { sanitizeErrorMessage } from './errorSanitizer.js';
import { publishOwnedFollowup } from './durableIssueFollowupComment.js';
import { publishOwnedLabels } from './durableIssueLabelProjection.js';
import { prepareInterruptedIssueTask } from './durableIssueDispatchRecovery.js';
import { createIssueDispatchTerminalReceipts } from './durableIssueDispatchTerminalReceipt.js';
import { durableIssueChildKey } from './issueDispatchIdentity.js';
import { handleDispatch } from './issueJobDispatcher.js';
import { processGitHubIssueJob } from './processGitHubIssueJob.js';
import type { IssueExecutionLifecycle } from './issueJob/types.js';

type Ledger = ReturnType<typeof issueDispatchLedger>;
type VersionedJob = Job<IssueDispatchEnvelope>;
const terminalReceipts = createIssueDispatchTerminalReceipts();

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
        durableDispatchId: owner.identity.dispatch_id,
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
            const key = durableIssueChildKey(child.data);
            const suffix = createHash('sha256').update(key).digest('hex').slice(0, 12);
            return {
                key,
                payload: {
                    ...child.data, durableLabels: undefined, durableRouteLabels: undefined, durableFollowup: undefined, durablePlanPreparation: undefined,
                    correlationId: `${child.data.correlationId ?? owner.identity.dispatch_id}-${suffix}`,
                    dispatchId: owner.identity.dispatch_id,
                },
            };
        });
        if (!await ledger.completeParent(owner, entries, async (trx, dispatch) => {
            const submission = receipt.submission;
            if (submission) {
                const eventId = job.data.durableTriggerEventId ?? job.data.durableProjectedTriggerId ?? receipt.triggerEventId;
                const modified = await trx('task_submissions').where({
                    id: submission.id, issue_dispatch_id: dispatch.dispatch_id, retry_event_id: receipt.observedEventId,
                }).whereIn('state', ['queued', 'failed']).update({
                    dispatch_complete: true, state: 'queued', error: null,
                    ...(eventId ? { retry_event_id: eventId } : {}),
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
        kickIssueDispatchPublication(ledger, owner.identity.dispatch_id);
    });
}

/** No parent, replacement, publication-only, retry handoff, plugin or goal path is audited yet. */
async function assertOrdinaryStagedIssue(data: IssueJobData): Promise<void> {
    const { parentScopeFromIssueBody } = await import('@propr/core');
    if (!data.isChildJob || data.issuePublication || data.replacementBranch || data.replacesTaskId || data.replacementCause
        || data.isRetryFromRateLimit || data.pluginCommand || data.pluginCommandIntent || data.requestedBy?.startsWith('plugin:') || data.agentAdmissionParent
        || parentScopeFromIssueBody(data.issuePayload?.body, data)) {
        throw new UnrecoverableError('Staged worktree authority supports only ordinary issue executions');
    }
}

async function processChildWithLocalObservation(job: Job<IssueJobData>, lifecycle: IssueExecutionLifecycle, evidence: IssueExecutionEvidence):
    Promise<{ result: JobResult; stop?: StagedLocalWorktreeStop }> {
    const operation = () => withIssueExecutionEvidence(evidence, () => processGitHubIssueJob(job, lifecycle));
    if (!lifecycle.worktreeAuthority) return { result: await operation() };
    const { withStagedLocalWorktreeStop } = await import('@propr/core');
    return withStagedLocalWorktreeStop(lifecycle.worktreeAuthority, evidence,
        path.resolve(process.env.GIT_WORKTREES_BASE_PATH || '/tmp/git-processor/worktrees'), operation);
}

type FinishChild = (state: 'completed' | 'failed', reason: string) => Promise<boolean>;
async function finishChildWithLocalObservation({ ledger, owner, finish, result, localStop }: {
    ledger: Ledger; owner: DispatchOwnership; finish: FinishChild; result: JobResult; localStop?: StagedLocalWorktreeStop;
}): Promise<void> {
    const successful = ['complete_with_pr', 'partial_with_pr', 'claude_success_no_changes'].includes(result.status);
    const detail = String(result.reason ?? result.status);
    if (successful && localStop) {
        try {
            if (await ledger.finishWithLocalStopObservation(owner, localStop, detail)) return;
        } catch {
            // No raw SQLite error (which can include the claim token), and no
            // path release even if the terminal transaction's ACK was lost.
            logger.warn({ dispatchId: owner.identity.dispatch_id, jobId: owner.jobId }, 'Local worktree stop observation unavailable; checkout retained');
        }
    }
    if (!await finish(successful ? 'completed' : 'failed', detail)) throw lostClaim();
}

async function runChild(
    job: Job<IssueJobData>, ledger: Ledger, owner: DispatchOwnership,
    options: { finish: FinishChild; stageWorktreeAuthority?: true },
): Promise<JobResult> {
    const { finish } = options;
    let handedOff = false;
    const evidence: IssueExecutionEvidence = { taskId: '', invoked: false, activeRuntimeCalls: 0, observedRuntimeCalls: 0 };
    const uncertain = async () => {
        if (!await ledger.markUnresolved(owner, 'runtime_stop_unconfirmed')) return;
        logger.warn({ dispatchId: owner.identity.dispatch_id, jobId: owner.jobId, taskId: evidence.taskId },
            'Issue execution did not produce a verified stop result; keeping the dispatch occupied');
    };
    let providerRetry: string | null = null;
    const stageProviderRetry = async () => {
        if (!providerRetry || !issueExecutionKnownStopped(evidence)) return false;
        if (!await ledger.recordProviderRetry(owner, evidence.taskId, providerRetry)) throw lostClaim();
        await settleDurableProviderRetry(ledger, { owner, taskId: evidence.taskId, error: providerRetry }, getTaskReplacementService());
        return true;
    };
    const lifecycle: IssueExecutionLifecycle = {
        async bindTask(taskId) {
            if (!await bindProjectedDispatchTask(ledger, owner, taskId)) throw lostClaim();
            evidence.taskId = taskId;
        },
        async startWork() {
            if (!await ledger.recordExecutionStart(owner, true)) throw lostClaim();
        },
        async finishRuntime() {
            if (evidence.invoked && issueExecutionKnownStopped(evidence) && !await ledger.recordExecutionStop(owner)) throw lostClaim();
        },
        candidateProviderRetry(error, terminationReason) {
            if (!options.stageWorktreeAuthority && isTransientProviderError(error, terminationReason)) providerRetry = sanitizeErrorMessage(reason(error)).slice(0, 500);
        },
        async waitForRateLimit(payload, retryAt, retryReason) {
            // Commit the delayed handoff after verified stop and before
            // processor cleanup or Redis acknowledgement can interrupt it.
            if (!issueExecutionKnownStopped(evidence)) throw new Error('Delayed issue handoff requires a verified stop result');
            const receipt = await ledger.handoffExecution(owner, { payload, notBefore: retryAt, reason: retryReason ?? 'rate_limit' });
            if (receipt.outcome === 'stale') throw lostClaim();
            handedOff = true;
            kickIssueDispatchPublication(ledger, owner.identity.dispatch_id);
        },
    };
    const persistentDelay = job.moveToDelayed.bind(job);
    job.moveToDelayed = async (when, token) => {
        if (!issueExecutionKnownStopped(evidence)) {
            await uncertain();
            throw new UnrecoverableError('Cannot defer an issue with an unconfirmed runtime stop');
        }
        await persistentDelay(when, token);
    };
    let result: JobResult;
    let localStop: StagedLocalWorktreeStop | undefined;
    try {
        if (options.stageWorktreeAuthority) {
            await assertOrdinaryStagedIssue(job.data);
            const authority = await ledger.enrollWorktreeOwner(owner, await currentDispatchProcessIdentity());
            if (!authority) throw lostClaim();
            lifecycle.worktreeAuthority = authority;
        }
        ({ result, stop: localStop } = await processChildWithLocalObservation(job, lifecycle, evidence));
    } catch (error) {
        // Outer admission handles delays and recoverable disk-pressure refusals.
        if (delayed(error)) throw error;
        if (isWorktreeDiskPressureError(error)) {
            if (issueExecutionKnownStopped(evidence)) throw error;
            await uncertain();
            throw new UnrecoverableError('Disk pressure followed an unconfirmed runner exit; keeping the dispatch occupied');
        }
        if (!handedOff && await stageProviderRetry()) return { status: 'failed', reason: 'provider_transient' };
        if (!handedOff && issueExecutionKnownStopped(evidence)) {
            if (!await finish('failed', `exception: ${sanitizeErrorMessage(reason(error))}`)) throw lostClaim();
        } else if (!handedOff) await uncertain();
        throw error;
    }
    if (handedOff || await stageProviderRetry()) return result;
    if (!issueExecutionKnownStopped(evidence)) {
        await uncertain();
        throw new UnrecoverableError('Issue runtime stop could not be verified; dispatch remains occupied');
    }
    await finishChildWithLocalObservation({ ledger, owner, finish, result, localStop });
    return result;
}

class InterruptedWithdrawal extends UnrecoverableError {
    constructor(readonly taskId: string, error: unknown) {
        super(`Issue withdrawal interrupted: ${sanitizeErrorMessage(reason(error))}`);
    }
}

/** A scheduler observation can admit a withdrawn receipt only for cleanup.
 * If the normal guard does not corroborate withdrawal, delay before effects;
 * otherwise a transient removed/reapplied label could bypass dependency proof. */
async function deferUnconfirmedOrdinaryWithdrawal(job: Job<IssueJobData>, withdrawalOnly: boolean): Promise<void> {
    if (!withdrawalOnly) return;
    await job.moveToDelayed(Date.now() + 500, job.token);
    throw new DelayedError();
}

/** Readiness and GitHub lookup can be redriven until the first mutation.
 * A withdrawn child can create a task or clean up labels in the guard itself.
 * Fence that path before either write, not just before launching an agent. */
async function guardChild(
    job: Job<IssueJobData>, ledger: Ledger, owner: DispatchOwnership, options: { beforeProcess?: MainJobPreflight; withdrawalOnly: boolean },
): Promise<JobResult | null> {
    let withdrawalTask: string | undefined;
    const begin = async () => {
        if (!await ledger.beginEffects(owner, await currentDispatchProcessIdentity())) throw lostClaim();
    };
    try {
        const stopped = await options.beforeProcess?.(job, async taskId => {
            await begin();
            if (!await ledger.bindTask(owner, taskId)) throw lostClaim();
            withdrawalTask = taskId;
        });
        if (!stopped) {
            if (options.withdrawalOnly && withdrawalTask) throw new Error('Withdrawal did not confirm cancellation after writing its task');
            await deferUnconfirmedOrdinaryWithdrawal(job, options.withdrawalOnly);
            if (!withdrawalTask) await begin();
        }
        return stopped ?? null;
    } catch (error) {
        if (!withdrawalTask || delayed(error)) throw error;
        throw new InterruptedWithdrawal(withdrawalTask, error);
    }
}

/** The production worker can execute this transport. It never uses the copy
 * of an issue request in Redis for launch. Admission/cutover policy lives on
 * the producer side; an unknown or duplicate delivery has no side effects. */
export async function processDurableIssueDispatch(
    job: VersionedJob,
    beforeProcess?: MainJobPreflight,
    ledger = issueDispatchLedger(db),
    /** Internal test/staging call only. No worker/config/queue payload enables this yet. */
    staged?: { stageWorktreeAuthority: true },
): Promise<JobResult> {
    const receipt = await consumeIssueDispatch(ledger, job, (owner, payload, admission) => terminalReceipts.run(owner, ledger.finish, async finish => {
        let canRetryAdmission = true;
        try {
            const scoped = processorJob(job, issueData(payload, owner, job.data.kind), owner, ledger);
            return await deferIssueJobOnDiskPressure(scoped, () => repositoryStorageLifecycle.use(async () => {
                const child = job.data.kind === 'execution';
                await endIssueDiskPressureWait(scoped);
                // Admission guard sees the durable parent as a readiness-only
                // job; disk admission keeps the usual issue-job interface.
                const stopped = child ? await guardChild(scoped, ledger, owner, { beforeProcess, withdrawalOnly: admission.withdrawalOnly })
                    : await beforeProcess?.(Object.assign(Object.create(scoped) as Job<IssueJobData>, { name: DURABLE_ISSUE_JOB }));
                if (stopped) {
                    canRetryAdmission = false;
                    if (!await finish('failed', `preflight: ${String(stopped.reason ?? stopped.status)}`)) throw lostClaim();
                    return stopped;
                }
                if (child) {
                    canRetryAdmission = false;
                    return await runChild(scoped, ledger, owner, { finish, stageWorktreeAuthority: staged?.stageWorktreeAuthority });
                }
                const withdrawal = await readDurableIssueTriggerWithdrawal(scoped.data, owner.identity.issue);
                if (withdrawal) {
                    canRetryAdmission = false;
                    if (!await finish('failed', withdrawal)) throw lostClaim();
                    return { status: 'cancelled', reason: withdrawal };
                }
                await deferUnconfirmedOrdinaryWithdrawal(scoped, admission.withdrawalOnly);
                // A crash in any of the preceding read-only checks can be
                // redriven. After this CAS, external requests may have landed.
                if (!await ledger.beginEffects(owner, await currentDispatchProcessIdentity())) throw lostClaim();
                await publishDurablePlanPreparation(scoped.data, owner);
                if (!await publishOwnedFollowup(scoped, owner.identity.dispatch_id)) {
                    await scoped.moveToDelayed(Date.now() + 60_000, job.token);
                    throw new DelayedError();
                }
                if (!await publishOwnedLabels(scoped.data, async key => {
                    if (!await ledger.recordProjectedLabel(owner, key)) throw lostClaim();
                    await scoped.updateData({ ...scoped.data, durableProjectedTriggerId: key.slice('github-label:'.length) });
                })) {
                    await scoped.moveToDelayed(Date.now() + 30_000, job.token);
                    throw new DelayedError();
                }
                const result = await runMatrix(scoped, ledger, owner);
                if (result.status !== 'dispatched') {
                    if (['retry_request_unreconciled', 'trigger_history_unordered'].includes(String(result.reason))) {
                        await scoped.moveToDelayed(Date.now() + 30_000, job.token);
                        throw new DelayedError();
                    }
                    canRetryAdmission = false;
                    if (!await finish('failed', String(result.reason ?? result.status))) throw lostClaim();
                }
                return result;
            }, {
                filesystem: process.env.GIT_WORKTREES_BASE_PATH || '/tmp/git-processor/worktrees',
                reserveBytes: Number(process.env.WORKTREE_ADMISSION_RESERVE_BYTES || 2 * 1024 ** 3),
                taskBytes: Number(process.env.WORKTREE_TASK_BUDGET_BYTES || 1024 ** 3),
            }));
        } catch (error) {
            if (delayed(error)) throw error;
            if (error instanceof InterruptedWithdrawal) {
                if (!await finish('withdrawal_interrupted', error.taskId)) throw lostClaim();
                throw error;
            }
            const diskRefusal = isWorktreeDiskPressureError(error);
            if ((canRetryAdmission || diskRefusal) && !(error instanceof UnrecoverableError)
                && job.attemptsMade + 1 < (job.opts.attempts ?? 1)) {
                if (!await ledger.allowRetry(owner)) throw lostClaim();
                throw error;
            }
            if (diskRefusal) await finish('refused', worktreeDiskPressureDetails(error) ?? reason(error));
            // An execution throwing is not sufficient proof that a remote
            // runtime or a replacement stopped. Preserve its claim for the
            // provider-aware reconciliation path rather than blindly replay.
            else if (canRetryAdmission) await finish('failed', `exception: ${sanitizeErrorMessage(reason(error))}`);
            throw error;
        }
    }));
    return receipt.outcome === 'processed' ? receipt.result : { status: 'skipped', reason: 'stale_dispatch_delivery' };
}

async function readRestartDeliveryState(queue: Queue<IssueDispatchEnvelope>, jobId: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            (async () => (await queue.getJob(jobId))?.getState())(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Issue transport state lookup timed out')), 1500);
                timer.unref();
            }),
        ]);
    } finally { clearTimeout(timer); }
}

/** Retry verified, executor-local terminal writes without waiting for any
 * Redis, GitHub or task reconciliation calls. A failed CAS leaves the
 * ordinary positive-proof rules in place after a worker replacement. */
export async function drainIssueDispatchTerminalReceipts() {
    await terminalReceipts.drain(issueDispatchLedger(db).finish, (owner, error) => {
        logger.warn({ dispatchId: owner.identity.dispatch_id, jobId: owner.jobId, error: sanitizeErrorMessage(reason(error)) },
            'Could not persist a verified issue result; retaining its dispatch claim');
    });
}

export async function recoverDurableIssueDispatches() {
    await drainIssueDispatchTerminalReceipts();
    const effects = await reconcileIssueDispatchEffects();
    const ledger = issueDispatchLedger(db);
    if (!(await ledger.unsettled()).length) return effects;
    // This typed view addresses only versioned IDs recorded by the ledger.
    const retryObligations = await ledger.pendingProviderRetries();
    for (const pending of retryObligations) {
        try {
            await settleDurableProviderRetry(ledger, pending, getTaskReplacementService());
        } catch (error) {
            logger.warn({ taskId: pending.taskId, jobId: pending.owner.jobId, error: sanitizeErrorMessage(reason(error)) },
                'Could not reconcile a durable provider retry; its issue remains occupied');
        }
    }
    const pendingJobs = new Set(retryObligations.map(item => item.owner.jobId));
    const queue = await getIssueQueue() as unknown as Queue<IssueDispatchEnvelope>;
    const running = (await ledger.runningClaims()).sort((a, b) => Number(b.effectsStarted) - Number(a.effectsStarted));
    for (const { owner, effectsStarted } of running) {
        if (pendingJobs.has(owner.jobId)) continue;
        try {
            if (!effectsStarted) {
                // Transport only filters pre-effect claims, where revocation
                // is provably safe through the ledger's other side of CAS.
                const state = await readRestartDeliveryState(queue, owner.jobId);
                if (!state || !['active', 'waiting', 'paused', 'delayed', 'prioritized', 'waiting-children'].includes(state)) {
                    await ledger.revokeBeforeEffects(owner);
                }
                continue;
            }
            // Once effects started, a Redis state cannot prove or refute the
            // stop of the exact old worker. Don't let a stalled read hide
            // positive evidence for another claim.
            const recovery = await recoverInterruptedIssueDispatch(db, owner, { prepareTask: prepareInterruptedIssueTask });
            if (recovery === 'held' && await ledger.markUnresolved(owner, 'worker_completion_unconfirmed')) {
                logger.debug({ dispatchId: owner.identity.dispatch_id, jobId: owner.jobId },
                    'Issue dispatch retains an effects-started claim until exact worker/task/runner stop is proven');
            }
        } catch (error) {
            logger.warn({ dispatchId: owner.identity.dispatch_id, jobId: owner.jobId, error: sanitizeErrorMessage(reason(error)) },
                'Issue dispatch recovery could not finish; claim retained for another pass');
        }
    }
    await deliverIssueDispatches(ledger, queue, { includePublished: true });
    return effects;
}

export async function isVersionedIssueTask(taskId: string): Promise<boolean> {
    return Boolean(await db('issue_dispatch_jobs').where({ task_key: taskId }).first('id'));
}
