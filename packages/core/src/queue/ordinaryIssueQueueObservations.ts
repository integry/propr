import { createHash } from 'node:crypto';
import type { OrdinaryObservedIssue } from './ordinaryIssueQueueLabelObservations.js';
import type { OrdinaryIssueQueueSnapshot, OrdinaryWaitingIssue } from './ordinaryIssueQueueLedger.js';

/** A peer not examined in the available cohort budget has no verdict at all. */
export type OrdinaryPeerVerdict = ({ state: 'ready'; rank: number } | { state: 'withdrawal' | 'exempt' } | { state: 'held'; retryAt: number })
    & { observation?: OrdinaryObservedIssue };
export type OrdinaryPeerObservation = OrdinaryPeerVerdict | { state: 'unevaluated' };

// Keep a worker's installation-scoped observations bounded. The limit is for
// independent receipts, not matrix siblings. Never truncate or silently use
// FIFO above it. A completed wave is consumed briefly; a long partial wave
// cannot become indefinite launch authority.
export const MAX_ORDINARY_PRIORITY_COHORT = 128;
export const ORDINARY_OBSERVATION_MAX_WAVE_MS = 90_000;
export const ORDINARY_OBSERVATION_COMPLETE_REUSE_MS = 10_000;
export const ORDINARY_OBSERVATION_BACKOFF_MS = 30_000;
const MAX_WAVES = 32;

export interface OrdinaryObservationWave {
    readonly key: string;
    readonly scope: string;
    generation: number;
    startedAt: number;
    completedAt: number | null;
    retryAt: number | null;
    entries: Map<string, OrdinaryPeerVerdict>;
    observedAt: Map<string, number>;
    scanning: Promise<void> | null;
}

export function distinctOrdinaryCandidates(snapshot: OrdinaryIssueQueueSnapshot): OrdinaryWaitingIssue[] {
    const candidates = new Map<string, OrdinaryWaitingIssue>();
    for (const candidate of snapshot.candidates) if (!candidates.has(candidate.dispatchId)) candidates.set(candidate.dispatchId, candidate);
    return [...candidates.values()];
}

function scopeKey(snapshot: OrdinaryIssueQueueSnapshot): string {
    // Exact repository, policy, canonical receipts and ordered job identities;
    // never reuse a previous cohort after a claim, a hold or a new reservation.
    return createHash('sha256').update(JSON.stringify([snapshot.observationScope, snapshot.repository, snapshot.settings, snapshot.labelRevision,
        snapshot.candidates.map(item => [item.jobId, item.dispatchId, item.issue, item.fifo, item.jobOrder])])).digest('hex');
}

function sameVerdict(left: OrdinaryPeerVerdict, right: OrdinaryPeerVerdict): boolean {
    return left.state === right.state && (left.state !== 'ready' || (right.state === 'ready' && left.rank === right.rank));
}

function newWave(key: string, scope: string, now: number): OrdinaryObservationWave {
    return { key, scope, generation: 0, startedAt: now, completedAt: null, retryAt: null, entries: new Map(), observedAt: new Map(), scanning: null };
}

/** Process-scoped, bounded, read-only coordination. No task/receipt authority
 * is stored here; database claim CAS remains authoritative across processes.
 * Restart discards observations and therefore cannot authorize a stale claim. */
export class OrdinaryIssueQueueObservationCache {
    private readonly waves = new Map<string, OrdinaryObservationWave>();
    private readonly activeCohort = new Map<string, string>();
    private readonly overfullWarnings = new Map<string, number>();
    constructor(private readonly clock = () => performance.now()) {}

    monotonicNow(): number { return this.clock(); }

    warnOverfull(repository: string): boolean {
        const now = this.clock();
        const prior = this.overfullWarnings.get(repository);
        if (prior !== undefined && prior > now) return false;
        this.overfullWarnings.delete(repository);
        this.overfullWarnings.set(repository, now + ORDINARY_OBSERVATION_BACKOFF_MS);
        this.trim(this.overfullWarnings);
        return true;
    }

    private trim<T>(map: Map<string, T>): void {
        while (map.size > MAX_WAVES) map.delete(map.keys().next().value!);
    }

    private reset(wave: OrdinaryObservationWave, now: number): void {
        wave.generation++;
        wave.startedAt = now;
        wave.completedAt = null;
        wave.entries.clear();
        wave.observedAt.clear();
    }

    private expired(wave: OrdinaryObservationWave, now: number): boolean {
        return now - wave.startedAt >= ORDINARY_OBSERVATION_MAX_WAVE_MS || (wave.completedAt !== null
            && now - wave.completedAt >= ORDINARY_OBSERVATION_COMPLETE_REUSE_MS);
    }

    get(snapshot: OrdinaryIssueQueueSnapshot, wallNow: number): { wave: OrdinaryObservationWave; waitingMs: number; expiredIncomplete: boolean } {
        const key = scopeKey(snapshot);
        const scope = `${snapshot.observationScope ?? 'process'}:${snapshot.repository}`;
        const previous = this.activeCohort.get(scope);
        if (previous && previous !== key) this.waves.delete(previous);
        this.activeCohort.delete(scope);
        this.activeCohort.set(scope, key);
        this.trim(this.activeCohort);
        const now = this.clock();
        const wave = this.waves.get(key) ?? newWave(key, scope, now);
        this.waves.delete(key);
        this.waves.set(key, wave);
        this.trim(this.waves);
        if (wave.retryAt !== null) {
            if (wave.retryAt > now) return { wave, waitingMs: wave.retryAt - now, expiredIncomplete: false };
            wave.retryAt = null;
            this.reset(wave, now);
        }
        if (this.expired(wave, now)) {
            const incomplete = wave.completedAt === null;
            this.reset(wave, now);
            if (incomplete) {
                wave.retryAt = now + ORDINARY_OBSERVATION_BACKOFF_MS;
                return { wave, waitingMs: ORDINARY_OBSERVATION_BACKOFF_MS, expiredIncomplete: true };
            }
        }
        // A genuine held peer's retry window is not a permanent skip. Refresh
        // that observation before deciding a new winner after its expiry.
        for (const [id, verdict] of wave.entries) if (verdict.state === 'held' && verdict.retryAt <= wallNow) {
            wave.entries.delete(id);
            wave.observedAt.delete(id);
            wave.completedAt = null;
            wave.generation++;
        }
        return { wave, waitingMs: 0, expiredIncomplete: false };
    }

    isCurrent(wave: OrdinaryObservationWave, generation: number): boolean {
        return this.activeCohort.get(wave.scope) === wave.key && this.waves.get(wave.key) === wave && wave.generation === generation && wave.retryAt === null && !this.expired(wave, this.clock());
    }

    recordDirect(wave: OrdinaryObservationWave, dispatchId: string, verdict: OrdinaryPeerVerdict): void {
        const previous = wave.entries.get(dispatchId);
        // An actual current read observes a live rank/state change. Do not mix
        // it with a completed or partial scan made against older observations.
        if (previous && !sameVerdict(previous, verdict)) this.reset(wave, this.clock());
        wave.entries.set(dispatchId, verdict);
        // Refreshing an unchanged verdict does not invalidate the earlier
        // completed observation. A real rank/state change resets the wave.
        if (!wave.observedAt.has(dispatchId)) wave.observedAt.set(dispatchId, this.clock());
    }

    recordPeer(wave: OrdinaryObservationWave, generation: number, dispatchId: string, verdict: OrdinaryPeerVerdict): void {
        if (this.isCurrent(wave, generation) && !wave.entries.has(dispatchId)) {
            wave.entries.set(dispatchId, verdict);
            wave.observedAt.set(dispatchId, this.clock());
        }
    }

    /** A current full proof begun after every peer observation already is
     * the live winner recheck; do not require a second long duplicate read. */
    peersObservedBefore(wave: OrdinaryObservationWave, candidates: OrdinaryWaitingIssue[], currentId: string, startedAt: number): boolean {
        return candidates.every(item => item.dispatchId === currentId || (wave.entries.has(item.dispatchId)
            && (wave.observedAt.get(item.dispatchId) ?? Infinity) < startedAt));
    }

    markComplete(wave: OrdinaryObservationWave, candidates: OrdinaryWaitingIssue[]): boolean {
        if (!this.isCurrent(wave, wave.generation) || candidates.some(item => !wave.entries.has(item.dispatchId))) return false;
        wave.completedAt ??= this.clock();
        return true;
    }

    /** A claim consumes its wave even if the same receipt is later requeued. */
    consume(wave: OrdinaryObservationWave): void {
        // A successful exact claim invalidates every observation of this
        // cohort, including a concurrent refresh that started before the claim.
        this.waves.delete(wave.key);
    }

    proofCurrent(wave: OrdinaryObservationWave, generation: number, wallNow: number): boolean {
        return this.isCurrent(wave, generation) && wave.completedAt !== null && [...wave.entries.values()]
            .every(verdict => verdict.state !== 'held' || verdict.retryAt > wallNow);
    }
}

export const ordinaryIssueQueueObservationCache = new OrdinaryIssueQueueObservationCache();
