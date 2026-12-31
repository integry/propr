import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { ordinaryCohortKey } from './ordinaryIssueQueueObservations.js';
import { readOrdinaryIssueQueueSnapshot, sameOrdinaryIssueQueueSnapshot, type OrdinaryIssueQueueSnapshot, type OrdinaryQueueDelivery } from './ordinaryIssueQueueLedger.js';

const WAVES = 'ordinary_issue_queue_rank_waves';
const RANKS = 'ordinary_issue_queue_rank_progress';
export const MAX_ORDINARY_RANK_DELTA = 64;
// Discard stale *inactive* work, never an old but steadily progressing scan.
export const ORDINARY_RANK_IDLE_MS = 5 * 60_000;

export interface OrdinaryRankFact { dispatchId: string; issue: string; rank: number }
export interface OrdinaryRankProgress { waveId?: string; ranks: OrdinaryRankFact[] }
interface RankWave { repository: string; cohort: string; wave_id: string; last_activity: number }

function eligibleWave(row: RankWave | undefined, cohort: string, now: number): row is RankWave {
    return !!row && row.cohort === cohort && row.last_activity <= now && now - row.last_activity <= ORDINARY_RANK_IDLE_MS;
}

function validRanks(snapshot: OrdinaryIssueQueueSnapshot, facts: readonly OrdinaryRankFact[]): OrdinaryRankFact[] {
    const candidates = new Map(snapshot.candidates.map(item => [item.dispatchId, item.issue]));
    return facts.filter(fact => candidates.get(fact.dispatchId) === fact.issue && Number.isSafeInteger(fact.rank)
        && fact.rank >= 0 && fact.rank <= snapshot.settings.priorityLabels.length);
}

/** Durable rank coverage survives a process or worker restart. It is not a
 * cached readiness proof, and cannot authorize admission on its own. */
export async function loadOrdinaryRankProgress(database: Knex, snapshot: OrdinaryIssueQueueSnapshot, now: number): Promise<OrdinaryRankProgress> {
    if (!snapshot.settings.priorityLabels.length) return { ranks: [] };
    const cohort = ordinaryCohortKey(snapshot);
    const wave = await database<RankWave>(WAVES).where({ repository: snapshot.repository }).first();
    if (!eligibleWave(wave, cohort, now)) return { ranks: [] };
    const rows = await database(RANKS).where({ repository: snapshot.repository, wave_id: wave.wave_id })
        .select<OrdinaryRankFact[]>('dispatch_id as dispatchId', 'issue', 'rank');
    return { waveId: wave.wave_id, ranks: validRanks(snapshot, rows) };
}

async function startWave(trx: Knex, repository: string, cohort: string, now: number): Promise<RankWave> {
    const wave = { repository, cohort, wave_id: randomUUID(), last_activity: now };
    await trx(WAVES).where({ repository }).update(wave);
    return wave;
}

async function storeRanks(trx: Knex, wave: RankWave, ranks: OrdinaryRankFact[], now: number): Promise<void> {
    if (ranks.length) await trx(RANKS).insert(ranks.map(fact => ({
        repository: wave.repository, wave_id: wave.wave_id, dispatch_id: fact.dispatchId, issue: fact.issue, rank: fact.rank,
    }))).onConflict(['repository', 'dispatch_id']).merge();
    await trx(WAVES).where({ repository: wave.repository, wave_id: wave.wave_id }).update({ last_activity: now });
    // Bounded cleanup, including old cohorts from an interrupted process.
    await trx(RANKS).where({ repository: wave.repository }).whereIn('dispatch_id', trx(RANKS).where({ repository: wave.repository })
        .whereNot({ wave_id: wave.wave_id }).orderBy('dispatch_id').limit(MAX_ORDINARY_RANK_DELTA).select('dispatch_id')).delete();
}

/** Allocate a durable epoch before any live read. A claim and subsequent
 * retry of the same receipt set cannot resurrect a pre-claim observation. */
export async function beginOrdinaryRankProgress(database: Knex, delivery: OrdinaryQueueDelivery, snapshot: OrdinaryIssueQueueSnapshot,
    now: () => number): Promise<OrdinaryRankProgress> {
    const existing = await loadOrdinaryRankProgress(database, snapshot, now());
    if (existing.waveId || !snapshot.settings.priorityLabels.length) return existing;
    const cohort = ordinaryCohortKey(snapshot);
    return database.transaction(async trx => {
        await trx(WAVES).insert({ repository: snapshot.repository, cohort: '', wave_id: '', last_activity: 0 }).onConflict('repository').ignore();
        const actual = await readOrdinaryIssueQueueSnapshot(trx, delivery, now());
        if (!actual || !sameOrdinaryIssueQueueSnapshot(snapshot, actual) || ordinaryCohortKey(actual) !== cohort) return { ranks: [] };
        const concurrent = await loadOrdinaryRankProgress(trx, snapshot, now());
        if (concurrent.waveId) return concurrent;
        const wave = await startWave(trx, snapshot.repository, cohort, now());
        return { waveId: wave.wave_id, ranks: [] };
    });
}

/** Persist only newly observed ranks, after their label baselines. A stale
 * delivery may not resurrect a superseded cohort or overwrite its progress. */
export async function saveOrdinaryRankProgress(database: Knex, delivery: OrdinaryQueueDelivery, snapshot: OrdinaryIssueQueueSnapshot,
    { delta, now }: { delta: OrdinaryRankProgress; now: () => number }): Promise<string | null> {
    if (!snapshot.settings.priorityLabels.length || !delta.waveId || delta.ranks.length > MAX_ORDINARY_RANK_DELTA) return null;
    const ranks = validRanks(snapshot, delta.ranks);
    const cohort = ordinaryCohortKey(snapshot);
    return database.transaction(async trx => {
        // Acquire the writer lock before checking the exact pending receipt set and label revision.
        await trx(WAVES).insert({ repository: snapshot.repository, cohort: '', wave_id: '', last_activity: 0 }).onConflict('repository').ignore();
        const actual = await readOrdinaryIssueQueueSnapshot(trx, delivery, now());
        if (!actual || !sameOrdinaryIssueQueueSnapshot(snapshot, actual) || ordinaryCohortKey(actual) !== cohort) return null;
        const time = now();
        const old = await trx<RankWave>(WAVES).where({ repository: snapshot.repository }).first();
        if (!eligibleWave(old, cohort, time) || old.wave_id !== delta.waveId) return null;
        await storeRanks(trx, old, ranks, time);
        return old.wave_id;
    });
}

export async function rankWaveCurrent(database: Knex, snapshot: OrdinaryIssueQueueSnapshot, waveId: string, now: number): Promise<boolean> {
    const row = await database<RankWave>(WAVES).where({ repository: snapshot.repository, wave_id: waveId }).first();
    return eligibleWave(row, ordinaryCohortKey(snapshot), now);
}

/** A successful claim invalidates the exact completed ordering, even if a
 * retry later recreates the same ready receipt cohort. O(1) inside the CAS. */
export async function consumeRankWave(database: Knex, snapshot: OrdinaryIssueQueueSnapshot | null): Promise<void> {
    if (snapshot?.settings.priorityLabels.length) await database(WAVES).where({ repository: snapshot.repository }).update({ cohort: '', wave_id: '' });
}
