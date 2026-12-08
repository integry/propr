import { Redis, type RedisOptions } from 'ioredis';
import logger from '../../../utils/logger.js';
import type { MachinesApi } from './api.js';
import { deleteFlyMachine } from './capacity.js';
import type { FlyConfig } from './config.js';

/**
 * Login and probe Machines (`propr-login-*`) another ProPR process left behind.
 *
 * Each login or Agent Tank probe Machine is owned by the process that started
 * it, which destroys it on close. A control-plane deploy or crash in between
 * leaves it running its relay's backstop and holding a
 * `PROPR_FLY_MACHINES_MAX` slot nobody tracks. A Machine is reclaimed
 * (destroyed) when no live session in this process owns it and either
 * - it is past the deadline it was launched with (`propr_expires_at`), which
 *   no live session outlives, whichever process started it; or
 * - its owner stopped renewing its lease in Redis: every live session renews
 *   one, so a missing lease means the process that started it is gone. This
 *   reclaims a leftover within a minute of a restart instead of at its deadline.
 */

/** A live session renews its lease this often, and the lease lapses this long after the last renewal. */
export const FLY_LOGIN_LEASE = { ttlMs: 60_000, renewMs: 20_000 };
const LEASE_PREFIX = 'propr:fly-login-lease';

/** Where live sessions record that they are alive; injectable for tests and embedders. */
export interface FlyLoginLeaseStore {
    /** Creates or renews the lease of `key` for `ttlMs`. */
    hold(key: string, ttlMs: number): Promise<void>;
    release(key: string): Promise<void>;
    /** Whether each key has a live lease. Throws when that cannot be established. */
    held(keys: readonly string[]): Promise<boolean[]>;
}

function redisOptions(env: NodeJS.ProcessEnv): { url?: string; options: RedisOptions } | undefined {
    // Fail fast: a lease is an optimisation over the deadline, never a reason to stall a login.
    const options: RedisOptions = {
        connectTimeout: 3000, commandTimeout: 3000, maxRetriesPerRequest: 1, enableReadyCheck: false, retryStrategy: () => null,
    };
    if (env.REDIS_URL?.trim()) return { url: env.REDIS_URL.trim(), options };
    if (!env.REDIS_HOST?.trim()) return;
    return {
        options: {
            ...options, host: env.REDIS_HOST.trim(), port: Number.parseInt(env.REDIS_PORT || '6379', 10),
            ...(env.REDIS_USERNAME && { username: env.REDIS_USERNAME }), ...(env.REDIS_PASSWORD && { password: env.REDIS_PASSWORD }),
            ...((env.REDIS_TLS === 'true' || env.REDIS_TLS === '1') && { tls: { rejectUnauthorized: env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' } }),
        },
    };
}

/**
 * The instance's Redis, one short connection per operation (as for agent
 * capacity checks), so a renewal timer never holds a connection open. None
 * without a configured Redis: leftovers are then reclaimed at their deadline.
 */
export function redisFlyLoginLeaseStore(env: NodeJS.ProcessEnv = process.env): FlyLoginLeaseStore | undefined {
    const config = redisOptions(env);
    if (!config) return;
    const use = async <T>(operation: (client: Redis) => Promise<T>): Promise<T> => {
        const client = config.url ? new Redis(config.url, config.options) : new Redis(config.options);
        client.on('error', error => logger.debug({ error: error.message }, 'Fly login lease Redis unavailable'));
        try { return await operation(client); }
        finally { client.disconnect(); }
    };
    return {
        hold: (key, ttlMs) => use(async client => { await client.set(key, '1', 'PX', ttlMs); }),
        release: key => use(async client => { await client.del(key); }),
        held: keys => use(async client => keys.length ? (await client.mget(...keys)).map(value => value !== null) : []),
    };
}

let leaseStore: FlyLoginLeaseStore | null | undefined;
function leases(): FlyLoginLeaseStore | undefined {
    if (leaseStore === undefined) leaseStore = redisFlyLoginLeaseStore() ?? null;
    return leaseStore ?? undefined;
}

/** Test and embedding hook: the lease store to use; `null` for none, `undefined` restores the default. */
export function setFlyLoginLeaseStore(store: FlyLoginLeaseStore | null | undefined): void {
    leaseStore = store;
}

const leaseKey = (app: string, name: string) => `${LEASE_PREFIX}:${app}:${name}`;

/** Machine names of the login and probe sessions this process runs, per app. */
const owned = new Map<string, Set<string>>();

/**
 * Marks `name` as a live session of this process and keeps its lease renewed
 * until the returned function ends both. Call it before the Machine is
 * created, so no sweep ever finds it unowned.
 */
export function ownFlyLoginMachine(app: string, name: string): () => void {
    let names = owned.get(app);
    if (!names) owned.set(app, names = new Set());
    names.add(name);
    const key = leaseKey(app, name);
    const store = leases();
    const renew = () => {
        store?.hold(key, FLY_LOGIN_LEASE.ttlMs).catch(error => logger.debug({ app, name, err: error }, 'Could not renew a Fly login Machine lease'));
    };
    renew();
    const timer = store ? setInterval(renew, FLY_LOGIN_LEASE.renewMs) : undefined;
    timer?.unref();
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        clearInterval(timer);
        names.delete(name);
        if (!names.size) owned.delete(app);
        store?.release(key).catch(() => {});
    };
}

/** Per app: the sweep in progress, shared by concurrent callers. */
const sweeps = new Map<string, Promise<number>>();

/**
 * Destroys the `propr-login-*` Machines of `config.app` that no live session
 * owns (see the module comment). Returns how many it destroyed; never throws.
 */
export function reclaimLeftoverFlyLoginMachines(api: MachinesApi, config: Pick<FlyConfig, 'app' | 'bootTimeout'>,
    { prefix, legacyLifetimeMs }: { prefix: string; legacyLifetimeMs: number }): Promise<number> {
    const running = sweeps.get(config.app);
    if (running) return running;
    const sweep = (async () => {
        if (!api.list) return 0;
        const now = Date.now();
        const mine = owned.get(config.app) ?? new Set<string>();
        const candidates = (await api.list(prefix)).filter(machine => machine.name.startsWith(prefix) && machine.state !== 'destroyed' && machine.state !== 'destroying' && !mine.has(machine.name));
        if (!candidates.length) return 0;
        let leased: boolean[] | undefined;
        const store = leases();
        if (store) {
            try { leased = await store.held(candidates.map(machine => leaseKey(config.app, machine.name))); }
            catch (error) { logger.debug({ app: config.app, err: error }, 'Could not read Fly login Machine leases; reclaiming by deadline only'); }
        }
        let destroyed = 0;
        for (const [index, machine] of candidates.entries()) {
            // A Machine launched before deadlines were recorded lives at most as long as an interactive login.
            const expiresAt = machine.expiresAt ?? (machine.createdAt === undefined ? undefined : machine.createdAt + legacyLifetimeMs);
            const expired = expiresAt === undefined || now >= expiresAt;
            // A lease is written as the Machine is created; one that never had a lease (an older ProPR) gets a lease's time to show it.
            const ownerGone = leased !== undefined && !leased[index] && machine.createdAt !== undefined && now - machine.createdAt >= FLY_LOGIN_LEASE.ttlMs;
            if (!expired && !ownerGone) continue;
            if (mine.has(machine.name) || owned.get(config.app)?.has(machine.name)) continue;
            logger.warn({ app: config.app, machine: machine.id, name: machine.name, reason: expired ? 'expired' : 'owner-gone' },
                'Destroying a Fly login Machine no live login or usage probe owns');
            try {
                await deleteFlyMachine(api, machine.id, { app: config.app, name: machine.name });
                destroyed++;
            } catch (error) {
                logger.warn({ app: config.app, machine: machine.id, err: error }, 'Could not destroy a leftover Fly login Machine');
            }
        }
        return destroyed;
    })().catch(error => {
        logger.warn({ app: config.app, err: error }, 'Could not look for Fly login Machines left by an earlier process');
        return 0;
    }).finally(() => { if (sweeps.get(config.app) === sweep) sweeps.delete(config.app); });
    sweeps.set(config.app, sweep);
    return sweep;
}

/** Test seam. */
export function resetFlyLoginLeftovers(): void {
    owned.clear();
    sweeps.clear();
    leaseStore = undefined;
}
