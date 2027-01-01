import type { Job, JobsOptions, Queue } from 'bullmq';
import * as bullmq from 'bullmq';
import type { DispatchIdentity, DispatchOwnership, issueDispatchLedger } from './issueDispatchLedger.js';
import type { OrdinaryQueueDelivery } from './ordinaryIssueQueueLedger.js';
import type { OrdinaryIssueRead, OrdinaryQueueDecision } from './ordinaryIssueQueueAdmission.js';

export const DURABLE_ISSUE_JOB = 'dispatchIssueV3';
const RETAIN_SECONDS = 7 * 24 * 60 * 60;
export interface IssueDispatchEnvelope {
    identity: DispatchIdentity;
    jobId: string;
    kind: 'parent' | 'execution';
    payload: unknown;
    notBefore?: number | null;
}
type DeliveryQueue = Pick<Queue<IssueDispatchEnvelope>, 'add' | 'getJob'>;
type Ledger = ReturnType<typeof issueDispatchLedger>;

const OPTIONS: JobsOptions = {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { age: RETAIN_SECONDS },
    removeOnFail: { age: RETAIN_SECONDS },
};

function matches(stored: Job<IssueDispatchEnvelope>, expected: IssueDispatchEnvelope): boolean {
    const data = stored.data;
    return stored.name === DURABLE_ISSUE_JOB && stored.id === expected.jobId
        && data?.jobId === expected.jobId && data?.kind === expected.kind
        && data?.identity?.issue === expected.identity.issue
        && data?.identity?.dispatch_id === expected.identity.dispatch_id
        && data?.identity?.generation === expected.identity.generation
        && (data?.notBefore ?? null) === (expected.notBefore ?? null)
        && JSON.stringify(data.payload) === JSON.stringify(expected.payload);
}

const liveTransportStates = new Set(['active', 'waiting', 'paused', 'delayed', 'prioritized', 'waiting-children']);

async function confirmLiveDelivery(job: Job<IssueDispatchEnvelope>, stillPending: () => Promise<boolean>): Promise<void> {
    const state = await job.getState();
    if (liveTransportStates.has(state) || !await stillPending()) return;
    if (state === 'completed' || state === 'failed') {
        // Only a pending SQLite claim should revive a retained delivery.
        // Preserve the ID, attempt counters, and the durable delay.
        try {
            await job.retry(state, { resetAttemptsMade: false, resetAttemptsStarted: false });
        } catch (error) {
            if (await job.getState() === state && await stillPending()) throw error;
        }
        if (liveTransportStates.has(await job.getState()) || !await stillPending()) return;
    }
    throw new Error(`No live transport for pending dispatch delivery ${job.id}`);
}

/** BullMQ idempotency is keyed by its job ID. A lost reply leaves the SQLite
 * delivery pending; the next sweep can re-add the same ID. Refuse to acknowledge
 * a different job if Redis reports that the ID already belongs to one. */
export function deliverIssueDispatches(
    ledger: Ledger, queue: DeliveryQueue, options: { includePublished?: boolean; dispatchId?: string; now?: () => number } = {},
): Promise<void> {
    return ledger.publishPending(async ({ previouslyPublished, holdUntil, ...envelope }, stillPending) => {
        if (previouslyPublished) {
            const existing = await queue.getJob(envelope.jobId);
            if (existing) {
                if (!matches(existing, envelope)) throw new Error(`Conflicting dispatch delivery ${envelope.jobId}`);
                await confirmLiveDelivery(existing, stillPending);
                return;
            }
        }
        const delay = Math.max(0, Math.max(envelope.notBefore ?? 0, holdUntil ?? 0) - (options.now ?? Date.now)());
        await queue.add(DURABLE_ISSUE_JOB, envelope, { ...OPTIONS, jobId: envelope.jobId, delay });
        const stored = await queue.getJob(envelope.jobId);
        if (!stored || !matches(stored, envelope)) throw new Error(`Could not confirm dispatch delivery ${envelope.jobId}`);
        await confirmLiveDelivery(stored, stillPending);
    }, options);
}

type ConsumeJob = Pick<Job<IssueDispatchEnvelope>, 'name' | 'id' | 'data' | 'token' | 'moveToDelayed'>;
type ConsumeOptions = { read?: OrdinaryIssueRead; now?: () => number; observationCache?: import('./ordinaryIssueQueueObservations.js').OrdinaryIssueQueueObservationCache };
async function deferDelivery(job: ConsumeJob, until: number): Promise<never> {
    if (!job.token) throw new Error('Cannot defer an issue dispatch without its queue lock');
    await job.moveToDelayed(until, job.token);
    throw new bullmq.DelayedError();
}

async function persistOrdinaryObservations(ledger: Ledger, delivery: OrdinaryQueueDelivery,
    snapshot: Awaited<ReturnType<Ledger['ordinaryQueueSnapshot']>>, decision: OrdinaryQueueDecision) {
    if (!snapshot) return undefined;
    if (decision.observedIssues?.length && !(decision.outcome === 'claim' && decision.withdrawalOnly)) {
        await ledger.recordOrdinaryQueueLabels(snapshot, decision.observedIssues);
    }
    const token = decision.rankProgress ? await ledger.recordOrdinaryQueueRanks(delivery, snapshot, decision.rankProgress) : undefined;
    if (token) decision.observationsPersisted?.(token);
    else if (decision.rankProgress) decision.observationsRejected?.();
    return token;
}

async function claimWithOrdinaryOrdering(ledger: Ledger, job: ConsumeJob, delivery: OrdinaryQueueDelivery, options: ConsumeOptions) {
    const { identity, jobId, kind } = delivery;
    const snapshot = await ledger.ordinaryQueueSnapshot(identity, jobId, kind);
    const { decideOrdinaryIssueAdmission, ORDINARY_QUEUE_ORDER_RECHECK_MS } = await import('./ordinaryIssueQueueAdmission.js');
    // Null can also mean a transient hold or an ineligible receipt at the
    // observed instant. It is not permission to bypass the writer-lock check.
    const rankProgress = snapshot?.settings.priorityLabels.length ? await ledger.beginOrdinaryQueueRanks(delivery, snapshot) : undefined;
    const decision: OrdinaryQueueDecision = snapshot ? await decideOrdinaryIssueAdmission(snapshot, jobId, { ...options, rankProgress }) : { outcome: 'claim' };
    // Persist fresh rank evidence only after its live label baseline.
    const rankFence = await persistOrdinaryObservations(ledger, delivery, snapshot, decision);
    const preservePending = async (retryAt?: number) => {
        const pending = await ledger.pendingDeliveryState(identity, jobId, kind);
        if (!pending) return null;
        const now = (options.now ?? Date.now)();
        return deferDelivery(job, pending.releaseAt > now ? pending.releaseAt : Math.max(now + ORDINARY_QUEUE_ORDER_RECHECK_MS, retryAt ?? 0));
    };
    if (decision.outcome === 'defer') {
        if (!decision.persist) return preservePending(decision.until);
        if (!await ledger.holdOrdinaryDelivery(identity, jobId, kind, decision.until)) return preservePending();
        return deferDelivery(job, decision.until);
    }
    // A changed or superseded durable rank wave cannot authorize a claim
    // using the old rank scan, even if its direct winner read was successful.
    if (decision.rankProgress && !rankFence) return preservePending();
    const ordered = await ledger.claimOrdinaryDelivery(delivery, jobId, snapshot, { deadlineAt: decision.deadlineAt, stillCurrent: decision.observationCurrent, rankFence: rankFence ?? undefined });
    if (ordered.outcome !== 'claimed') return preservePending();
    decision.observationConsumed?.();
    return { ...ordered.claimed, withdrawalOnly: decision.withdrawalOnly === true };
}

/** A consumer launches only the SQLite-owned request, even if a queue delivery
 * was stale or carries different request data. The processor owns its terminal
 * and deferral policy; an ambiguous interruption deliberately leaves its claim
 * in place for reconciliation instead of launching a duplicate. A withdrawal-only
 * admission may execute cleanup, never launch an agent on a contradictory read. */
export async function consumeIssueDispatch<T>(
    ledger: Ledger,
    job: ConsumeJob,
    execute: (claim: DispatchOwnership, payload: unknown, admission: { withdrawalOnly: boolean }) => Promise<T>,
    options: ConsumeOptions = {},
): Promise<{ outcome: 'stale' } | { outcome: 'processed'; result: T }> {
    const identity = job.data?.identity;
    const generation = identity?.generation;
    if (job.name !== DURABLE_ISSUE_JOB || !job.id || job.id !== job.data?.jobId
        || !['parent', 'execution'].includes(job.data.kind)
        || typeof identity?.issue !== 'string' || !identity.issue
        || typeof identity.dispatch_id !== 'string' || !identity.dispatch_id
        || !Number.isSafeInteger(generation) || generation < 1) return { outcome: 'stale' };
    // This identity is deterministic across BullMQ retries.
    const exact = { issue: identity.issue, generation, dispatch_id: identity.dispatch_id };
    // Read the delay before trying the claim. If it has just elapsed, an
    // extra delayed delivery is harmless; a premature terminal ACK is not.
    const notBefore = await ledger.deferredUntil(exact, job.id, job.data.kind);
    if (notBefore !== null) return deferDelivery(job, notBefore);
    const claimed = await claimWithOrdinaryOrdering(ledger, job, { identity: exact, jobId: job.id, kind: job.data.kind }, options);
    if (!claimed) return { outcome: 'stale' };
    return { outcome: 'processed', result: await execute(claimed.owner, claimed.payload, { withdrawalOnly: claimed.withdrawalOnly }) };
}
