import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { compareShadowOwnership, type ShadowSnapshot } from './shadowOwnership.js';
import { sharedLane, type SharedOccurrence, type SharedOccurrenceReceipt } from './sharedOccurrenceJournal.js';

const TABLE = 'shadow_reservations';
const LEASE_SECONDS = 60;

function validIdentity({ instance, incarnation }: { instance: string; incarnation: string }): boolean {
    // Limit synthetic identities to opaque tokens that round-trip through SQLite.
    return [instance, incarnation].every(id => /^[A-Za-z0-9._:-]{1,128}$/.test(id));
}

export interface ShadowReservation extends SharedOccurrenceReceipt {
    epoch: number;
    /** A transaction may roll back after RETURNING; SQLite can reuse that epoch. */
    nonce: string;
    instance: string;
    incarnation: string;
    /** SQLite clock, Unix seconds. Diagnostic only; never proof of a stop. */
    expires: number;
}

/** Explicit fixture provisioning after createSharedOccurrenceJournal, never on app startup. */
export async function createShadowLanes(db: Knex): Promise<void> {
    await db.schema.createTable(TABLE, table => {
        table.increments('epoch');
        table.check('epoch BETWEEN 1 AND 9007199254740991');
        table.text('nonce').notNullable().unique();
        table.integer('sequence').notNullable().references('sequence').inTable('shared_occurrences');
        table.text('lane').notNullable();
        table.text('occurrence').notNullable();
        table.text('instance').notNullable();
        table.text('incarnation').notNullable();
        table.integer('expires').notNullable();
        table.boolean('settled').notNullable().defaultTo(false);
        table.boolean('superseded').notNullable().defaultTo(false);
        table.unique(['sequence'], { predicate: db.whereRaw('superseded = 0') });
        table.unique(['lane'], { predicate: db.whereRaw('settled = 0') });
    });
    await db.schema.createTable('shadow_pr_owners', table => {
        table.text('lane').primary();
        table.integer('origin').notNullable().references('epoch').inTable(TABLE);
        table.text('instance').notNullable();
        table.text('incarnation').notNullable();
    });
}

function exactActive(reservation: ShadowReservation) {
    const { nonce, epoch, sequence, lane, occurrence, instance, incarnation, expires } = reservation;
    if (typeof nonce !== 'string' || nonce.length !== 36) return null;
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(sequence) || !Number.isSafeInteger(expires)) return null;
    return { nonce, epoch, sequence, lane, occurrence, instance, incarnation, expires, settled: false };
}

/**
 * Offline heartbeat only. A matching busy snapshot is required, not just
 * knowledge of a nonce. Reuse the eligibility comparison for this incumbent
 * alone; never elect a different owner or revive an expired reservation.
 */
export async function renewShadowLane(
    db: Knex, prior: ShadowReservation, snapshot: ShadowSnapshot | null,
): Promise<ShadowReservation | null> {
    const active = exactActive(prior);
    if (!active || snapshot?.state !== 'busy' || snapshot.owner?.instance !== active.instance
        || snapshot.owner.incarnation !== active.incarnation) return null;
    if (compareShadowOwnership(active, { ...snapshot, state: 'idle' }).outcome !== 'candidate') return null;

    // Compare the old deadline as well as the attempt identity. Concurrent
    // heartbeats cannot stack minutes, even if a response was lost.
    const [renewed] = await db<ShadowReservation>(TABLE).where(active)
        .whereRaw('expires > unixepoch() AND expires < unixepoch() + ?', [LEASE_SECONDS])
        .update({ expires: db.raw('unixepoch() + ?', [LEASE_SECONDS]) })
        .returning(['sequence', 'lane', 'occurrence', 'instance', 'incarnation', 'nonce', 'epoch', 'expires']);
    return renewed ?? null;
}

/** Read back a possibly lost heartbeat, including after expiry for recovery.
 * This is not a renewal. All mutations still check the exact current row. */
export async function readShadowAttempt(db: Knex, prior: ShadowReservation): Promise<ShadowReservation | null> {
    const active = exactActive(prior);
    if (!active) return null;
    const { expires, ...identity } = active;
    const current = await db<ShadowReservation>(TABLE).where(identity).where('expires', '>=', expires)
        .first('sequence', 'lane', 'occurrence', 'instance', 'incarnation', 'nonce', 'epoch', 'expires');
    return current ?? null;
}

/** Bind before releasing follow-ups. A prior admission makes provenance ambiguous. */
export async function bindShadowPR(
    db: Knex, origin: ShadowReservation, target: Omit<SharedOccurrence, 'source'> & { issue: number },
): Promise<boolean> {
    const active = exactActive(origin);
    if (!active || active.lane !== sharedLane({ ...target, number: target.issue }) || target.issue === target.number) {
        return false;
    }
    const lane = sharedLane(target);
    const [bound] = await db.raw<{ lane: string }[]>(`
        INSERT INTO shadow_pr_owners (lane, origin, instance, incarnation)
        SELECT ?, epoch, instance, incarnation FROM shadow_reservations
        WHERE epoch = ? AND nonce = ? AND sequence = ? AND lane = ? AND occurrence = ?
          AND instance = ? AND incarnation = ? AND expires = ? AND settled = 0 AND expires > unixepoch()
          AND NOT EXISTS (SELECT 1 FROM shadow_reservations WHERE lane = ?)
        ON CONFLICT DO NOTHING RETURNING lane
    `, [lane, active.epoch, active.nonce, active.sequence, active.lane, active.occurrence,
        active.instance, active.incarnation, active.expires, lane]);
    return !!bound;
}

/**
 * Simulate admission in the journal's database. Only the inserting observer
 * gets a new reservation. Even an identical retry holds; no launch authority
 * or replayable admission receipt is implied by these synthetic records.
 */
export async function reserveShadowLane(
    db: Knex, receipt: SharedOccurrenceReceipt, snapshot: ShadowSnapshot | null,
): Promise<ShadowReservation | null> {
    const choice = compareShadowOwnership(receipt, snapshot);
    if (choice.outcome !== 'candidate') return null;
    const { instance, incarnation } = choice;
    if (!validIdentity(choice)) return null;

    // One SQLite write statement, not a read followed by a racing insert.
    // Recheck the fixture's proposed head against durable journal order.
    // An unsettled reservation remains at the front even after expiry.
    const [row] = await db.raw<ShadowReservation[]>(`
        INSERT INTO shadow_reservations (sequence, lane, occurrence, instance, incarnation, nonce, expires)
        SELECT sequence, lane, occurrence, ?, ?, ?, unixepoch() + ${LEASE_SECONDS}
        FROM (
            SELECT j.sequence, j.lane, j.occurrence
            FROM shared_occurrences j
            LEFT JOIN shadow_reservations r ON r.sequence = j.sequence AND r.superseded = 0
            WHERE j.lane = ? AND (r.epoch IS NULL OR r.settled = 0)
            ORDER BY j.sequence LIMIT 1
        ) AS head
        WHERE sequence = ? AND occurrence = ?
          AND NOT EXISTS (
              SELECT 1 FROM shadow_pr_owners p WHERE p.lane = head.lane
                AND (p.instance <> ? OR p.incarnation <> ?)
          )
        ON CONFLICT DO NOTHING
        RETURNING sequence, lane, occurrence, instance, incarnation, nonce, epoch, expires
    `, [instance, incarnation, randomUUID(), receipt.lane, receipt.sequence, receipt.occurrence, instance, incarnation]);
    return row ?? null;
}

/** Wait for the origin binding, even if a conversation comment arrived first. */
export async function reserveShadowFollowup(
    db: Knex, receipt: SharedOccurrenceReceipt, facts: Omit<ShadowSnapshot, 'owner'>,
): Promise<ShadowReservation | null> {
    const owner = await db('shadow_pr_owners').where({ lane: receipt.lane }).first('instance', 'incarnation');
    // Selection may race a handoff. The INSERT rechecks this identity.
    return owner ? reserveShadowLane(db, receipt, { ...facts, owner }) : null;
}

/** Simulate terminal completion only. No timeout or reassignment path. */
export async function settleShadowLane(
    db: Knex, reservation: ShadowReservation,
    evidence: { stopped: boolean; writesReconciled: boolean; allChildrenSettled: boolean },
): Promise<boolean> {
    if (evidence.stopped !== true || evidence.writesReconciled !== true || evidence.allChildrenSettled !== true) return false;
    const active = exactActive(reservation);
    if (!active) return false;
    return await db(TABLE).where(active).update({ settled: true }) === 1;
}

/**
 * Offline recovery of the same PR occurrence, not a second command. The
 * fixture supplies independent proof that the old runtime and every child
 * have stopped and the outstanding work is reconstructible. Time alone
 * must never authorize this transition.
 */
export async function recoverShadowPR(
    db: Knex, prior: ShadowReservation, snapshot: ShadowSnapshot,
    evidence: { stopped: boolean; childrenStopped: boolean; checkpointRecovered: boolean },
): Promise<ShadowReservation | null> {
    const active = exactActive(prior);
    if (!active || evidence.stopped !== true || evidence.childrenStopped !== true || evidence.checkpointRecovered !== true
        || snapshot.state !== 'expired' || snapshot.owner?.instance !== active.instance
        || snapshot.owner.incarnation !== active.incarnation) return null;
    // Validate the full peer set, including duplicate identities, before
    // excluding the failed incarnation from selection.
    const policy = { ...structuredClone(snapshot), owner: null, state: 'idle' as const };
    if (compareShadowOwnership(active, policy).outcome !== 'candidate') return null;
    // A stale peer list can still include stopped incarnations. Skip them
    // before comparing candidates; the write also rechecks the winner.
    const stopped = await db(TABLE).where({ lane: active.lane, superseded: true })
        .select('instance', 'incarnation');
    stopped.push(active);
    policy.peers = policy.peers.filter(p => !stopped.some(
        old => old.instance === p.instance && old.incarnation === p.incarnation,
    ));
    const next = compareShadowOwnership(active, policy);
    if (next.outcome !== 'candidate' || !validIdentity(next)) return null;

    return recoveryTransaction(db, async trx => {
        // Write first: settlement or another recovery may have won the race.
        const retired = await trx(TABLE).where(active).whereRaw('expires <= unixepoch()')
            .whereExists(trx('shadow_pr_owners').where({
                lane: active.lane, instance: active.instance, incarnation: active.incarnation,
            }))
            .whereNotExists(trx(TABLE).where({
                lane: active.lane, instance: next.instance, incarnation: next.incarnation, superseded: true,
            }))
            .update({ settled: true, superseded: true });
        if (!retired) return null;
        const changed = await trx('shadow_pr_owners').where({ lane: active.lane })
            .update({ instance: next.instance, incarnation: next.incarnation });
        if (changed !== 1) throw new Error('Lost shadow PR binding');
        const replacement = await reserveShadowLane(trx, active, policy);
        if (!replacement) throw new Error('Failed to re-reserve shadow PR occurrence');
        return replacement;
    });
}

/**
 * A reader can block SQLite COMMIT even after all writes succeeded. Knex
 * rejects the transaction in that case, but SQLite keeps it open. Pin the
 * connection until rollback so no later observer sees uncommitted ownership.
 */
async function recoveryTransaction(
    db: Knex, run: (trx: Knex.Transaction) => Promise<ShadowReservation | null>,
): Promise<ShadowReservation | null> {
    // An outer transaction owns its own commit. Only use a savepoint there.
    if (db.isTransaction) return db.transaction(run);
    const connection = await db.client.acquireConnection();
    try {
        return await db.transaction(run, { connection });
    } catch (error) {
        if (connection.inTransaction) {
            try {
                connection.exec('ROLLBACK');
            } catch (rollbackError) {
                // Knex discards this connection rather than lending it again.
                connection.__knex__disposed = rollbackError;
                throw rollbackError;
            }
        }
        if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return null;
        throw error;
    } finally {
        await db.client.releaseConnection(connection);
    }
}
