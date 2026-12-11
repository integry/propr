import type { Job, JobsOptions, Queue } from 'bullmq';
import type { DispatchIdentity, issueDispatchLedger } from './issueDispatchLedger.js';

export const DURABLE_ISSUE_JOB = 'dispatchIssueV3';
const RETAIN_SECONDS = 7 * 24 * 60 * 60;
export interface IssueDispatchEnvelope {
    identity: DispatchIdentity;
    jobId: string;
    kind: 'parent' | 'execution';
    payload: unknown;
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
        && JSON.stringify(data.payload) === JSON.stringify(expected.payload);
}

/** BullMQ idempotency is keyed by its job ID. A lost reply leaves the SQLite
 * delivery pending; the next sweep can re-add the same ID. Refuse to acknowledge
 * a different job if Redis reports that the ID already belongs to one. */
export function deliverIssueDispatches(ledger: Ledger, queue: DeliveryQueue): Promise<void> {
    return ledger.publishPending(async envelope => {
        await queue.add(DURABLE_ISSUE_JOB, envelope, { ...OPTIONS, jobId: envelope.jobId });
        const stored = await queue.getJob(envelope.jobId);
        if (!stored || !matches(stored, envelope)) throw new Error(`Could not confirm dispatch delivery ${envelope.jobId}`);
    });
}
