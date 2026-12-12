import type { Knex } from 'knex';
import type { DispatchIdentity, DispatchSettlement } from '../queue/issueDispatchLedger.js';
import type { DispatchSource } from './issueDispatchIngress.js';
import type { DispatchOccurrences } from './issueDispatchProjection.js';

type Job = DispatchSettlement['jobs'][number];
type Attempt = { id: string; generation: number; request_key: string; settled_at: number; intent: string };
type Scope = Pick<DispatchOccurrences, 'repository' | 'issueNumber'> & { submission: { id: string } };
export type TasklessTerminal = { id: string; settledAt: number; trigger: string | null };

function matchesRequest(attempt: Attempt, scope: Scope) {
    const saved = JSON.parse(attempt.intent) as { occurrence?: DispatchOccurrences; request?: DispatchSource } | null;
    const occurrence = saved?.occurrence;
    const request = saved?.request;
    if (occurrence?.submission?.id !== scope.submission.id || occurrence.repository?.toLowerCase() !== scope.repository.toLowerCase()
        || occurrence.issueNumber !== scope.issueNumber) return null;
    if (request?.kind === 'submission' && request.submissionId === scope.submission.id && request.generation === attempt.generation - 1
        && attempt.request_key === `submission:${request.submissionId}:${request.generation}`) return { trigger: null };
    if (request?.kind === 'label' && /^[1-9][0-9]*$/.test(request.timelineEvent)
        && attempt.request_key === `github-label:${request.timelineEvent}`) return { trigger: request.timelineEvent };
    return null;
}

const withdrawals = new Set(['preflight: cancelled_issue_closed', 'preflight: cancelled_label_removed', 'preflight: cancelled_by_user']);

function unlaunchedChild(job: Job) {
    if (job.kind !== 'execution') return false;
    if (job.state === 'refused') return job.task_key === null;
    if (job.state !== 'failed' || !job.task_key || job.effects_started_at === null) return false;
    // The guard binds the job's cancellation task, not the submission's
    // execution. A crashed withdrawal also needs its positive exit receipt.
    return job.reason === 'withdrawal_interrupted' ? Boolean(job.last_finished_claim) : withdrawals.has(job.reason ?? '');
}

function unlaunchedMatrix(jobs: Job[]) {
    if (jobs.some(job => job.runtime_started_at !== null || job.runtime_stopped_at !== null || job.claim_token !== null
        || job.handoff_from !== null || job.provider_retry_error !== null || job.restart_attestation !== null)) return false;
    const parent = jobs.find(job => job.kind === 'parent');
    if (!parent || parent.task_key !== null) return false;
    if (jobs.length === 1) return parent.state === 'refused'
        || (parent.state === 'failed' && parent.effects_started_at === null
            && (parent.reason === 'intent_not_current' || parent.reason === 'cancelled_issue_closed'));
    return parent.state === 'completed' && jobs.every(job => job === parent || unlaunchedChild(job));
}

/** No task history exists before first binding. Only the exact settled slot
 * with proven disk refusal or pre-launch withdrawal can take its place. */
export async function tasklessSubmissionTerminal(db: Knex, issue: string, scope: Scope): Promise<TasklessTerminal | null> {
    const attempt = await db('issue_dispatch_attempts as attempt')
        .join('issue_dispatch as slot', function () {
            this.on('slot.issue', '=', 'attempt.issue').andOn('slot.generation', '=', 'attempt.generation');
        })
        .where({ 'slot.issue': issue }).whereNull('slot.dispatch_id').whereNotNull('attempt.settled_at').whereNull('attempt.started_at')
        .first<Attempt>('attempt.id', 'attempt.generation', 'attempt.request_key', 'attempt.intent', 'attempt.settled_at');
    if (!attempt || !Number.isSafeInteger(attempt.settled_at)) return null;
    const request = matchesRequest(attempt, scope);
    if (!request) return null;
    const jobs = await db<Job>('issue_dispatch_jobs').where({ dispatch_id: attempt.id });
    if (!unlaunchedMatrix(jobs)) return null;
    if (jobs.some(job => job.state === 'refused')) {
        const report = await db('issue_dispatch_refusal_reports').where({ dispatch_id: attempt.id, issue_number: scope.issueNumber })
            .whereRaw('lower(repository) = ?', [scope.repository.toLowerCase()]).whereNull('started_at').first('dispatch_id');
        if (!report) return null;
    }
    return { id: attempt.id, settledAt: attempt.settled_at, ...request };
}

export async function verifyTasklessPredecessor(trx: Knex.Transaction, identity: DispatchIdentity, occurrence: DispatchOccurrences) {
    const submission = occurrence.submission;
    const prior = submission?.retryOfDispatch;
    if (!prior) return;
    const proof = await tasklessSubmissionTerminal(trx, identity.issue, { ...occurrence, submission });
    if (proof?.id !== prior.id || proof.settledAt !== prior.settledAt || proof.trigger !== prior.trigger) {
        throw new Error('Submission changed before dispatch reservation');
    }
}
