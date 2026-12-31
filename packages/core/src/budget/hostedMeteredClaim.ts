import type { Knex } from 'knex';
import { canAttemptHostedExecution, claimHostedExecution, type ExecutionKey } from './hostedExecutionFence.js';

/** Supplied only by an authenticated handoff, never by job metadata or UI. */
export type MeteredAttempt = Readonly<ExecutionKey & { reservedSeconds: number; notAfter: number }>;

/** Private adapter contract, NOT a wire format or a verifier. An adapter must
 * authenticate the authority, bind its response to this exact operation, and
 * use Router's immutable run ID as its idempotency key (not executionId).
 * The reservation fields below mirror reserveLiteRun. Copying an unverified
 * remote receipt into this envelope is not a valid adapter. */
export type ReserveAtAuthority = (attempt: MeteredAttempt) => Promise<Readonly<{
    attempt: MeteredAttempt;
    reservation: {
        state: 'held' | 'settled' | 'canceled';
        reserved_seconds: number;
        charged_seconds: number | null;
        created: boolean;
    };
}>>;

type Decision = { state: 'claimed'; deadlineAt: number } | { state: 'refused' | 'reconcile' };

/** Dormant: no transport, execution launcher, billing or binding writer is
 * installed here. A fresh remote hold AND a committed local claim are required.
 * Uncertain/duplicate replies or a race leave the hold intact: only independent
 * reconciliation (with physical stop/non-start proof) may release it. */
export async function reserveAndClaimHostedExecution(db: Knex, handoff: MeteredAttempt, reserve: ReserveAtAuthority): Promise<Decision> {
    // A caller-owned transaction could roll back after seeing "claimed".
    if (db.isTransaction) return { state: 'refused' };
    const { accountId, tenantId, instanceId, runtimeGeneration, scopeRevision, runId, executionId, reservedSeconds, notAfter } = handoff;
    const attempt = Object.freeze({ accountId, tenantId, instanceId, runtimeGeneration, scopeRevision, runId, executionId, reservedSeconds, notAfter });
    if (!await canAttemptHostedExecution(db, attempt)) return { state: 'refused' };
    try {
        const { attempt: ack, reservation: r } = await reserve(attempt);
        if (!ack || ack.accountId !== accountId || ack.tenantId !== tenantId || ack.instanceId !== instanceId ||
            ack.runtimeGeneration !== runtimeGeneration || ack.scopeRevision !== scopeRevision || ack.runId !== runId ||
            ack.executionId !== executionId || ack.notAfter !== notAfter || ack.reservedSeconds !== reservedSeconds ||
            !r || r.created !== true || r.state !== 'held' || r.reserved_seconds !== reservedSeconds || r.charged_seconds !== null) {
            return { state: 'reconcile' };
        }
        const claim = await claimHostedExecution(db, { ...attempt, reservationState: 'held' });
        return claim ? { state: 'claimed', deadlineAt: claim.deadlineAt } : { state: 'reconcile' };
    } catch {
        // This includes a committed hold or claim whose acknowledgement was
        // lost. Do not retry under a new ID, launch, or blind-cancel the hold.
        return { state: 'reconcile' };
    }
}
