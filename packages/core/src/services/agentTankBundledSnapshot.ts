/**
 * The bundled Agent Tank cache, entry by entry. Without a Docker daemon each
 * remote runtime (Sprites, Fly Machines) is probed on its own schedule, so one
 * refresh may measure some accounts and not others: an account whose runtime
 * started no probe (interval, capacity, idle drain) or whose probe failed keeps
 * its previous entry, with the time it was actually measured.
 */

import type { AgentStatusResponse } from './agentTankTypes.js';

/**
 * One Agent Tank run: the per-provider snapshots plus which configured account
 * each one actually describes.
 */
export interface BundledRunResult {
    agents: Record<string, AgentStatusResponse>;
    /**
     * Provider key -> the alias of the enabled agent whose credentials were
     * mounted for that provider. Agent Tank knows only providers, so this is the
     * ONLY record of which configured account the numbers belong to: the
     * generated id is the provider key, so two accounts of the same provider are
     * indistinguishable from the snapshot itself.
     */
    aliases: Record<string, string>;
}

export interface CachedSnapshot extends BundledRunResult {
    /** When the oldest entry was measured: the snapshot is only as fresh as that. */
    capturedAt: number;
    /** Provider key -> when that entry was measured. */
    providerCapturedAt: Record<string, number>;
}

/** Entries kept from the previous snapshot, with the time each was originally measured. */
export interface RetainedEntries extends BundledRunResult {
    capturedAt: Record<string, number>;
}

export interface MeasurementProblem {
    reason: string;
    /** A probe can fail before Agent Tank receives any answer from the provider. */
    scope: 'provider' | 'probe';
}

/**
 * A run's measurements, plus the entries it kept for accounts it did not measure.
 * `measuredAt` (provider -> time) records when each measurement was taken when
 * the run probed runtimes one after another; a provider without one was
 * measured when the run finished.
 */
export type MeasuredRun = BundledRunResult & {
    retained?: RetainedEntries;
    measuredAt?: Record<string, number>;
    /** Provider -> why the run could not measure that account (its runtime skipped or failed). */
    unmeasured?: Record<string, MeasurementProblem>;
};

/** When `provider`'s entry in `snapshot` was measured. */
export function entryCapturedAt(snapshot: CachedSnapshot, provider: string): number {
    return snapshot.providerCapturedAt[provider] ?? snapshot.capturedAt;
}

/**
 * Keep the cached entry of each account (provider -> alias) the run did not
 * measure, as long as it still belongs to the same configured account and was
 * measured within `maxAgeMs`: an account that has gone unmeasured for longer is
 * dropped rather than carried forward indefinitely.
 */
export function retainCachedEntries(
    cached: CachedSnapshot | undefined, retained: Record<string, string>, maxAgeMs: number, now: number,
): RetainedEntries {
    const kept: RetainedEntries = { agents: {}, aliases: {}, capturedAt: {} };
    if (!cached) return kept;
    for (const [provider, alias] of Object.entries(retained)) {
        const status = cached.agents[provider];
        if (!status || cached.aliases[provider] !== alias) continue;
        if (now - entryCapturedAt(cached, provider) > maxAgeMs) continue;
        kept.agents[provider] = status;
        kept.aliases[provider] = alias;
        kept.capturedAt[provider] = entryCapturedAt(cached, provider);
    }
    return kept;
}

/** Merge a run's measurements with the entries it kept, each with its own measurement time. */
export function toCachedSnapshot(result: MeasuredRun, now: number): CachedSnapshot {
    const retained = result.retained ?? { agents: {}, aliases: {}, capturedAt: {} };
    const providerCapturedAt: Record<string, number> = { ...retained.capturedAt };
    for (const provider of Object.keys(result.agents)) providerCapturedAt[provider] = result.measuredAt?.[provider] ?? now;
    const agents = { ...retained.agents, ...result.agents };
    const aliases = { ...retained.aliases, ...result.aliases };
    const times = Object.keys(agents).map(provider => providerCapturedAt[provider] ?? now);
    return { agents, aliases, providerCapturedAt, capturedAt: times.length ? Math.min(...times) : now };
}

/**
 * The entries measured within `maxAgeMs`: the snapshot itself when all are, so
 * readers can tell an unchanged one; undefined when none are (or there is no snapshot).
 */
export function freshEntries(snapshot: CachedSnapshot | undefined, maxAgeMs: number, now: number): Record<string, AgentStatusResponse> | undefined {
    if (!snapshot) return undefined;
    const providers = Object.keys(snapshot.agents);
    if (providers.length === 0) return now - snapshot.capturedAt <= maxAgeMs ? snapshot.agents : undefined;
    const fresh = providers.filter(provider => now - entryCapturedAt(snapshot, provider) <= maxAgeMs);
    if (fresh.length === 0) return undefined;
    if (fresh.length === providers.length) return snapshot.agents;
    return Object.fromEntries(fresh.map(provider => [provider, snapshot.agents[provider]]));
}
