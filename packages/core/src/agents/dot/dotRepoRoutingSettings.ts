import type { Knex } from 'knex';
import { MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { readWorkerRoutes, type WakeDirectory, type WakeWorker } from './dotWakeRoutes.js';

const ROUTES = 'dot_repo_worker_routes';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Ref = { connectionId: string; generation: string };
type Row = { repository: string; connection_id: string; generation: string };
export type DotRoutingSettings = {
    repositories: string[];
    repoRouting: Record<string, Ref[]>;
    workers: (WakeWorker & { lastCheckedAt: string | null })[];
};
const key = (w: Ref) => w.connectionId + ':' + w.generation;
const toRef = (r: Row): Ref => ({ connectionId: r.connection_id, generation: r.generation });
const equal = (a: Ref[], b: Ref[]) => a.length === b.length && a.every((r, i) => key(r) === key(b[i]));

export async function getDotRoutingSettings(db: Knex, directory: WakeDirectory): Promise<DotRoutingSettings> {
    const repositories = (await directory.repositories(db)).sort();
    const routes: DotRoutingSettings['repoRouting'] = {};
    // json_each avoids SQLite's bound parameter limit on larger installations.
    const rows = await db<Row>(ROUTES).whereRaw('repository IN (SELECT value FROM json_each(?))', [JSON.stringify(repositories)])
        .orderBy(['repository', 'connection_id', 'generation']);
    for (const row of rows) (routes[row.repository] ??= []).push(toRef(row));
    const workers = await readWorkerRoutes(db, directory);
    const activity = await db('dot_worker_activity').whereIn('connection_id', workers.map(w => w.connectionId))
        .select('connection_id', 'generation', 'last_checked_at');
    const times = new Map(activity.map(r => [key(toRef(r)), new Date(Number(r.last_checked_at)).toISOString()]));
    return { repositories, repoRouting: routes, workers: workers.map(w => ({ ...w, lastCheckedAt: times.get(key(w)) ?? null })) };
}

function parseReferences(input: unknown): Ref[] {
    if (!Array.isArray(input) || input.length > MAX_DOT_OAUTH_REGISTRATIONS) throw new TypeError('Invalid Dot list.');
    const refs = input.map((v: unknown) => {
        if (!v || typeof v !== 'object' || Object.keys(v).length !== 2 ||
            !('connectionId' in v) || typeof v.connectionId !== 'string' || !UUID.test(v.connectionId) ||
            !('generation' in v) || typeof v.generation !== 'string' || !UUID.test(v.generation))
            throw new TypeError('Invalid Dot connection.');
        return { connectionId: v.connectionId, generation: v.generation };
    }).sort((a, b) => key(a).localeCompare(key(b)));
    if (new Set(refs.map(key)).size !== refs.length) throw new TypeError('Duplicate Dot connection.');
    return refs;
}

/** All eligibility checks and changes share the writer transaction. Preserve previously
 * saved orphan generations if other selections change; never add a stale generation. */
export async function saveDotRepoRoute(db: Knex, input: Record<string, unknown>, directory: WakeDirectory): Promise<void> {
    if (Object.keys(input).some(k => !['repository', 'connections', 'expectedConnections'].includes(k))
        || typeof input.repository !== 'string' || input.repository.length > 255) throw new TypeError('Invalid repository route.');
    const repository = input.repository.toLowerCase(), connections = parseReferences(input.connections);
    const expected = 'expectedConnections' in input ? parseReferences(input.expectedConnections) : undefined;
    await db.transaction(async tx => {
        // Acquire the writer lock before validating the membership and the old selection.
        await tx('dot_wake_settings').where({ id: 1 }).update({ revision: tx.raw('revision') });
        if (!(await directory.repositories(tx)).includes(repository)) throw new TypeError('Repository is not monitored.');
        const old = (await tx<Row>(ROUTES).where({ repository }).orderBy(['connection_id', 'generation'])).map(toRef);
        if (expected && !equal(expected, old)) throw new TypeError('The repository route changed; reload settings.');
        if (equal(old, connections)) return;
        const eligible = new Set((await directory.registrations(tx)).map(r => key({ connectionId: r.id, generation: r.generation })));
        const prior = new Set(old.map(key));
        if (connections.some(r => !eligible.has(key(r)) && !prior.has(key(r)))) throw new TypeError('Dot connection is no longer active.');
        await tx(ROUTES).where({ repository }).del();
        if (connections.length) await tx(ROUTES).insert(connections.map(r => ({ repository, connection_id: r.connectionId, generation: r.generation })));
        await tx('dot_repo_worker_cursor').where({ repository }).del();
        await tx('dot_wake_settings').where({ id: 1 }).increment('revision', 1);
        // Keep pending work (and nudges for other repos); dispatch will choose using the updated route.
    });
}
