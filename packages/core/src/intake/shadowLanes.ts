import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { compareShadowOwnership, type ShadowSnapshot } from './shadowOwnership.js';
import type { SharedOccurrenceReceipt } from './sharedOccurrenceJournal.js';

const TABLE = 'shadow_reservations';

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
        table.integer('sequence').notNullable().unique().references('sequence').inTable('shared_occurrences');
        table.text('lane').notNullable();
        table.text('occurrence').notNullable();
        table.text('instance').notNullable();
        table.text('incarnation').notNullable();
        table.integer('expires').notNullable();
        table.boolean('settled').notNullable().defaultTo(false);
        table.unique(['lane'], { predicate: db.whereRaw('settled = 0') });
    });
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
    // Restrict synthetic identities to opaque tokens that round-trip through SQLite.
    if (![instance, incarnation].every(id => /^[A-Za-z0-9._:-]{1,128}$/.test(id))) return null;

    // One SQLite write statement, not a read followed by a racing insert.
    // Recheck the fixture's proposed head against durable journal order.
    // An unsettled reservation remains at the front even after expiry.
    const [row] = await db.raw<ShadowReservation[]>(`
        INSERT INTO shadow_reservations (sequence, lane, occurrence, instance, incarnation, nonce, expires)
        SELECT sequence, lane, occurrence, ?, ?, ?, unixepoch() + 60
        FROM (
            SELECT j.sequence, j.lane, j.occurrence
            FROM shared_occurrences j
            LEFT JOIN shadow_reservations r ON r.sequence = j.sequence
            WHERE j.lane = ? AND (r.epoch IS NULL OR r.settled = 0)
            ORDER BY j.sequence LIMIT 1
        )
        WHERE sequence = ? AND occurrence = ?
        ON CONFLICT DO NOTHING
        RETURNING sequence, lane, occurrence, instance, incarnation, nonce, epoch, expires
    `, [instance, incarnation, randomUUID(), receipt.lane, receipt.sequence, receipt.occurrence]);
    return row ?? null;
}

/** Simulate terminal completion only. No timeout or reassignment path. */
export async function settleShadowLane(
    db: Knex, reservation: ShadowReservation,
    evidence: { stopped: boolean; writesReconciled: boolean; allChildrenSettled: boolean },
): Promise<boolean> {
    if (evidence.stopped !== true || evidence.writesReconciled !== true || evidence.allChildrenSettled !== true) return false;
    const { nonce, epoch, sequence, lane, occurrence, instance, incarnation, expires } = reservation;
    if (typeof nonce !== 'string' || nonce.length !== 36) return false;
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(sequence) || !Number.isSafeInteger(expires)) return false;
    const changed = await db(TABLE)
        .where({ nonce, epoch, sequence, lane, occurrence, instance, incarnation, expires, settled: false })
        .update({ settled: true });
    return changed === 1;
}
