import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { ActiveDotOAuthRegistration } from './dotOAuthRegistration.js';

export function nextRegistered(ids: string[], lastId?: string): string | undefined {
    if (!lastId) return undefined; // first turn: first eligible poll, no delay
    const sorted = [...ids].sort();
    return sorted.find(id => id > lastId) ?? sorted[0];
}

export const ROUTES = 'dot_worker_wake_routes';
export type WakeDirectory = {
    registrations: (db: Knex) => Promise<ActiveDotOAuthRegistration[]>;
    repositories: (db: Knex) => Promise<string[]>;
};
export const wakeDirectory: WakeDirectory = {
    registrations: async db => (await import('./dotOAuthRegistration.js')).activeDotOAuthRegistrations(db),
    repositories: async db => (await import('./dotWorkerRepositories.js')).monitoredDotWorkerRepositories(db),
};
export interface WakeWorker { connectionId: string; generation: string; label: string; recipient: string; enabled: boolean }
interface RouteRow {
    connection_id: string; generation: string; label: string; recipient: string; enabled: number;
}
export async function readWorkerRoutes(db: Knex, directory: WakeDirectory): Promise<WakeWorker[]> {
    const active = await directory.registrations(db);
    if (!active.length) return [];
    const saved = new Map((await db<RouteRow>(ROUTES).whereIn('connection_id', active.map(item => item.id)))
        .map(row => [row.connection_id, row]));
    return active.map(({ id: connectionId, generation }) => {
        const match = saved.get(connectionId), row = match?.generation === generation ? match : undefined;
        return { connectionId, generation, label: row?.label ?? '', recipient: row?.recipient ?? '', enabled: !!row?.enabled };
    });
}
/** A stale editor cannot attach an address to a newly consented or re-registered connection. */
export async function writeWorkerRoute(tx: Knex.Transaction, worker: WakeWorker, directory: WakeDirectory): Promise<void> {
    const active = await directory.registrations(tx);
    if (!active.some(({ id, generation }) => id === worker.connectionId && generation === worker.generation))
        throw new TypeError('This worker connection changed or is no longer active.');
    // Prune obsolete addresses only under the writer lock and on an explicit roster edit.
    for (const old of await tx<RouteRow>(ROUTES).select('connection_id', 'generation')) {
        if (!active.some(item => item.id === old.connection_id && item.generation === old.generation))
            await tx(ROUTES).where(old).del();
    }
    const key = { connection_id: worker.connectionId, generation: worker.generation };
    const previous = await tx<RouteRow>(ROUTES).where(key).first();
    const settings = { label: worker.label, enabled: Number(worker.enabled), recipient: worker.recipient };
    await tx(ROUTES).insert({ ...key, ...settings }).onConflict('connection_id').merge(settings);
    if (!!previous?.enabled !== worker.enabled || ((previous?.enabled || worker.enabled) && previous?.recipient !== worker.recipient)) {
        await tx('dot_wake_settings').where({ id: 1 }).increment('revision', 1);
        await tx('dot_wake_pending').del();
    }
}
const HISTORY = 'dot_wake_mailbox_history';
interface MailboxAttempt { mailbox_key: string; last_attempt_at: number }
const mailboxKey = (recipient: string) => createHash('sha256').update(recipient.toLowerCase(), 'utf8').digest('hex');

/** Reserving a send is sufficient: an ambiguous SMTP result must not produce an immediate duplicate. */
export async function recordWakeAttempt(tx: Knex.Transaction, recipient: string, now: number): Promise<void> {
    await tx<MailboxAttempt>(HISTORY).insert({ mailbox_key: mailboxKey(recipient), last_attempt_at: now })
        .onConflict('mailbox_key').merge({ last_attempt_at: now });
}

/** One live compatible worker per burst. A wake is a hint, not an assignment. */
export async function chooseWorker(tx: Knex.Transaction, roster: WakeWorker[], preferred?: string): Promise<WakeWorker | undefined> {
    const active = roster.filter(w => w.enabled);
    const next = active.find(w => w.connectionId === preferred);
    if (next) return next;
    if (!active.length) return;
    // Keep history across revocation, newly consented grants and address edits, without retaining
    // raw former mailboxes or using the mailbox as identity. At most 32 active grants are ranked.
    const keyByConnection = new Map(active.map(w => [w.connectionId, mailboxKey(w.recipient)]));
    const rows = await tx<MailboxAttempt>(HISTORY).whereIn('mailbox_key', [...new Set(keyByConnection.values())]);
    const attempts = new Map(rows.map(row => [row.mailbox_key, row.last_attempt_at]));
    const last = (w: WakeWorker) => attempts.get(keyByConnection.get(w.connectionId)!) ?? 0;
    return active.sort((a, b) => last(a) - last(b) || a.connectionId.localeCompare(b.connectionId))[0];
}
