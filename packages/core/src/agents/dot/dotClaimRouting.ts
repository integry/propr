import type { Knex } from 'knex';
import { nextRegistered } from './dotWakeRoutes.js';
import { DotAgentQueue } from './DotAgentQueue.js';
import type { ActiveDotOAuthRegistration as Registration } from './dotOAuthRegistration.js';

// A preferred peer gets a short turn, not an indefinite reservation. Very short jobs keep a fallback window too.
const TURN_MS = 30_000;
type Pin = { repository: string; connection_id: string; generation: string };
type Cursor = { repository: string; last_id: string; claimed_at: number };
const inScope = (db: Knex, table: string, scope: readonly string[]) => db(table).whereRaw('repository IN (SELECT value FROM json_each(?))', [JSON.stringify(scope)]);
/** An OAuth generation is supplied by the token verifier, never by the client. A legacy worker
 * retains its pre-existing repository scope but cannot bypass an explicit OAuth pin. */
export class RoutedDotQueue extends DotAgentQueue {
    constructor(private readonly database: Knex, private readonly registration?: Registration, private readonly clock = Date.now) {
        super(database, clock);
    }

    async ownIdentity() {
        const registration = this.registration;
        if (!registration) return undefined;
        const row = await this.database('dot_worker_wake_routes').where({ connection_id: registration.id, generation: registration.generation }).first('label');
        return { displayName: (row?.label as string | undefined) || null, shortId: registration.id.slice(0, 8) };
    }

    override async claimFrom(...args: Parameters<DotAgentQueue['claimFrom']>) {
        const [scope, holder] = args;
        if (this.registration && holder !== `oauth:${this.registration.id}`) throw new TypeError('Dot claim holder does not match the authorized connection.');
        if (!scope.length) return null;
        const run = async (tx: Knex.Transaction) => {
            // Serialize the candidate, lease, and per-repository turn even on vanilla SQLite.
            await tx('dot_repo_worker_cursor').whereRaw('0').update({ claimed_at: 0 });
            const now = this.clock(), reg = this.registration;
            const pins: Pin[] = await inScope(tx, 'dot_repo_worker_routes', scope);
            let fence: Knex.Raw;
            if (!reg) {
                fence = tx.raw('repository NOT IN (SELECT value FROM json_each(?))', [JSON.stringify([...new Set(pins.map(p => p.repository))])]);
            } else {
                const key = { connection_id: reg.id, generation: reg.generation };
                const { activeDotOAuthRegistrations } = await import('./dotOAuthRegistration.js');
                const roster = await activeDotOAuthRegistrations(tx);
                if (!roster.some(r => r.id === reg.id && r.generation === reg.generation)) return null;
                // Bound historical poll data to current grants; old generations cannot inherit activity.
                await tx('dot_worker_activity').whereRaw(`NOT EXISTS (SELECT 1 FROM json_each(?) r
                    WHERE connection_id = json_extract(r.value,'$.id') AND generation = json_extract(r.value,'$.generation'))`, [JSON.stringify(roster)]).del();
                await tx('dot_worker_activity').insert({ ...key, last_checked_at: now }).onConflict(['connection_id', 'generation']).merge({ last_checked_at: now });
                const cursors: Cursor[] = await inScope(tx, 'dot_repo_worker_cursor', scope);
                fence = claimFence(tx, { scope, roster, pins, cursors, reg, now });
            }
            const result = await new DotAgentQueue(tx, this.clock, fence).claimFrom(...args);
            if (reg && result) {
                const turn = { last_id: reg.id, last_generation: reg.generation, claimed_at: now };
                await tx('dot_repo_worker_cursor').insert({ repository: result.repository, ...turn }).onConflict('repository').merge(turn);
            }
            return result;
        };
        return this.database.isTransaction ? run(this.database as Knex.Transaction) : this.database.transaction(run);
    }
}

function claimFence(tx: Knex, { scope, roster, pins, cursors, reg, now }: {
    scope: readonly string[]; roster: Registration[]; pins: Pin[]; cursors: Cursor[]; reg: Registration; now: number;
}) {
    const byRepo = new Map<string, Set<string>>();
    for (const p of pins) {
        const group = byRepo.get(p.repository) ?? new Set<string>();
        group.add(`${p.connection_id}/${p.generation}`); byRepo.set(p.repository, group);
    }
    const byCursor = new Map(cursors.map(c => [c.repository, c]));
    const immediate: string[] = [], delayed: Record<string, number> = Object.create(null);
    for (const repo of scope) {
        const group = byRepo.get(repo), eligible = group ? roster.filter(r => group.has(`${r.id}/${r.generation}`)) : roster;
        if (!eligible.some(r => r.id === reg.id)) continue;
        const cursor = byCursor.get(repo), preferred = nextRegistered(eligible.map(r => r.id), cursor?.last_id);
        if (!preferred || reg.id === preferred) immediate.push(repo);
        else delayed[repo] = cursor!.claimed_at;
    }
    return tx.raw(`(repository IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) turns
        WHERE turns.key = repository AND (max(turns.value, enqueued_at) <= ? OR ? >= work_expires_at - min(?, (work_expires_at - enqueued_at) / 4))))`,
    [JSON.stringify(immediate), JSON.stringify(delayed), now - TURN_MS, now, TURN_MS]);
}
