import type { Knex } from 'knex';
import { recordRouteDemand, routeFence, routingTurns } from './dotRoutingTurn.js';
import { DotAgentQueue } from './DotAgentQueue.js';
import type { ActiveDotOAuthRegistration as Registration } from './dotOAuthRegistration.js';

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
        const [scope, holder, lanes, merge] = args;
        const lane = typeof lanes === 'object' ? (lanes.reviewsOnly ? 4 : Number(!!lanes.includePlanning) + 2 * Number(!!lanes.includeMergeConflicts))
            : Number(!!lanes) + 2 * Number(!!merge);
        if (this.registration && holder !== `oauth:${this.registration.id}`) throw new TypeError('Dot claim holder does not match the authorized connection.');
        if (!scope.length) return null;
        const run = async (tx: Knex.Transaction) => {
            // Serialize the candidate, lease, and per-repository turn even on vanilla SQLite.
            await tx('dot_repo_worker_cursor').whereRaw('0').update({ claimed_at: 0 });
            const now = this.clock(), reg = this.registration;
            
            let fence: Knex.Raw;
            if (!reg) {
                fence = tx.raw('repository NOT IN (SELECT repository FROM dot_repo_worker_routes)');
            } else {
                const key = { connection_id: reg.id, generation: reg.generation };
                const { activeDotOAuthRegistrations } = await import('./dotOAuthRegistration.js');
                const roster = await activeDotOAuthRegistrations(tx);
                if (!roster.some(r => r.id === reg.id && r.generation === reg.generation)) return null;
                // Bound historical poll data to current grants; old generations cannot inherit activity.
                await tx('dot_worker_activity').whereRaw(`NOT EXISTS (SELECT 1 FROM json_each(?) r
                    WHERE connection_id = json_extract(r.value,'$.id') AND generation = json_extract(r.value,'$.generation'))`, [JSON.stringify(roster)]).del();
                await tx('dot_worker_activity').insert({ ...key, last_checked_at: now }).onConflict(['connection_id', 'generation']).merge({ last_checked_at: now });
                const turns = await routingTurns(tx, scope, roster, { now, caller: { id: reg.id, lane } });
                await recordRouteDemand(tx, turns, reg, { now, lane });
                fence = routeFence(tx, turns, reg.id, now);
            }
            const result = await new DotAgentQueue(tx, this.clock, fence).claimFrom(...args);
            if (reg && result) {
                const turn = { last_id: reg.id, last_generation: reg.generation, claimed_at: now, offer_id: null, offer_generation: null, offer_at: null };
                await tx('dot_repo_worker_cursor').insert({ repository: result.repository, ...turn }).onConflict('repository').merge(turn);
            }
            return result;
        };
        return this.database.isTransaction ? run(this.database as Knex.Transaction) : this.database.transaction(run);
    }
}

