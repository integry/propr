import type { Knex } from 'knex';
import type { ActiveDotOAuthRegistration } from './dotOAuthRegistration.js';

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
    connection_id: string; generation: string; label: string; recipient: string; enabled: number; last_attempt_at: number;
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
/** One live compatible worker per burst. A wake is a hint, not an assignment. */
export async function chooseWorker(tx: Knex.Transaction, directory: WakeDirectory): Promise<WakeWorker | undefined> {
    const active = (await readWorkerRoutes(tx, directory)).filter(w => w.enabled);
    if (!active.length) return;
    const rows = await tx<RouteRow>(ROUTES).where('enabled', 1).orderBy('last_attempt_at').orderBy('connection_id');
    for (const row of rows) {
        const worker = active.find(w => w.connectionId === row.connection_id);
        if (worker) return worker;
    }
}
