/**
 * Start admission: the fence between starting a plan and changing its prerequisites.
 *
 * A start that passes the waiting branch (every prerequisite has landed) is admitted in the same
 * transaction that read the prerequisites, under the plan row's lock, and the admission is stored
 * on the plan (`task_drafts.start_admission`). A prerequisite change takes the same lock and is
 * refused while an admission is within its lease or a stored start is claimed (being run by the
 * automatic start), so a prerequisite added after the check cannot be skipped by the start the
 * check let through. A refused start releases its admission; an accepted one leaves it to lapse,
 * by which time the plan has started and its prerequisites are frozen anyway.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';

/** How long an admitted start fences prerequisite changes, unless it is released first. */
export const PLAN_START_ADMISSION_LEASE_MS = 10 * 60_000;

interface StoredAdmission { id: string; admittedAt: string }

function parseAdmission(raw: unknown): StoredAdmission | null {
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const parsed = JSON.parse(raw) as StoredAdmission;
        return parsed && typeof parsed.id === 'string' && typeof parsed.admittedAt === 'string' ? parsed : null;
    } catch {
        return null;
    }
}

/** Reads the plan row under its lock (a no-op lock on SQLite, whose writers are serialized). */
export async function lockPlanRow<T extends Record<string, unknown>>(trx: Knex, draftId: string, columns: string[]): Promise<T | undefined> {
    const query = trx('task_drafts').where({ draft_id: draftId });
    const client = String((trx.client as { config?: { client?: unknown } }).config?.client ?? '');
    return (client.includes('sqlite') ? query : query.forUpdate()).first(columns) as Promise<T | undefined>;
}

/** Stores a new admission for the plan (replacing a lapsed or earlier one) and returns its token. */
export async function admitPlanStart(trx: Knex, draftId: string, now: () => number = Date.now): Promise<string> {
    const token = JSON.stringify({ id: randomUUID(), admittedAt: new Date(now()).toISOString() } satisfies StoredAdmission);
    await trx('task_drafts').where({ draft_id: draftId }).update({ start_admission: token });
    return token;
}

/** Releases an admission (compare-and-swap: a newer admission is kept). Never throws. */
export async function releasePlanStartAdmission(draftId: string, token: string, { database = db }: { database?: Knex } = {}): Promise<void> {
    try {
        await database('task_drafts').where({ draft_id: draftId, start_admission: token }).update({ start_admission: null });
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
 * Whether a start of the plan is in progress, judged from its locked row: an admission within its
 * lease, or a claimed stored start.
 */
export function planStartInProgress(row: { start_admission?: unknown; pending_start?: unknown }, now: () => number = Date.now): boolean {
    if (claimedStart(row.pending_start)) return true;
    const admission = parseAdmission(row.start_admission);
    return Boolean(admission && now() - Date.parse(admission.admittedAt) < PLAN_START_ADMISSION_LEASE_MS);
}
