/**
 * Provider resources that occupy a runner's capacity without an admission
 * holder: Fly build Machines and Machines kept past their run (for credential
 * or workspace recovery, or a create whose outcome is unknown). They live in
 * the runner's usage set beside the admission ledger
 * (`agentAdmissionRunnerUsageKey`), so the admission acquire of every worker
 * counts them against the runner limit together with the runner's holders.
 *
 * Each entry is scored by a lease deadline its owning process renews. An
 * expired entry (its owner stopped) still counts: losing the owner proves
 * nothing about the resource. Another worker adopts it (`reconcile`), renews
 * it, and removes it only once the provider confirms the resource gone.
 *
 * Each entry records (`agentAdmissionRunnerUsageOwnersKey`) the provider scope
 * its resource lives in and a fencing token of its current owner. Only a worker
 * serving the same scope adopts it, since absence elsewhere proves nothing.
 * Adoption replaces the token: the previous owner's renewal, removal and
 * pre-create confirmation (`AgentRunnerUsageRelease.confirm`) then fail, so a
 * stalled owner cannot resume and create a resource its entry no longer counts.
 */
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import logger from '../utils/logger.js';
import { agentAdmissionKeys, agentAdmissionRunnerUsageKey, agentAdmissionRunnerUsageOwnersKey } from './agentRunAdmissionLedger.js';

/** The Redis calls the usage set needs. */
export interface AgentRunnerUsageRedis {
    eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * KEYS: holders hash, usage set, owners hash. ARGV: op (take | renew | claim |
 * expired | remove | count), member, lease ms, force ('1': never waits), limit
 * ('' = unlimited), runner id, owner token, provider scope.
 * `take` admits a new entry only while the runner's holders (those not charged
 * under a parent on the same runner) plus all its entries, expired or not, are
 * under the limit, and records the entry's scope and owner token. `renew`
 * extends the entry only while the token is still its owner's; `remove` deletes
 * it only for its owner. `claim` adopts an expired entry of the same scope
 * (replacing its token, renewing it) and fails while it is live or bound to
 * another scope; `expired` lists the entries past their lease.
 */
const USAGE_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local op, member, token, scope = ARGV[1], ARGV[2], ARGV[7], ARGV[8]
if op == 'count' then return redis.call('ZCARD', KEYS[2]) end
if op == 'expired' then return redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now) end
if op == 'renew' or op == 'remove' or op == 'claim' then
  local raw = redis.call('HGET', KEYS[3], member)
  if not raw then return 0 end
  local owner = cjson.decode(raw)
  if op == 'claim' then
    local score = redis.call('ZSCORE', KEYS[2], member)
    if not score or tonumber(score) > now or owner.scope ~= scope then return 0 end
    redis.call('HSET', KEYS[3], member, cjson.encode({ scope = owner.scope, token = token }))
  elseif owner.token ~= token then return 0
  elseif op == 'remove' then
    redis.call('ZREM', KEYS[2], member)
    redis.call('HDEL', KEYS[3], member)
    return 1
  end
  redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), member)
  return 1
end
if op ~= 'take' then return redis.error_reply('unknown usage op') end
if ARGV[4] ~= '1' and not redis.call('ZSCORE', KEYS[2], member) then
  local limit = tonumber(ARGV[5] or '')
  if limit then
    local used = redis.call('ZCARD', KEYS[2])
    local all = redis.call('HGETALL', KEYS[1])
    for i=1,#all,2 do
      local r = cjson.decode(all[i+1])
      if r.runner == ARGV[6] and not r.runnerShared then used = used + 1 end
    end
    if used >= limit then return 0 end
  end
end
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), member)
redis.call('HSET', KEYS[3], member, cjson.encode({ scope = scope, token = token }))
return 1`;

export interface AgentRunnerUsageOptions {
    instance: string;
    runner: string;
    /** The runner's effective limit now (undefined: unlimited), read before every wait attempt. */
    limit: () => number | undefined | Promise<number | undefined>;
    /**
     * The provider scope this worker serves now (the Fly app): new entries are bound to it unless a take names its
     * own, and only entries bound to it are adopted. Absent: one unnamed scope.
     */
    scope?: () => string;
    client?: AgentRunnerUsageRedis & { disconnect?(): void };
    leaseMs?: number;
    pollMs?: number;
}

export interface AgentRunnerUsageTake {
    /** A forced entry never waits: the resource exists already, or is charged under a holder of the same run. */
    force?: boolean;
    /**
     * Refuse at once (`AgentRunnerAtLimitError`) instead of waiting while the runner is at its limit: a nested
     * execution whose parent holds a slot of the same runner could otherwise wait on its own parent forever.
     */
    refuse?: boolean;
    /** The provider scope the resource lives in (the Fly app it is created in); defaults to `options.scope`. */
    scope?: string;
    signal?: AbortSignal;
}

/** A usage entry's release (idempotent; it removes the entry while this worker still owns it). */
export interface AgentRunnerUsageRelease {
    (): void;
    /**
     * Confirms this worker still owns the entry and renews its lease; throws `AgentRunnerUsageLostError` once
     * another worker adopted it (this one stalled past its lease) or it was removed. Awaited immediately before a
     * provider create request, so a stalled owner never creates a resource its entry no longer counts.
     */
    confirm(): Promise<void>;
}

/** A refusing take (`AgentRunnerUsageTake.refuse`) found the runner at its limit. */
export class AgentRunnerAtLimitError extends Error {
    constructor(readonly runner: string, readonly limit: number) {
        super(`Agent runner ${runner} is at its limit of ${limit}; a nested execution is refused rather than waiting on its parent's capacity`);
        this.name = 'AgentRunnerAtLimitError';
    }
}

/** This worker no longer owns a usage entry: another worker adopted it after its lease expired, or it was removed. */
export class AgentRunnerUsageLostError extends Error {
    constructor(readonly runner: string, readonly member: string) {
        super(`Agent runner ${runner} usage entry ${member} is no longer held by this worker (its lease expired and another worker took it over); no resource is created under it`);
        this.name = 'AgentRunnerUsageLostError';
    }
}

/**
 * Whether the resource an expired entry names is gone, as the provider confirms it. `adoptedAt` is when this
 * worker adopted the entry, for providers whose lookups may miss a create still in flight; `scope` is the provider
 * scope the entry is bound to, which the check must look in. Throwing (a failed lookup, or a scope this worker
 * cannot check) is not evidence of absence: the entry stays counted and is checked again.
 */
export type AgentRunnerUsageGone = (member: string, adoptedAt: number, scope: string) => Promise<boolean>;

function createUsageClient(): Redis {
    const client = new Redis({
        host: process.env.REDIS_HOST || 'redis', port: Number(process.env.REDIS_PORT || 6379),
        connectTimeout: 5000, commandTimeout: 5000, maxRetriesPerRequest: 1, lazyConnect: true,
    });
    client.on('error', error => logger.warn({ error: error.message }, 'Agent runner usage Redis unavailable'));
    return client;
}

export class AgentRunnerUsage {
    private readonly keys: [string, string, string];
    private ownedClient?: Redis;
    private readonly leaseMs: number;
    private readonly pollMs: number;
    /** Entries this worker took, by member: the owner token and renewal timer of the current take. */
    private readonly renewals = new Map<string, { token: string; timer: NodeJS.Timeout }>();
    /** Expired entries of stopped owners this worker took over: renewed here until the provider confirms them gone. */
    private readonly adopted = new Map<string, { at: number; scope: string; token: string; timer: NodeJS.Timeout }>();
    private confirmGone?: AgentRunnerUsageGone;
    private reconcileTimer?: NodeJS.Timeout;
    private reconciling?: Promise<void>;

    constructor(private readonly options: AgentRunnerUsageOptions) {
        this.keys = [agentAdmissionKeys(options.instance)[0], agentAdmissionRunnerUsageKey(options.instance, options.runner),
            agentAdmissionRunnerUsageOwnersKey(options.instance, options.runner)];
        this.leaseMs = options.leaseMs ?? 60_000;
        this.pollMs = options.pollMs ?? 1000;
    }

    private get client(): AgentRunnerUsageRedis {
        return this.options.client ?? (this.ownedClient ??= createUsageClient());
    }

    private get renewEveryMs() { return Math.max(1000, Math.floor(this.leaseMs / 3)); }

    private call(op: string, member: string, { force = false, limit, token = '', scope = '' }: { force?: boolean; limit?: number; token?: string; scope?: string } = {}) {
        return this.client.eval(USAGE_SCRIPT, 3, ...this.keys, op, member, String(this.leaseMs), force ? '1' : '0', limit === undefined ? '' : String(limit),
            this.options.runner, token, scope);
    }

    /** Live entries: the provider-side usage counted beside the runner's holders. */
    async count(): Promise<number> {
        return Number(await this.call('count', ''));
    }

    /**
     * Records `member` against the runner's capacity, waiting (unless forced)
     * until the runner is under its limit, and renews it until the returned
     * release is called. The release is idempotent; it removes the entry while
     * this worker still owns it. An entry is recorded even while the runner is
     * unlimited: a limit set later must still count it.
     */
    async take(member: string, { force = false, refuse = false, scope = this.options.scope?.() ?? '', signal }: AgentRunnerUsageTake = {}): Promise<AgentRunnerUsageRelease> {
        const token = randomUUID();
        let waiting = false;
        while (true) {
            signal?.throwIfAborted();
            const limit = force ? undefined : await this.options.limit();
            if (await this.call('take', member, { force, limit, token, scope }) === 1) break;
            if (refuse) throw new AgentRunnerAtLimitError(this.options.runner, limit!);
            if (!waiting) {
                waiting = true;
                logger.info({ runner: this.options.runner, member }, 'Runner at its limit; waiting for capacity');
            }
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, this.pollMs);
                const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        }
        clearInterval(this.renewals.get(member)?.timer);
        let lost = false;
        const stop = () => {
            const own = this.renewals.get(member);
            if (own?.token === token) { clearInterval(own.timer); this.renewals.delete(member); }
        };
        /** Renews the entry while `token` still owns it; once it does not, renewal stops for good. */
        const renew = async () => {
            if (lost) return false;
            if (await this.call('renew', member, { token }) === 1) return true;
            if (!lost) {
                lost = true;
                stop();
                logger.warn({ runner: this.options.runner, member }, 'Runner usage entry is no longer held by this worker (taken over after its lease expired, or removed); no longer renewing it');
            }
            return false;
        };
        const timer = setInterval(() => {
            void renew().catch(error => logger.warn({ runner: this.options.runner, member, error: String(error) }, 'Could not renew a runner usage entry'));
        }, this.renewEveryMs);
        timer.unref();
        this.renewals.set(member, { token, timer });
        // This worker owns the entry again (an adoption of it by this same worker ends here).
        const adopted = this.adopted.get(member);
        if (adopted) { clearInterval(adopted.timer); this.adopted.delete(member); }
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            stop();
            if (lost) return;
            void this.call('remove', member, { token }).catch(error => logger.warn({ runner: this.options.runner, member, error: String(error) }, 'Could not remove a runner usage entry; it expires with its lease'));
        };
        return Object.assign(release, {
            confirm: async () => {
                if (released || !await renew()) throw new AgentRunnerUsageLostError(this.options.runner, member);
            },
        });
    }

    /**
     * Takes over the entries of stopped owners: `confirmGone` asks the provider whether an entry's resource is
     * gone. Reconciles now and then every `intervalMs` (default a third of the lease) until `close`.
     */
    reconcileWith(confirmGone: AgentRunnerUsageGone, intervalMs = this.renewEveryMs): void {
        this.confirmGone = confirmGone;
        clearInterval(this.reconcileTimer);
        const run = () => { void this.reconcile().catch(error => logger.warn({ runner: this.options.runner, error: String(error) }, 'Could not reconcile runner usage entries')); };
        this.reconcileTimer = setInterval(run, intervalMs);
        this.reconcileTimer.unref();
        run();
    }

    /**
     * Adopts every expired entry this worker does not own (the owner stopped renewing it) that is bound to the
     * scope this worker serves now, and renews it here, then removes each adopted entry the provider confirms gone.
     * An entry stays counted until then, however long its owner is gone; a failed check keeps it. An entry of
     * another scope is never adopted, and one adopted under a scope this worker no longer serves is let go (it
     * expires again for a worker of its scope). Concurrent calls share one pass.
     */
    reconcile(): Promise<void> {
        const confirmGone = this.confirmGone;
        if (!confirmGone) return Promise.resolve();
        return this.reconciling ??= (async () => {
            let scope: string;
            try { scope = this.options.scope?.() ?? ''; }
            catch (error) {
                // No scope configured (the provider is not set up here): nothing can be checked, so nothing is adopted,
                // and entries adopted earlier are let go for a worker that can check them.
                logger.debug({ runner: this.options.runner, error: String(error) }, 'No provider scope to reconcile runner usage entries in');
                for (const { timer } of this.adopted.values()) clearInterval(timer);
                this.adopted.clear();
                return;
            }
            const expired = await this.call('expired', '') as string[];
            for (const member of expired) {
                // Our own entry whose renewal lapsed (Redis was unreachable): its renewal extends it.
                if (this.renewals.has(member) || this.adopted.has(member)) continue;
                const token = randomUUID();
                if (await this.call('claim', member, { token, scope }) !== 1) continue;
                logger.warn({ runner: this.options.runner, member, scope }, 'Runner usage entry of a stopped worker adopted; it counts until the provider confirms it gone');
                this.adopt(member, scope, token);
            }
            for (const [member, entry] of [...this.adopted]) {
                if (entry.scope !== scope) {
                    clearInterval(entry.timer);
                    this.adopted.delete(member);
                    logger.warn({ runner: this.options.runner, member, scope: entry.scope }, 'Adopted runner usage entry belongs to a provider scope this worker no longer serves; left for a worker of that scope');
                    continue;
                }
                let gone = false;
                try { gone = await confirmGone(member, entry.at, entry.scope); }
                catch (error) { logger.debug({ runner: this.options.runner, member, error: String(error) }, 'Could not check an adopted runner usage entry; it stays counted'); }
                if (!gone || this.adopted.get(member) !== entry) continue;
                clearInterval(entry.timer);
                this.adopted.delete(member);
                if (await this.call('remove', member, { token: entry.token }) === 1)
                    logger.info({ runner: this.options.runner, member }, 'Adopted runner usage entry is gone at the provider; capacity freed');
            }
        })().finally(() => { this.reconciling = undefined; });
    }

    private adopt(member: string, scope: string, token: string) {
        const entry = { at: Date.now(), scope, token, timer: setInterval(() => {
            void this.call('renew', member, { token }).then(renewed => {
                // Removed or taken over meanwhile: nothing left to renew here.
                if (renewed !== 1 && this.adopted.get(member) === entry) { clearInterval(entry.timer); this.adopted.delete(member); }
            }).catch(error => logger.warn({ runner: this.options.runner, member, error: String(error) }, 'Could not renew an adopted runner usage entry'));
        }, this.renewEveryMs) };
        entry.timer.unref();
        this.adopted.set(member, entry);
    }

    /** Stops renewing and reconciling; entries still held expire with their lease and another worker adopts them. */
    close(): void {
        for (const { timer } of this.renewals.values()) clearInterval(timer);
        this.renewals.clear();
        for (const { timer } of this.adopted.values()) clearInterval(timer);
        this.adopted.clear();
        clearInterval(this.reconcileTimer);
        this.reconcileTimer = undefined;
        this.confirmGone = undefined;
        this.ownedClient?.disconnect();
        this.ownedClient = undefined;
    }
}
