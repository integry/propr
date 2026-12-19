/**
 * Provider prices for runners: where a provider publishes prices through an
 * API, a price source turns the runner's machine size and region into a
 * {@link ComputeRate}. Prices are cached in memory and in Redis (shared by
 * every process) and refreshed daily; a failed refresh keeps the last price.
 *
 * A source that does not know the size (or the provider has no price for it)
 * returns null, and the run's cost then falls to the rate table or stays
 * unknown: a price is never guessed.
 *
 * Runner provider plugins implement a source through their price handler and
 * register it with {@link registerComputePriceSource} under their runtime kind.
 *
 * The built-in runners register none, because their providers expose no price
 * through an API (checked December 2026):
 * - Fly Machines: the Machines REST API (api.machines.dev) has no price or
 *   billing endpoint; machine size presets are built into flyctl, and prices
 *   are published only on fly.io/docs/about/pricing (per second while a Machine
 *   runs, quoted for `iad`, other regions vary).
 * - Sprites: the Sprites API (api.sprites.dev) has no price or billing
 *   endpoint; per CPU-hour and per GB-hour rates are published only on
 *   sprites.dev, billed while a Sprite is active.
 * Both fall back to an operator-set rate: a runner `rate`, or their kind's
 * entry in `PROPR_COMPUTE_RATES`.
 */

import type { AgentRunnerDefinition } from '@propr/shared';
import logger from '../../utils/logger.js';
import type { ComputeRate } from './computeUsage.js';

/** The machine a runner runs on, as its provider prices it. */
export interface ComputeMachine {
    /** Provider size name, e.g. `shared-cpu-2x`. */
    size: string;
    /** Provider region; absent where the provider has one price everywhere. */
    region?: string;
    /** Which provider prices it, where one runtime kind spans several (a runner provider plugin's `<plugin>/<provider>`). */
    provider?: string;
}

export interface ComputePriceSource {
    /** The runtime kind whose runners this source prices. */
    kind: string;
    /** The runner's machine size and region, from its settings; null when it has none to price. */
    machineOf(runner: Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings'>): ComputeMachine | null;
    /** The provider's price for `machine`; null when the provider has none for it (unknown size or region). Throws when it cannot be read. */
    fetchRate(machine: ComputeMachine, signal?: AbortSignal): Promise<ComputeRate | null>;
}

/** Where cached prices are shared between processes. */
export interface ComputePriceStore {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

/** A price is refreshed once it is this old. */
export const COMPUTE_PRICE_REFRESH_MS = 24 * 60 * 60 * 1000;
/** Kept in Redis a little longer than the refresh interval, so a failed refresh still finds the last price. */
const STORE_TTL_SECONDS = 7 * 24 * 60 * 60;
const STORE_PREFIX = 'compute-price:v1:';

interface CachedPrice { rate: ComputeRate | null; fetchedAt: number }

const sources = new Map<string, ComputePriceSource>();

/** Register (or replace) the price source of runtime kind `source.kind`. */
export function registerComputePriceSource(source: ComputePriceSource): void {
    sources.set(source.kind.toLowerCase(), source);
}

/** Remove the price source of `kind` (a plugin unloaded). */
export function unregisterComputePriceSource(kind: string): void {
    sources.delete(kind.toLowerCase());
}

export function computePriceSourceFor(kind: string): ComputePriceSource | undefined {
    return sources.get(kind.toLowerCase());
}

const cacheKey = (kind: string, machine: ComputeMachine) => `${kind.toLowerCase()}:${machine.provider ? `${machine.provider.toLowerCase()}:` : ''}${machine.size.toLowerCase()}:${(machine.region ?? '').toLowerCase()}`;

function parseCached(raw: string | null): CachedPrice | undefined {
    if (!raw) return undefined;
    try {
        const parsed = JSON.parse(raw) as CachedPrice;
        if (typeof parsed?.fetchedAt !== 'number' || (parsed.rate !== null && typeof parsed.rate !== 'object')) return undefined;
        return parsed;
    } catch {
        return undefined;
    }
}

/**
 * Cached provider prices: memory first, then the shared store, then the
 * source. A price older than {@link COMPUTE_PRICE_REFRESH_MS} is fetched again;
 * when that fails the last price is kept.
 */
export class ComputePriceCache {
    private readonly memory = new Map<string, CachedPrice>();
    private readonly known = new Map<string, { source: ComputePriceSource; machine: ComputeMachine }>();
    private readonly inflight = new Map<string, Promise<ComputeRate | null>>();
    private timer: NodeJS.Timeout | undefined;

    constructor(private readonly options: { store?: ComputePriceStore | null; now?: () => number; refreshMs?: number } = {}) {}

    private now(): number { return (this.options.now ?? Date.now)(); }
    private get refreshMs(): number { return this.options.refreshMs ?? COMPUTE_PRICE_REFRESH_MS; }

    /** The provider's rate for `machine`, from the cache while fresh. */
    async rate(source: ComputePriceSource, machine: ComputeMachine): Promise<ComputeRate | null> {
        const key = cacheKey(source.kind, machine);
        this.known.set(key, { source, machine });
        let cached = this.memory.get(key);
        if (!cached || this.isStale(cached)) {
            const stored = await this.readStore(key);
            if (stored && (!cached || stored.fetchedAt > cached.fetchedAt)) {
                cached = stored;
                this.memory.set(key, stored);
            }
        }
        if (cached && !this.isStale(cached)) return cached.rate;
        return this.refresh(key, cached);
    }

    /** Fetch every price used so far again (the daily refresh). */
    async refreshAll(): Promise<void> {
        await Promise.all([...this.known.keys()].map(key => this.refresh(key, this.memory.get(key))));
    }

    /** Refresh every known price daily until {@link stop}; the timer does not keep the process alive. */
    startDailyRefresh(): void {
        if (this.timer) return;
        this.timer = setInterval(() => { void this.refreshAll(); }, this.refreshMs);
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    private isStale(cached: CachedPrice): boolean {
        return this.now() - cached.fetchedAt >= this.refreshMs;
    }

    private refresh(key: string, previous: CachedPrice | undefined): Promise<ComputeRate | null> {
        const running = this.inflight.get(key);
        if (running) return running;
        const entry = this.known.get(key);
        if (!entry) return Promise.resolve(previous?.rate ?? null);
        const work = (async () => {
            try {
                const rate = await entry.source.fetchRate(entry.machine);
                const fresh: CachedPrice = { rate: rate && Object.keys(rate).length ? rate : null, fetchedAt: this.now() };
                this.memory.set(key, fresh);
                await this.writeStore(key, fresh);
                return fresh.rate;
            } catch (error) {
                logger.warn({ kind: entry.source.kind, machine: entry.machine, error: (error as Error).message },
                    previous ? 'Could not refresh the provider compute price; keeping the last one' : 'Could not read the provider compute price');
                return previous?.rate ?? null;
            } finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, work);
        return work;
    }

    private async readStore(key: string): Promise<CachedPrice | undefined> {
        const store = this.options.store;
        if (!store) return undefined;
        try { return parseCached(await store.get(STORE_PREFIX + key)); }
        catch (error) {
            logger.debug({ key, error: (error as Error).message }, 'Compute price store unavailable');
            return undefined;
        }
    }

    private async writeStore(key: string, value: CachedPrice): Promise<void> {
        const store = this.options.store;
        if (!store) return;
        try { await store.set(STORE_PREFIX + key, JSON.stringify(value), STORE_TTL_SECONDS); }
        catch (error) { logger.debug({ key, error: (error as Error).message }, 'Could not store the compute price'); }
    }
}

/** The Redis store of the worker's Redis (`REDIS_HOST`/`REDIS_PORT`), connected on first use. */
function redisPriceStore(): ComputePriceStore {
    let client: Promise<import('ioredis').Redis> | undefined;
    const connect = () => client ??= import('ioredis').then(({ Redis }) => {
        const redis = new Redis({
            host: process.env.REDIS_HOST || '127.0.0.1', port: parseInt(process.env.REDIS_PORT || '6379', 10),
            maxRetriesPerRequest: 1, enableReadyCheck: false, lazyConnect: false,
        });
        redis.on('error', () => undefined);
        return redis;
    });
    return {
        get: async key => (await connect()).get(key),
        set: async (key, value, ttlSeconds) => { await (await connect()).setex(key, ttlSeconds, value); },
    };
}

let sharedCache: ComputePriceCache | undefined;

/** The process-wide price cache (memory and Redis), refreshing daily once used. */
export function computePriceCache(): ComputePriceCache {
    if (!sharedCache) {
        sharedCache = new ComputePriceCache({ store: process.env.NODE_ENV === 'test' ? null : redisPriceStore() });
        sharedCache.startDailyRefresh();
    }
    return sharedCache;
}

/**
 * The provider price for runner `runner`: null when its kind has no price
 * source, it has no machine to price, or the provider has no price for it.
 * Never throws.
 */
export async function providerComputeRate(
    runner: Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings'>,
    cache: ComputePriceCache = computePriceCache(),
): Promise<ComputeRate | null> {
    const source = computePriceSourceFor(runner.kind);
    if (!source) return null;
    try {
        const machine = source.machineOf(runner);
        return machine ? await cache.rate(source, machine) : null;
    } catch (error) {
        logger.warn({ runner: runner.id, error: (error as Error).message }, 'Could not price the runner from its provider');
        return null;
    }
}
