import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import type { IssueJobData } from './taskQueue.types.js';
import { issueDispatchProcessStatus, parseDispatchProcessIdentity } from './issueDispatchProcessProof.js';

type Pending = {
    id: string; dispatch_id: string; issue: string; generation: number; request_key: string; intent: string;
    payload: string; runtime_payload: string; effects_owner: string | null; hold_until: number;
};

// A read-back wait has released its live claim. It is not a stopped worker
// claim and must never be treated as a general-purpose restart attestation.
function candidates(db: Knex) {
    return db('issue_dispatch_jobs as job')
        .join('issue_dispatch as slot', 'slot.dispatch_id', 'job.dispatch_id')
        .join('issue_dispatch_attempts as attempt', 'attempt.id', 'job.dispatch_id')
        .whereRaw('attempt.issue = slot.issue and attempt.generation = slot.generation and job.run_key = job.id')
        .whereNull('attempt.started_at').whereNull('attempt.settled_at')
        .where({ 'job.state': 'pending', 'job.kind': 'parent', 'job.execution_key': 'parent' })
        .whereNull('job.last_finished_claim').whereNull('job.handoff_from')
        .whereNull('job.claim_token').whereNull('job.task_key').whereNull('job.effects_started_at')
        .whereNull('job.runtime_started_at').whereNull('job.runtime_stopped_at').whereNull('job.provider_retry_error')
        .whereNull('job.restart_attestation').whereNotNull('job.hold_until').whereNotNull('job.runtime_payload')
        .whereNotExists(db('issue_dispatch_jobs as other').whereRaw('other.dispatch_id = job.dispatch_id and other.id <> job.id'))
        .whereNotExists(db('issue_dispatch_label_receipts as label').whereRaw('label.dispatch_id = job.dispatch_id'))
        .select<Pending[]>('job.id', 'job.dispatch_id', 'slot.issue', 'slot.generation', 'attempt.request_key', 'attempt.intent',
            'job.payload', 'job.runtime_payload', 'job.effects_owner', 'job.hold_until');
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function matchesIntent(row: Pending, payload: IssueJobData, body: string): boolean {
    const { request, occurrence } = JSON.parse(row.intent);
    if (request?.kind !== 'followup' || typeof request.sourceTask !== 'string' || !request.sourceTask
        || occurrence?.repository !== `${payload.repoOwner}/${payload.repoName}` || occurrence.issueNumber !== payload.number
        || occurrence.plan || (occurrence.submission && occurrence.submission.retryOfTask !== request.sourceTask)) return false;
    const fingerprint = digest([payload.userId, body]);
    return request.fingerprint === fingerprint && row.request_key === `followup:${request.sourceTask}:${fingerprint}`;
}

/** Match only the original API follow-up and the exact pre-POST checkpoint.
 * A saved response, plan setup, another effect or even an unknown new field
 * must fail closed rather than let this operator path retire unrelated work. */
function inspect(row: Pending) {
    try {
        const payload = JSON.parse(row.payload) as IssueJobData;
        const { repoOwner, repoName, number, userId, triggeringLabel, durableRouteLabels } = payload;
        const body = payload.durableFollowup?.body;
        if (!repoOwner || !repoName || !Number.isSafeInteger(number) || number < 1
            || typeof body !== 'string' || !body.trim() || typeof userId !== 'string' || !userId
            || !triggeringLabel || !Array.isArray(durableRouteLabels) || !matchesIntent(row, payload, body)) return null;
        if (!isDeepStrictEqual(payload, {
            repoOwner, repoName, number, userId, triggeringLabel, durableRouteLabels, isChildJob: false,
            retryRequesterId: userId, durableFollowup: { body },
            durableLabels: { add: [triggeringLabel], remove: [`${triggeringLabel}-processing`, `${triggeringLabel}-waiting`] },
        })) return null;
        if (!isDeepStrictEqual(JSON.parse(row.runtime_payload), {
            ...payload, dispatchId: row.dispatch_id, durableDispatchId: row.dispatch_id,
            issueJobAdmitted: true, durableFollowup: { body, commentStarted: true },
        })) return null;
        return { jobId: row.id, dispatchId: row.dispatch_id, repository: `${repoOwner}/${repoName}`,
            issueNumber: number, checkpoint: digest(['pending-followup', row]) };
    } catch { return null; }
}

export async function inspectPendingFollowups(db: Knex) {
    return (await candidates(db)).map(inspect).filter(item => item !== null);
}

/** Requires the operator to fence the fleet, pause delivery and reconcile
 * the exact external request. Retire only; never infer or retry delivery.
 * The ordinary settlement sweep still owns the slot and the submission. */
export async function retirePendingFollowup(db: Knex, input: { dispatchId: string; jobId: string; claim: string; reference: string }) {
    const reference = input.reference.trim();
    if (!/^[0-9a-f]{64}$/.test(input.claim) || !reference || reference.length > 300 || reference.startsWith('--')) return false;
    return db.transaction(async trx => {
        if (await trx('issue_dispatch_mode').where({ id: 1, mode: 'durable' }).update({ mode: 'durable' }) !== 1) return false;
        const row = await candidates(trx).where({ 'job.id': input.jobId, 'job.dispatch_id': input.dispatchId }).first();
        if (!row || inspect(row)?.checkpoint !== input.claim
            || await issueDispatchProcessStatus(parseDispatchProcessIdentity(row.effects_owner)) === 'alive') return false;
        // The writer lock guards the snapshot above; keep private comment
        // text out of SQL bindings (and therefore SQLite error messages).
        const changed = await trx('issue_dispatch_jobs').where({
            id: row.id, dispatch_id: row.dispatch_id, state: 'pending', kind: 'parent',
            hold_until: row.hold_until,
        }).whereNull('claim_token').update({ state: 'failed', reason: 'operator_retired_pending_followup' });
        if (changed !== 1) return false;
        await trx('issue_dispatch_restart_receipts').insert({
            job_id: row.id, dispatch_id: row.dispatch_id, claim_fingerprint: input.claim,
            resolution: 'retire_pending_followup', reference, recorded_at: Date.now(),
        });
        return true;
    });
}
