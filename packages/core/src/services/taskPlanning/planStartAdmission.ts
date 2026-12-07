/**
 * Start admission: the fence between starting a plan and changing its prerequisites.
 *
 * A start that passes the waiting branch (every prerequisite has landed) is admitted in the same
 * transaction that read the prerequisites, under the plan row's lock, and the admission is stored
 * on the plan (`task_drafts.start_admission`). A prerequisite change takes the same lock and is
 * refused while any admission is within its lease or a stored start is claimed (being run by the
 * automatic start), so a prerequisite added after the check cannot be skipped by the start the
 * check let through. A refused start releases its admission; an accepted one leaves it to lapse,
 * by which time the plan has started and its prerequisites are frozen anyway.
 *
 * Several starts can be admitted at once (two callers, or a caller and the automatic start), and
 * each is still running until it dispatches or is refused, so every admission is kept: a new one
 * is added beside the live ones (lapsed ones are dropped), and a release removes only its own.
 * Otherwise a second start refused before dispatch would, by releasing, lift the fence of a first
 * one still preparing its dispatch.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';

/** How long an admitted start fences prerequisite changes, unless it is released first. */
export const PLAN_START_ADMISSION_LEASE_MS = 10 * 60_000;

interface StoredAdmission { id: string; admittedAt: string }

/** Reads the plan row under its lock (a no-op lock on SQLite, whose writers are serialized). */
export async function lockPlanRow<T extends Record<string, unknown>>(trx: Knex, draftId: string, columns: string[]): Promise<T | undefined> {
    const query = trx('task_drafts').where({ draft_id: draftId });
    const client = String((trx.client as { config?: { client?: unknown } }).config?.client ?? '');
    return (client.includes('sqlite') ? query : query.forUpdate()).first(columns) as Promise<T | undefined>;
}

/** The stored admissions: a JSON array, or one admission as stored before admissions were kept side by side. */
function parseAdmissions(raw: unknown): StoredAdmission[] {
    if (typeof raw !== 'string' || !raw) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.filter((entry): entry is StoredAdmission => Boolean(entry) && typeof (entry as StoredAdmission).id === 'string'
        && typeof (entry as StoredAdmission).admittedAt === 'string');
}

function live(admission: StoredAdmission, now: () => number): boolean {
    return now() - Date.parse(admission.admittedAt) < PLAN_START_ADMISSION_LEASE_MS;
}

function serializeAdmissions(admissions: StoredAdmission[]): string | null {
    return admissions.length ? JSON.stringify(admissions) : null;
}

/**
 * Adds an admission for the plan beside the live ones (dropping lapsed ones) and returns its token.
 * Runs in the transaction that locked the plan row (`lockPlanRow`), so concurrent admissions and
 * releases are serialized and none is lost.
 */
export async function admitPlanStart(trx: Knex, draftId: string, now: () => number = Date.now): Promise<string> {
    const admission: StoredAdmission = { id: randomUUID(), admittedAt: new Date(now()).toISOString() };
    const row = await trx('task_drafts').where({ draft_id: draftId }).first('start_admission') as { start_admission?: unknown } | undefined;
    const kept = parseAdmissions(row?.start_admission).filter(existing => live(existing, now));
    await trx('task_drafts').where({ draft_id: draftId }).update({ start_admission: serializeAdmissions([...kept, admission]) });
    return JSON.stringify(admission);
}

/** Releases one admission under the plan row's lock; every other admission is kept. Never throws. */
export async function releasePlanStartAdmission(draftId: string, token: string, { database = db }: { database?: Knex } = {}): Promise<void> {
    const released = parseAdmissions(token)[0];
    if (!released) return;
    try {
        await database.transaction(async trx => {
            const row = await lockPlanRow<{ start_admission?: unknown }>(trx, draftId, ['start_admission']);
            if (!row) return;
            const admissions = parseAdmissions(row.start_admission);
            const kept = admissions.filter(admission => admission.id !== released.id);
            if (kept.length === admissions.length) return;
            await trx('task_drafts').where({ draft_id: draftId }).update({ start_admission: serializeAdmissions(kept) });
        });
    } catch (error) {
        logger.warn({ draftId, error: (error as Error)?.message ?? String(error) }, 'Failed to release a plan start admission; it lapses with its lease');
    }
}

/** Whether a stored start is claimed: the automatic start is running it, or will recover it. */
function claimedStart(raw: unknown): boolean {
    if (typeof raw !== 'string' || !raw) return false;
    try {
        return Boolean((JSON.parse(raw) as { claim?: unknown } | null)?.claim);
    } catch {
        return false;
    }
}

/**
 * Whether a start of the plan is in progress, judged from its locked row: any admission within its
 * lease, or a claimed stored start.
 */
export function planStartInProgress(row: { start_admission?: unknown; pending_start?: unknown }, now: () => number = Date.now): boolean {
    if (claimedStart(row.pending_start)) return true;
    return parseAdmissions(row.start_admission).some(admission => live(admission, now));
}
