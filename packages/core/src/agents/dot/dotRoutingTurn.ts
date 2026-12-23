import type { Knex } from 'knex';
import type { ActiveDotOAuthRegistration as Registration } from './dotOAuthRegistration.js';
import { nextRegistered } from './dotWakeRoutes.js';

export const TURN_MS = 30_000;
const CURSOR = 'dot_repo_worker_cursor';
const DEMAND = 'dot_repo_worker_demand';
const PINS = 'dot_repo_worker_routes';
type Pin = { repository: string; connection_id: string; generation: string };
type Cursor = { repository: string; last_id: string; claimed_at: number; offer_id: string | null; offer_generation: string | null; offer_at: number | null };
type Demand = { repository: string; connection_id: string; generation: string; checked_at: number; lane: number };
type Turn = { eligible: Registration[]; preferred?: string; anchor: number };
const inScope = (db: Knex, table: string, scope: readonly string[]) => db(table).whereRaw('repository IN (SELECT value FROM json_each(?))', [JSON.stringify(scope)]);
function groupByRepo<T extends { repository: string }>(rows: T[]) {
    const result = new Map<string, T[]>();
    for (const row of rows) { const group = result.get(row.repository) ?? []; group.push(row); result.set(row.repository, group); }
    return result;
}
const identity = (id: string, generation: string) => `${id}/${generation}`;

// Translate the worker's negotiated lanes into the same actual task kinds
// selected by DotAgentQueue. Broad claims support generic work AND reviews.
function workMask(lane: number) { return lane === 4 ? 4 : lane | 4 | 8; }
async function availableKinds(tx: Knex, scope: readonly string[], now: number) {
    const reviewSupported = !!(await tx('dot_agent_work').columnInfo()).review_result_timeout_ms;
    const rows = await inScope(tx, 'dot_agent_work', scope).where('work_expires_at', '>', now).andWhere(q =>
        q.whereIn('state', reviewSupported ? ['pending', 'awaiting'] : ['pending'])
            .orWhere(q => q.where('state', 'leased').where('lease_expires_at', '<=', now)))
        .distinct('repository', 'kind', tx.raw(reviewSupported ? 'review_result_timeout_ms IS NOT NULL as review' : '0 as review'));
    const masks = new Map<string, number>();
    for (const row of rows) {
        const bit = row.kind === 'plan' ? 1 : row.kind === 'merge' ? 2 : row.kind === 'analyze' && row.review ? 4 : 8;
        masks.set(row.repository, (masks.get(row.repository) ?? 0) | bit);
    }
    return masks;
}

/** A turn is offered once per lease epoch. A peer showing demand after the previous
 * lease gets a fresh bounded offer, even when its polling cadence outlasts the old
 * cursor. A silent registration never renews its own offer. Busy peers do not hold
 * the turn if someone else can work. All decisions share SQLite's writer lock. */
export async function routingTurns(tx: Knex.Transaction, scope: readonly string[], roster: Registration[], { now, caller }: { now: number; caller?: { id: string; lane: number } }): Promise<Map<string, Turn>> {
    const pins: Pin[] = await inScope(tx, PINS, scope);
    const cursors: Cursor[] = await inScope(tx, CURSOR, scope);
    const demands: Demand[] = await inScope(tx, DEMAND, scope);
    const busy = new Set((await tx('dot_agent_work').where('state', 'leased').where('lease_expires_at', '>', now)
        .where('work_expires_at', '>', now).distinct('lease_holder')).map(r => r.lease_holder));
    const kinds = await availableKinds(tx, scope, now);
    const byPin = groupByRepo(pins);
    const byDemand = groupByRepo(demands);
    const byCursor = new Map(cursors.map(c => [c.repository, c]));
    const turns = new Map<string, Turn>();
    for (const repo of scope) {
        const selected = byPin.get(repo);
        const eligible = roster.filter(r => !selected || selected.some(p => p.connection_id === r.id && p.generation === r.generation));
        const cursor = byCursor.get(repo);
        const waiting = new Set((byDemand.get(repo) ?? []).filter(d => d.checked_at >= (cursor?.claimed_at ?? 0) && d.checked_at >= now - 45 * 60_000 && d.connection_id !== cursor?.last_id
            && !!((kinds.get(repo) ?? 0) & workMask(d.lane) & (caller ? workMask(caller.lane) : 15))).map(d => identity(d.connection_id, d.generation)));
        const ready = eligible.filter(r => r.id === caller?.id || !busy.has(`oauth:${r.id}`) || waiting.has(identity(r.id, r.generation)));
        const candidates = ready.length ? ready : eligible;
        let preferred = nextRegistered(candidates.map(r => r.id), cursor?.last_id), anchor = cursor?.claimed_at ?? 0;
        if (cursor && candidates.length > 1) {
            // Never reopen an offer as more polls arrive; the first offer is fixed
            // until a lease advances the cursor, or the offered worker loses eligibility.
            if (cursor.offer_id && candidates.some(r => r.id === cursor.offer_id && r.generation === cursor.offer_generation)) {
                preferred = cursor.offer_id; anchor = cursor.offer_at ?? anchor;
            } else {
                const recent = candidates.filter(r => waiting.has(identity(r.id, r.generation)));
                if (recent.length) {
                    preferred = nextRegistered(recent.map(r => r.id), cursor.last_id);
                    anchor = now;
                    await tx(CURSOR).where({ repository: repo }).update({ offer_id: preferred, offer_generation: recent.find(r => r.id === preferred)?.generation, offer_at: anchor });
                }
            }
        }
        // If only one peer is free, never hold work for another peer's existing lease.
        turns.set(repo, { eligible, preferred, anchor });
    }
    return turns;
}

export async function recordRouteDemand(tx: Knex.Transaction, turns: Map<string, Turn>, reg: Registration, { now, lane }: { now: number; lane: number }) {
    // One scoped record per active generation and eligible monitored repo. No task
    // data is retained. Use chunking for SQLite's bounded parameter count.
    const rows = [...turns].filter(([, turn]) => turn.eligible.some(r => r.id === reg.id && r.generation === reg.generation))
        .map(([repository]) => ({ repository, connection_id: reg.id, generation: reg.generation, checked_at: now, lane }));
    for (let i = 0; i < rows.length; i += 100)
        await tx(DEMAND).insert(rows.slice(i, i + 100)).onConflict(['repository', 'connection_id', 'generation']).merge(['checked_at', 'lane']);
    await tx(DEMAND).where('checked_at', '<', now - 24 * 60 * 60_000).orWhereRaw(`NOT EXISTS (SELECT 1 FROM dot_worker_activity a WHERE a.connection_id = ${DEMAND}.connection_id AND a.generation = ${DEMAND}.generation)`).del();
}

export function routeFence(tx: Knex, turns: Map<string, Turn>, workerId: string, now: number) {
    const immediate: string[] = [], delayed: Record<string, number> = Object.create(null);
    for (const [repo, turn] of turns) {
        if (!turn.eligible.some(r => r.id === workerId)) continue;
        if (!turn.preferred || workerId === turn.preferred) immediate.push(repo);
        else delayed[repo] = turn.anchor;
    }
    return tx.raw(`(repository IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) turns
        WHERE turns.key = repository AND (max(turns.value, enqueued_at) <= ? OR ? >= work_expires_at - min(?, (work_expires_at - enqueued_at) / 4))))`,
    [JSON.stringify(immediate), JSON.stringify(delayed), now - TURN_MS, now, TURN_MS]);
}

export function canWakeTurn(turn: Turn, workerId: string, work: { enqueued_at: number; work_expires_at: number }, now: number): boolean {
    return turn.eligible.some(r => r.id === workerId) && (!turn.preferred || workerId === turn.preferred ||
        Math.max(turn.anchor, work.enqueued_at) <= now - TURN_MS || now >= work.work_expires_at - Math.min(TURN_MS, (work.work_expires_at - work.enqueued_at) / 4));
}
