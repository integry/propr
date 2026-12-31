import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { ordinaryCohortKey } from './ordinaryIssueQueueObservations.js';
import { readOrdinaryIssueQueueSnapshot, sameOrdinaryIssueQueueSnapshot, type OrdinaryIssueQueueSnapshot, type OrdinaryQueueDelivery } from './ordinaryIssueQueueLedger.js';

const WAVES = 'ordinary_issue_queue_rank_waves';
const RANKS = 'ordinary_issue_queue_rank_progress';
export const MAX_ORDINARY_RANK_DELTA = 64;
// Discard stale *inactive* work, never an old but steadily progressing scan.
export const ORDINARY_RANK_IDLE_MS = 5 * 60_000;

export type OrdinaryRankFact = { dispatchId: string; issue: string; observedAt?: number } & ({ rank: number; heldUntil?: number } | { rank?: never; heldUntil: number });
interface RankRow { dispatchId: string; issue: string; rank: number | null; heldUntil: number | null }
export interface OrdinaryRankFence { waveId: string; revision: number }
export interface OrdinaryRankProgress { waveId?: string; revision?: number; ranks: OrdinaryRankFact[] }
interface RankWave { repository: string; cohort: string; wave_id: string; last_activity: number; revision: number }

function eligibleWave(row: RankWave | undefined, cohort: string, now: number): row is RankWave {
    return !!row && row.cohort === cohort && row.last_activity <= now && now - row.last_activity <= ORDINARY_RANK_IDLE_MS;
}

function validRanks(snapshot: OrdinaryIssueQueueSnapshot, facts: readonly OrdinaryRankFact[], now: number): OrdinaryRankFact[] {
    const candidates = new Map(snapshot.candidates.map(item => [item.dispatchId, item.issue]));
    return facts.filter(fact => candidates.get(fact.dispatchId) === fact.issue && (fact.observedAt === undefined
        || (Number.isSafeInteger(fact.observedAt) && fact.observedAt >= 0 && fact.observedAt <= now)) && (fact.rank !== undefined ? Number.isSafeInteger(fact.rank) && fact.rank >= 0 && fact.rank <= snapshot.settings.priorityLabels.length
            : Number.isSafeInteger(fact.heldUntil) && fact.heldUntil > now)
        && (fact.heldUntil === undefined || Number.isSafeInteger(fact.heldUntil)));
}

/** Durable rank coverage survives a process or worker restart. It is not a
 * cached readiness proof, and cannot authorize admission on its own. */
export async function loadOrdinaryRankProgress(database: Knex, snapshot: OrdinaryIssueQueueSnapshot, now: number): Promise<OrdinaryRankProgress> {
    if (!snapshot.settings.priorityLabels.length) return { ranks: [] };
    const cohort = ordinaryCohortKey(snapshot);
    const wave = await database<RankWave>(WAVES).where({ repository: snapshot.repository }).first();
    if (!eligibleWave(wave, cohort, now)) return { ranks: [] };
    const rows = await database(RANKS).where({ repository: snapshot.repository, wave_id: wave.wave_id })
        .select<RankRow[]>('dispatch_id as dispatchId', 'issue', 'rank', 'held_until as heldUntil');
    const facts: OrdinaryRankFact[] = rows.flatMap<OrdinaryRankFact>(row => {
        const identity = { dispatchId: row.dispatchId, issue: row.issue };
        if (row.rank !== null) return [{ ...identity, rank: row.rank, ...(row.heldUntil !== null && row.heldUntil > now ? { heldUntil: row.heldUntil } : {}) }];
        return row.heldUntil !== null && row.heldUntil > now ? [{ ...identity, heldUntil: row.heldUntil }] : [];
    });
    return { waveId: wave.wave_id, revision: wave.revision, ranks: validRanks(snapshot, facts, now) };
}

async function startWave(trx: Knex, repository: string, cohort: string, now: number): Promise<RankWave> {
    const wave = { repository, cohort, wave_id: randomUUID(), last_activity: now, revision: 0 };
    await trx(WAVES).where({ repository }).update(wave);
    return wave;
}

async function storeRanks(trx: Knex, wave: RankWave, ranks: OrdinaryRankFact[], now: number): Promise<void> {
    if (ranks.length) await trx(RANKS).insert(ranks.map(fact => ({
        repository: wave.repository, wave_id: wave.wave_id, dispatch_id: fact.dispatchId, issue: fact.issue, rank: fact.rank ?? null, held_until: fact.heldUntil ?? null, observed_at: fact.observedAt ?? now,
    }))).onConflict(['repository', 'dispatch_id']).merge().whereRaw(
        'excluded.wave_id != ?? OR excluded.observed_at > ?? OR (excluded.observed_at = ?? AND excluded.rank IS NOT NULL AND excluded.held_until IS NULL)',
        [`${RANKS}.wave_id`, `${RANKS}.observed_at`, `${RANKS}.observed_at`]
    );
    await trx(WAVES).where({ repository: wave.repository, wave_id: wave.wave_id }).update({ last_activity: now });
    // Bounded cleanup, including old cohorts from an interrupted process.
    await trx(RANKS).where({ repository: wave.repository }).whereIn('dispatch_id', trx(RANKS).where({ repository: wave.repository })
        .whereNot({ wave_id: wave.wave_id }).orderBy('dispatch_id').limit(MAX_ORDINARY_RANK_DELTA).select('dispatch_id')).delete();
}

type StoredRank = RankRow & { observedAt: number };
function contradictory(old: StoredRank, fresh: OrdinaryRankFact, now: number): boolean {
    const priorHeld = old.heldUntil !== null && old.heldUntil > now;
    const newHeld = fresh.heldUntil !== undefined && fresh.heldUntil > now;
    // Extending a genuine hold doesn't make a shorter existing exclusion
    // unsafe. A recovered peer or shortened hold must fence old proofs.
    return (old.rank !== null && fresh.rank !== undefined && old.rank !== fresh.rank)
        || (priorHeld !== newHeld && (old.rank !== null || priorHeld))
        || (priorHeld && newHeld && fresh.heldUntil! < old.heldUntil!);
}

async function conflictingObservations(trx: Knex, wave: RankWave, facts: OrdinaryRankFact[], now: number): Promise<'same' | 'changed' | 'stale'> {
    if (!facts.length) return 'same';
    const rows = await trx(RANKS).where({ repository: wave.repository, wave_id: wave.wave_id }).whereIn('dispatch_id', facts.map(fact => fact.dispatchId))
        .select<StoredRank[]>('dispatch_id as dispatchId', 'issue', 'rank', 'held_until as heldUntil', 'observed_at as observedAt');
    const previous = new Map(rows.map(row => [row.dispatchId, row]));
    let changed = false;
    for (const fact of facts) {
        const old = previous.get(fact.dispatchId);
        if (!old || !contradictory(old, fact, now)) continue;
        const time = fact.observedAt ?? now;
        const replaces = time > old.observedAt || (time === old.observedAt && fact.rank !== undefined && fact.heldUntil === undefined);
        if (!replaces) return 'stale';
        changed = true;
    }
    return changed ? 'changed' : 'same';
}

/** Allocate a durable epoch before any live read. A claim and subsequent
 * retry of the same receipt set cannot resurrect a pre-claim observation. */
export async function beginOrdinaryRankProgress(database: Knex, delivery: OrdinaryQueueDelivery, snapshot: OrdinaryIssueQueueSnapshot,
    now: () => number): Promise<OrdinaryRankProgress> {
    const existing = await loadOrdinaryRankProgress(database, snapshot, now());
    if (existing.waveId || !snapshot.settings.priorityLabels.length) return existing;
    const cohort = ordinaryCohortKey(snapshot);
    return database.transaction(async trx => {
        await trx(WAVES).insert({ repository: snapshot.repository, cohort: '', wave_id: '', last_activity: 0, revision: 0 }).onConflict('repository').ignore();
        const actual = await readOrdinaryIssueQueueSnapshot(trx, delivery, now());
        if (!actual || !sameOrdinaryIssueQueueSnapshot(snapshot, actual) || ordinaryCohortKey(actual) !== cohort) return { ranks: [] };
        const concurrent = await loadOrdinaryRankProgress(trx, snapshot, now());
        if (concurrent.waveId) return concurrent;
        const wave = await startWave(trx, snapshot.repository, cohort, now());
        return { waveId: wave.wave_id, revision: wave.revision, ranks: [] };
    });
}

/** Persist only newly observed ranks, after their label baselines. A stale
 * delivery may not resurrect a superseded cohort or overwrite its progress. */
export async function saveOrdinaryRankProgress(database: Knex, delivery: OrdinaryQueueDelivery, snapshot: OrdinaryIssueQueueSnapshot,
    { delta, now }: { delta: OrdinaryRankProgress; now: () => number }): Promise<OrdinaryRankFence | null> {
    if (!snapshot.settings.priorityLabels.length || !delta.waveId || delta.revision === undefined || delta.ranks.length > MAX_ORDINARY_RANK_DELTA) return null;

    const cohort = ordinaryCohortKey(snapshot);
    return database.transaction(async trx => {
        // Acquire the writer lock before checking the exact pending receipt set and label revision.
        await trx(WAVES).insert({ repository: snapshot.repository, cohort: '', wave_id: '', last_activity: 0, revision: 0 }).onConflict('repository').ignore();
        const actual = await readOrdinaryIssueQueueSnapshot(trx, delivery, now());
        if (!actual || !sameOrdinaryIssueQueueSnapshot(snapshot, actual) || ordinaryCohortKey(actual) !== cohort) return null;
        const time = now();
        const old = await trx<RankWave>(WAVES).where({ repository: snapshot.repository }).first();
        if (!eligibleWave(old, cohort, time) || old.wave_id !== delta.waveId || old.revision !== delta.revision) return null;
        const facts = validRanks(snapshot, delta.ranks, time).map(fact => fact.rank !== undefined && fact.heldUntil !== undefined && fact.heldUntil <= time
            ? { ...fact, heldUntil: undefined } : fact);
        const changes = await conflictingObservations(trx, old, facts, time);
        if (changes === 'stale') return null;
        const revision = old.revision + (changes === 'changed' ? 1 : 0);
        await storeRanks(trx, old, facts, time);
        if (revision !== old.revision) await trx(WAVES).where({ repository: old.repository, wave_id: old.wave_id }).update({ revision });
        return { waveId: old.wave_id, revision };
    });
}

export async function rankWaveCurrent(database: Knex, snapshot: OrdinaryIssueQueueSnapshot, fence: OrdinaryRankFence, now: number): Promise<boolean> {
    const row = await database<RankWave>(WAVES).where({ repository: snapshot.repository, wave_id: fence.waveId }).first();
    return eligibleWave(row, ordinaryCohortKey(snapshot), now) && row.revision === fence.revision;
}

/** A successful claim invalidates the exact completed ordering, even if a
 * retry later recreates the same ready receipt cohort. O(1) inside the CAS. */
export async function consumeRankWave(database: Knex, snapshot: OrdinaryIssueQueueSnapshot | null): Promise<void> {
    if (snapshot?.settings.priorityLabels.length) await database(WAVES).where({ repository: snapshot.repository }).update({ cohort: '', wave_id: '' });
}
