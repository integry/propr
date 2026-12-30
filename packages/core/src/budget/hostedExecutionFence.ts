import type { Knex } from 'knex';

/** Internal, already authenticated inputs. This store is not an entitlement
 * verifier. Never populate these values from task data or local UI settings. */
export interface ExecutionScope {
    accountId: string;
    tenantId: string;
    instanceId: string;
    runtimeGeneration: string;
    scopeRevision: number;
}

export interface ExecutionKey extends ExecutionScope {
    /** Stable reservation identity, not a workflow/PR ID reused on retries. */
    runId: string;
    /** Unique individual physical execution. */
    executionId: string;
}

interface ExecutionReservation extends ExecutionKey {
    reservationState: 'held';
    reservedSeconds: number;
    /** Exclusive UTC epoch seconds from the authoritative handoff, not a TTL restarted on each poll. */
    notAfter: number;
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255 && v.trim() === v && !/\p{Cc}/u.test(v);
const validKey = (k: ExecutionKey) => [k.accountId, k.tenantId, k.instanceId, k.runtimeGeneration, k.runId, k.executionId].every(id) && positive(k.scopeRevision);

type Attempt = Omit<ExecutionReservation, 'reservationState'>;
const validAttempt = (r: Attempt) => validKey(r) && positive(r.reservedSeconds) && r.reservedSeconds <= 2147483647 && positive(r.notAfter);

const eligibleBinding = `FROM hosted_execution_binding b
    WHERE b.singleton = 1 AND b.account_id = ? AND b.tenant_id = ? AND b.instance_id = ?
      AND b.runtime_generation = ? AND b.scope_revision = ?
      AND b.starts_at <= unixepoch() AND unixepoch() < b.ends_at AND unixepoch() < ?
      AND ? <= b.run_limit_seconds
      AND (SELECT count(*) FROM hosted_execution_claims WHERE stop_receipt IS NULL) < b.concurrent_limit
      AND NOT EXISTS (SELECT 1 FROM hosted_execution_claims WHERE stop_receipt IS NULL AND deadline_at <= unixepoch())`;
const bindingArgs = (r: Attempt) => [r.accountId, r.tenantId, r.instanceId, r.runtimeGeneration, r.scopeRevision, r.notAfter, r.reservedSeconds];

/** Advisory preflight only. Never spend an authoritative hold on a request
 * already known to be inadmissible. The writer must still recheck atomically. */
export async function canAttemptHostedExecution(db: Knex, r: Attempt): Promise<boolean> {
    if (!validAttempt(r)) return false;
    const rows = await db.raw(`SELECT 1 ${eligibleBinding} AND NOT EXISTS (
        SELECT 1 FROM hosted_execution_claims WHERE execution_id = ? OR (account_id = ? AND tenant_id = ? AND run_id = ?))`,
    [...bindingArgs(r), r.executionId, r.accountId, r.tenantId, r.runId]) as unknown[];
    return rows.length === 1;
}

/** Exactly one contender can consume a held reservation on this SQLite volume.
 * Only a NEW claim can proceed; replay is not a launch authorization. Deadline
 * expiry never releases the occupied slot. SQLite evaluates its clock and
 * capacity in the same writer statement on every attempt, including retries. */
export async function claimHostedExecution(db: Knex, r: ExecutionReservation): Promise<{ deadlineAt: number } | null> {
    if (!validAttempt(r) || r.reservationState !== 'held') return null;
    const rows = await db.raw(`INSERT INTO hosted_execution_claims
        (execution_id, account_id, tenant_id, instance_id, runtime_generation, scope_revision, run_id, reserved_seconds, claimed_at, deadline_at)
        SELECT ?, b.account_id, b.tenant_id, b.instance_id, b.runtime_generation, b.scope_revision,
               ?, ?, unixepoch(), min(?, b.ends_at, unixepoch() + ?)
        ${eligibleBinding}
        ON CONFLICT DO NOTHING RETURNING deadline_at`,
    [r.executionId, r.runId, r.reservedSeconds, r.notAfter, r.reservedSeconds, ...bindingArgs(r)]) as { deadline_at: number }[];
    return rows.length === 1 ? { deadlineAt: rows[0].deadline_at } : null;
}

/** Caller must independently prove the exact physical execution is gone or
 * never launched. A task terminal status, clock or missing heartbeat cannot
 * provide that proof. Accept old generations for their own holds only. An
 * exact replay of the same proof is successful without another state change.
 * This records local observation, not an invoiceable stopped-at time. */
export async function confirmHostedExecutionStopped(db: Knex, k: ExecutionKey, receipt: string): Promise<boolean> {
    if (!validKey(k) || !id(receipt)) return false;
    const key = [k.accountId, k.tenantId, k.instanceId, k.runtimeGeneration, k.scopeRevision, k.runId, k.executionId];
    const where = 'account_id = ? AND tenant_id = ? AND instance_id = ? AND runtime_generation = ? AND scope_revision = ? AND run_id = ? AND execution_id = ?';
    const changed = await db.raw(`UPDATE hosted_execution_claims SET stop_receipt = ?, stop_observed_at = unixepoch()
        WHERE ${where} AND stop_receipt IS NULL AND claimed_at <= unixepoch()
        AND NOT EXISTS (SELECT 1 FROM hosted_execution_claims WHERE account_id = ? AND tenant_id = ? AND stop_receipt = ?)
        RETURNING execution_id`, [receipt, ...key, k.accountId, k.tenantId, receipt]) as unknown[];
    if (changed.length === 1) return true;
    const replay = await db.raw(`SELECT 1 FROM hosted_execution_claims WHERE ${where} AND stop_receipt = ?`, [...key, receipt]) as unknown[];
    return replay.length === 1;
}
