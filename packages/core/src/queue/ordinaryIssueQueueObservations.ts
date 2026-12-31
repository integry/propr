import { createHash } from 'node:crypto';
import type { OrdinaryObservedIssue } from './ordinaryIssueQueueLabelObservations.js';
import type { OrdinaryIssueQueueSnapshot, OrdinaryWaitingIssue } from './ordinaryIssueQueueLedger.js';
import type { OrdinaryRankProgress, OrdinaryRankFence } from './ordinaryIssueQueueRankProgress.js';

/** Rank-only evidence never establishes dependency readiness. */
export type OrdinaryPeerVerdict = ({ state: 'ranked' | 'ready'; rank: number } | { state: 'withdrawal' | 'exempt' }
    | { state: 'held'; retryAt: number; rank?: number }) & { observation?: OrdinaryObservedIssue };
export type OrdinaryPeerObservation = OrdinaryPeerVerdict | { state: 'unevaluated' };

export const ORDINARY_OBSERVATION_COMPLETE_REUSE_MS = 10_000;
export const ORDINARY_TRANSIENT_OBSERVATION_MS = 30_000;
const ORDINARY_OBSERVATION_IDLE_MS = 5 * 60_000;
const MAX_WAVES = 32;

export interface OrdinaryObservationWave {
    readonly key: string;
    readonly scope: string;
    durableWaveId?: string;
    durableRevision?: number;
    generation: number;
    lastActivity: number;
    lastWallActivity: number;
    completedAt: number | null;
    entries: Map<string, OrdinaryPeerVerdict>;
    /** Freshness of transient readiness and the timestamp of durable writes. */
    observedAt: Map<string, number>;
    /** When this unchanged ordering fact first became known in the wave. */
    orderingObservedAt: Map<string, number>;
    /** Fresh reads not yet published with the durable label baseline. */
    dirty: Map<string, OrdinaryPeerVerdict>;
    scanning: Promise<void> | null;
}

export function distinctOrdinaryCandidates(snapshot: OrdinaryIssueQueueSnapshot): OrdinaryWaitingIssue[] {
    const candidates = new Map<string, OrdinaryWaitingIssue>();
    for (const candidate of snapshot.candidates) if (!candidates.has(candidate.dispatchId)) candidates.set(candidate.dispatchId, candidate);
    return [...candidates.values()];
}

export function ordinaryCohortKey(snapshot: OrdinaryIssueQueueSnapshot): string {
    return createHash('sha256').update(JSON.stringify([snapshot.repository, snapshot.settings, snapshot.labelRevision,
        snapshot.candidates.map(item => [item.jobId, item.dispatchId, item.issue, item.fifo, item.jobOrder])])).digest('hex');
}

function sameVerdict(left: OrdinaryPeerVerdict, right: OrdinaryPeerVerdict): boolean {
    if ('rank' in left && 'rank' in right && left.rank === right.rank
        && (left.state === 'ranked' || left.state === 'ready') && (right.state === 'ranked' || right.state === 'ready')) return true;
    if (left.state === 'ranked' && right.state === 'held' && (right.rank === undefined || right.rank === left.rank)) return true;
    return left.state === right.state && (left.state !== 'held' || (right.state === 'held' && left.rank === right.rank && right.retryAt >= left.retryAt));
}

/** Rank-only and ready evidence of the same rank establish the same ordering
 * fact. A new exclusion cannot borrow its earlier rank age; a still-live
 * hold extended without rank change remains the same negative proof. */
function sameOrderingFact(left: OrdinaryPeerVerdict, right: OrdinaryPeerVerdict, wallNow: number): boolean {
    if (left.state === 'ranked' || left.state === 'ready') {
        return (right.state === 'ranked' || right.state === 'ready') && left.rank === right.rank;
    }
    if (left.state === 'held') {
        return right.state === 'held' && left.rank === right.rank && left.retryAt > wallNow && right.retryAt >= left.retryAt;
    }
    return left.state === right.state;
}

function newWave(key: string, scope: string, now: number, wallNow: number): OrdinaryObservationWave {
    return { key, scope, generation: 0, lastActivity: now, lastWallActivity: wallNow, completedAt: null, entries: new Map(),
        observedAt: new Map(), orderingObservedAt: new Map(), dirty: new Map(), scanning: null };
}

/**
 * Lightweight process-local coordination of in-flight reads. Durable rank-only
 * facts survive eviction/restart; dependency readiness never relies on a
 * persistent cache, and the SQLite claim CAS remains authoritative.
 */
export class OrdinaryIssueQueueObservationCache {
    private readonly waves = new Map<string, OrdinaryObservationWave>();
    private readonly activeCohort = new Map<string, string>();
    constructor(private readonly clock = () => performance.now()) {}

    monotonicNow(): number { return this.clock(); }

    private trim<T>(map: Map<string, T>): void {
        while (map.size > MAX_WAVES) map.delete(map.keys().next().value!);
    }

    private reset(wave: OrdinaryObservationWave, now: number): void {
        wave.generation++;
        wave.lastActivity = now;
        wave.completedAt = null;
        wave.entries.clear();
        wave.observedAt.clear();
        wave.orderingObservedAt.clear();
        wave.dirty.clear();
    }

    get(snapshot: OrdinaryIssueQueueSnapshot, wallNow: number, progress?: OrdinaryRankProgress): { wave: OrdinaryObservationWave } {
        const scope = `${snapshot.observationScope ?? 'process'}:${snapshot.repository}`;
        const key = `${scope}:${ordinaryCohortKey(snapshot)}`;
        const previous = this.activeCohort.get(scope);
        if (previous && previous !== key) this.waves.delete(previous);
        this.activeCohort.delete(scope);
        this.activeCohort.set(scope, key);
        this.trim(this.activeCohort);
        const now = this.clock();
        const wave = this.waves.get(key) ?? newWave(key, scope, now, wallNow);
        this.waves.delete(key);
        this.waves.set(key, wave);
        this.trim(this.waves);
        this.refresh(wave, wallNow, now, progress);
        return { wave };
    }

    private refresh(wave: OrdinaryObservationWave, wallNow: number, now: number, progress?: OrdinaryRankProgress): void {
        // No absolute age or receipt-count cutoff: a continuously progressing
        // wave is entitled to finish. An inactive process or changed durable
        // wave must not revive stale dependency/state observations.
        const clockRollback = now < wave.lastActivity || wallNow < wave.lastWallActivity;
        if (clockRollback || now - wave.lastActivity > ORDINARY_OBSERVATION_IDLE_MS || (progress && wave.entries.size > 0 && (wave.durableWaveId !== progress.waveId || wave.durableRevision !== progress.revision))) {
            this.reset(wave, now);
        }
        if (progress) { wave.durableWaveId = progress.waveId; wave.durableRevision = progress.revision; }
        wave.lastActivity = now;
        wave.lastWallActivity = wallNow;
        for (const [id, verdict] of wave.entries) if (verdict.state === 'held' && verdict.retryAt <= wallNow) {
            wave.entries.delete(id);
            wave.observedAt.delete(id);
            wave.orderingObservedAt.delete(id);
            wave.dirty.delete(id);
            wave.completedAt = null;
            wave.generation++;
        }
        // A ready peer may become blocked, and an exempt body's scope may
        // change without a label edit. Age only those transient verdicts,
        // never the already proved rank coverage of a progressing cohort.
        for (const [id, verdict] of wave.entries) {
            if (now - (wave.observedAt.get(id) ?? now) <= ORDINARY_TRANSIENT_OBSERVATION_MS) continue;
            if (verdict.state === 'ready') wave.entries.set(id, { state: 'ranked', rank: verdict.rank });
            else if (verdict.state === 'exempt' || verdict.state === 'withdrawal') {
                wave.entries.delete(id);
                wave.observedAt.delete(id);
                wave.orderingObservedAt.delete(id);
            }
            else continue;
            wave.generation++;
            wave.completedAt = null;
        }
        this.hydrate(wave, wallNow, progress, clockRollback ? now : -Infinity);
    }

    private hydrate(wave: OrdinaryObservationWave, wallNow: number, progress: OrdinaryRankProgress | undefined, orderingAt: number): void {
        // These observations were loaded before the current live proof began.
        // They are only rank facts; an outranking candidate still needs its own
        // full readiness check, never a cached permission to launch.
        for (const item of progress?.ranks ?? []) if (!wave.entries.has(item.dispatchId)) {
            if (item.heldUntil !== undefined && item.heldUntil > wallNow) {
                wave.entries.set(item.dispatchId, { state: 'held', retryAt: item.heldUntil, ...(item.rank !== undefined ? { rank: item.rank } : {}) });
            } else if (item.rank !== undefined) wave.entries.set(item.dispatchId, { state: 'ranked', rank: item.rank });
            else continue;
            wave.observedAt.set(item.dispatchId, -Infinity);
            wave.orderingObservedAt.set(item.dispatchId, orderingAt);
        }
    }

    isCurrent(wave: OrdinaryObservationWave, generation: number): boolean {
        return this.activeCohort.get(wave.scope) === wave.key && this.waves.get(wave.key) === wave && wave.generation === generation;
    }

    private record(wave: OrdinaryObservationWave, dispatchId: string, verdict: OrdinaryPeerVerdict): void {
        const previous = wave.entries.get(dispatchId);
        if (previous && !sameVerdict(previous, verdict)) {
            // Invalidate a concurrent proof without discarding unrelated
            // observations. The durable label revision also fences any edit.
            wave.generation++;
            wave.completedAt = null;
        }
        wave.entries.set(dispatchId, verdict);
        wave.dirty.set(dispatchId, verdict);
        wave.lastActivity = this.clock();
        wave.observedAt.set(dispatchId, wave.lastActivity);
        if (!previous || !sameOrderingFact(previous, verdict, wave.lastWallActivity)) {
            wave.orderingObservedAt.set(dispatchId, wave.lastActivity);
        }
    }

    recordDirect(wave: OrdinaryObservationWave, dispatchId: string, verdict: OrdinaryPeerVerdict): void {
        this.record(wave, dispatchId, verdict);
    }

    recordPeer(wave: OrdinaryObservationWave, generation: number, dispatchId: string, verdict: OrdinaryPeerVerdict): void {
        if (!this.isCurrent(wave, generation)) return;
        const previous = wave.entries.get(dispatchId);
        // A rank-only read already in flight must not downgrade a concurrent
        // delivery's full readiness proof at the same observed priority. Keep
        // the proof's original age while recording the latest label baseline.
        if (previous?.state === 'ready' && verdict.state === 'ranked' && previous.rank === verdict.rank) {
            wave.entries.set(dispatchId, { ...previous, observation: verdict.observation ?? previous.observation });
            wave.dirty.set(dispatchId, verdict);
            wave.lastActivity = this.clock();
            return;
        }
        this.record(wave, dispatchId, verdict);
    }

    peersObservedBefore(wave: OrdinaryObservationWave, candidates: OrdinaryWaitingIssue[], currentId: string, startedAt: number): boolean {
        return startedAt <= this.clock() && candidates.every(item => item.dispatchId === currentId || (wave.entries.has(item.dispatchId)
            && (wave.orderingObservedAt.get(item.dispatchId) ?? Infinity) < startedAt));
    }

    /** Mark this decision's fresh bounded proof, not an expiry of observation progress. */
    markComplete(wave: OrdinaryObservationWave, candidates: OrdinaryWaitingIssue[]): boolean {
        if (!this.isCurrent(wave, wave.generation) || candidates.some(item => !wave.entries.has(item.dispatchId))) return false;
        wave.completedAt = this.clock();
        return true;
    }

    consume(wave: OrdinaryObservationWave): void {
        if (this.waves.get(wave.key) === wave) this.waves.delete(wave.key);
    }

    proofCurrent(wave: OrdinaryObservationWave, generation: number, wallNow: number, relevant?: ReadonlySet<string>): boolean {
        const now = this.clock();
        return this.isCurrent(wave, generation) && wave.completedAt !== null
            && now >= wave.completedAt && wallNow >= wave.lastWallActivity
            && now - wave.completedAt < ORDINARY_OBSERVATION_COMPLETE_REUSE_MS
            && [...wave.entries].every(([id, verdict]) => {
                if (relevant && !relevant.has(id)) return true;
                if (verdict.state === 'held') return verdict.retryAt > wallNow;
                if (verdict.state === 'exempt' || verdict.state === 'withdrawal') return now - (wave.observedAt.get(id) ?? -Infinity) < ORDINARY_TRANSIENT_OBSERVATION_MS;
                return true;
            });
    }

    /** Only acknowledge the exact fresh records published by this delivery. */
    persisted(wave: OrdinaryObservationWave, batch: readonly [string, OrdinaryPeerVerdict][], fence: OrdinaryRankFence): void {
        if ((wave.durableWaveId !== undefined && wave.durableWaveId !== fence.waveId)
            || (wave.durableRevision !== undefined && wave.durableRevision > fence.revision)) return;
        wave.durableWaveId = fence.waveId; wave.durableRevision = fence.revision;
        for (const [id, verdict] of batch) if (wave.dirty.get(id) === verdict) wave.dirty.delete(id);
    }
}

export const ordinaryIssueQueueObservationCache = new OrdinaryIssueQueueObservationCache();
