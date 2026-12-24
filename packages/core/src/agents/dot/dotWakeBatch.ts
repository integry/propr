import type { Knex } from 'knex';
import { canWakeTurn, routingTurns } from './dotRoutingTurn.js';
import { chooseWorker, readWorkerRoutes, type WakeDirectory, type WakeWorker } from './dotWakeRoutes.js';

const PENDING = 'dot_wake_pending', PINS = 'dot_repo_worker_routes';
export async function allowedMailWorkers(db: Knex, repo: string, roster: WakeWorker[]) {
    const pins = await db(PINS).where({ repository: repo }).select('connection_id', 'generation');
    if (!pins.length) return roster;
    return roster.filter(w => pins.some(p => p.connection_id === w.connectionId && p.generation === w.generation));
}

/** A wake never decides a claim. Don't send pinned notices to an unidentifiable legacy mailbox,
 * or let a batch for one repo discard a different repo's explicitly routed wake. */
export async function selectWakeBatch(tx: Knex.Transaction, directory: WakeDirectory, single: boolean, now: number) {
    const live = tx(PENDING).join('dot_agent_work as work', 'work.id', `${PENDING}.work_id`)
        .whereIn('work.state', ['pending', 'awaiting']).where('work.work_expires_at', '>', now);
    const roster = single ? [] : await readWorkerRoutes(tx, directory);
    if (single) live.whereNotExists(tx(PINS).select('repository').whereRaw('repository = work.repository'));
    else {
        live.whereRaw('work.repository IN (SELECT value FROM json_each(?))', [JSON.stringify(await directory.repositories(tx))]);
        const enabled = roster.filter(w => w.enabled);
        if (!enabled.length) return;
        live.whereRaw(`(NOT EXISTS (SELECT 1 FROM ?? p WHERE p.repository = work.repository) OR EXISTS (
            SELECT 1 FROM ?? p, json_each(?) w WHERE p.repository = work.repository AND p.connection_id = json_extract(w.value,'$.id')
            AND p.generation = json_extract(w.value,'$.gen')))`, [PINS, PINS, JSON.stringify(enabled.map(w => ({ id: w.connectionId, gen: w.generation })))]);
    }
    const works = await live.orderBy('work.enqueued_at').orderBy('work.id').select<{ id: string; repository: string; enqueued_at: number; work_expires_at: number }[]>('work.id', 'work.repository', 'work.enqueued_at', 'work.work_expires_at');
    if (!works.length) return;
    const turns = single ? new Map() : await routingTurns(tx, [...new Set(works.map(w => w.repository))], roster.map(w => ({ id: w.connectionId, generation: w.generation })), { now });
    let chosen: { work: typeof works[number]; worker?: WakeWorker } | undefined;
    for (const work of works) {
        const turn = turns.get(work.repository);
        const scope = single ? [] : roster.filter(w => w.enabled && turn && canWakeTurn(turn, w.connectionId, work, now));
        const worker = single ? undefined : await chooseWorker(tx, scope, turn?.preferred);
        if (single || worker) { chosen = { work, worker }; break; }
    }
    if (!chosen) return 'deferred' as const;
    const { work, worker } = chosen;
    // Coalesce all notices this mailbox was chosen to represent in this repository only.
    await tx(PENDING).whereIn('work_id', tx('dot_agent_work').select('id').where({ repository: work.repository })).del();
    return { worker, work };
}
