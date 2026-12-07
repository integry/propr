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
 */
import { Redis } from 'ioredis';
import logger from '../utils/logger.js';
import { agentAdmissionKeys, agentAdmissionRunnerUsageKey } from './agentRunAdmissionLedger.js';

/** The Redis calls the usage set needs. */
export interface AgentRunnerUsageRedis {
    eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * KEYS: holders hash, usage set. ARGV: op (take | renew | touch | claim |
 * expired | remove | count), member, lease ms, force ('1': never waits), limit
 * ('' = unlimited), runner id.
 * `take` admits a new entry only while the runner's holders (those not charged
 * under a parent on the same runner) plus all its entries, expired or not, are
 * under the limit. `renew` re-adds the owner's entry; `touch` renews an adopted
 * entry only while it still exists; `claim` adopts an expired entry (renewing
 * it) and fails while it is live; `expired` lists the entries past their lease.
 */
const USAGE_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local op, member = ARGV[1], ARGV[2]
if op == 'remove' then return redis.call('ZREM', KEYS[2], member) end
if op == 'count' then return redis.call('ZCARD', KEYS[2]) end
if op == 'expired' then return redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now) end
if op == 'claim' or op == 'touch' then
  local score = redis.call('ZSCORE', KEYS[2], member)
  if not score or (op == 'claim' and tonumber(score) > now) then return 0 end
end
if op == 'take' and ARGV[4] ~= '1' and not redis.call('ZSCORE', KEYS[2], member) then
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
return 1`;

export interface AgentRunnerUsageOptions {
    instance: string;
    runner: string;
    /** The runner's effective limit now (undefined: unlimited), read before every wait attempt. */
    limit: () => number | undefined | Promise<number | undefined>;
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
    signal?: AbortSignal;
}

/** A refusing take (`AgentRunnerUsageTake.refuse`) found the runner at its limit. */
export class AgentRunnerAtLimitError extends Error {
    constructor(readonly runner: string, readonly limit: number) {
        super(`Agent runner ${runner} is at its limit of ${limit}; a nested execution is refused rather than waiting on its parent's capacity`);
        this.name = 'AgentRunnerAtLimitError';
    }
}

/**
 * Whether the resource an expired entry names is gone, as the provider confirms it. `adoptedAt` is when this
 * worker adopted the entry, for providers whose lookups may miss a create still in flight. Throwing (a
 * failed lookup) is not evidence of absence: the entry stays counted and is checked again.
 */
export type AgentRunnerUsageGone = (member: string, adoptedAt: number) => Promise<boolean>;

function createUsageClient(): Redis {
    const client = new Redis({
        host: process.env.REDIS_HOST || 'redis', port: Number(process.env.REDIS_PORT || 6379),
        connectTimeout: 5000, commandTimeout: 5000, maxRetriesPerRequest: 1, lazyConnect: true,
    });
    client.on('error', error => logger.warn({ error: error.message }, 'Agent runner usage Redis unavailable'));
    return client;
}

export class AgentRunnerUsage {
    private readonly keys: [string, string];
    private ownedClient?: Redis;
    private readonly leaseMs: number;
    private readonly pollMs: number;
    private readonly renewals = new Map<string, NodeJS.Timeout>();
    /** Expired entries of stopped owners this worker took over: renewed here until the provider confirms them gone. */
    private readonly adopted = new Map<string, { at: number; timer: NodeJS.Timeout }>();
    private confirmGone?: AgentRunnerUsageGone;
    private reconcileTimer?: NodeJS.Timeout;
    private reconciling?: Promise<void>;

    constructor(private readonly options: AgentRunnerUsageOptions) {
        this.keys = [agentAdmissionKeys(options.instance)[0], agentAdmissionRunnerUsageKey(options.instance, options.runner)];
        this.leaseMs = options.leaseMs ?? 60_000;
        this.pollMs = options.pollMs ?? 1000;
    }

    private get client(): AgentRunnerUsageRedis {
        return this.options.client ?? (this.ownedClient ??= createUsageClient());
    }

    private call(op: string, member: string, force = false, limit?: number) {
        return this.client.eval(USAGE_SCRIPT, 2, ...this.keys, op, member, String(this.leaseMs), force ? '1' : '0', limit === undefined ? '' : String(limit), this.options.runner);
    }

    /** Whether the runner has a limit now: an unlimited runner does not track resources past their run. */
    async limited(): Promise<boolean> {
        return await this.options.limit() !== undefined;
    }

    /** Live entries: the provider-side usage counted beside the runner's holders. */
    async count(): Promise<number> {
        return Number(await this.call('count', ''));
    }

    /**
     * Records `member` against the runner's capacity, waiting (unless forced)
     * until the runner is under its limit, and renews it until the returned
     * release is called. The release is idempotent; it removes the entry.
     */
    async take(member: string, { force = false, refuse = false, signal }: AgentRunnerUsageTake = {}): Promise<() => void> {
        let waiting = false;
        while (true) {
            signal?.throwIfAborted();
            const limit = force ? undefined : await this.options.limit();
            if (await this.call('take', member, force, limit) === 1) break;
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
        clearInterval(this.renewals.get(member));
        const timer = setInterval(() => {
            void this.call('renew', member).catch(error => logger.warn({ runner: this.options.runner, member, error: String(error) }, 'Could not renew a runner usage entry'));
        }, Math.max(1000, Math.floor(this.leaseMs / 3)));
        timer.unref();
        this.renewals.set(member, timer);
        // This worker owns the entry again (an adoption of it by this same worker ends here).
        const adopted = this.adopted.get(member);
        if (adopted) { clearInterval(adopted.timer); this.adopted.delete(member); }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (this.renewals.get(member) === timer) {
                clearInterval(timer);
                this.renewals.delete(member);
            }
            void this.call('remove', member).catch(error => logger.warn({ runner: this.options.runner, member, error: String(error) }, 'Could not remove a runner usage entry; it expires with its lease'));
        };
    }

    /**
     * Takes over the entries of stopped owners: `confirmGone` asks the provider whether an entry's resource is
     * gone. Reconciles now and then every `intervalMs` (default a third of the lease) until `close`.
     */
    reconcileWith(confirmGone: AgentRunnerUsageGone, intervalMs = Math.max(1000, Math.floor(this.leaseMs / 3))): void {
        this.confirmGone = confirmGone;
        clearInterval(this.reconcileTimer);
        const run = () => { void this.reconcile().catch(error => logger.warn({ runner: this.options.runner, error: String(error) }, 'Could not reconcile runner usage entries')); };
        this.reconcileTimer = setInterval(run, intervalMs);
        this.reconcileTimer.unref();
        run();
    }

    /**
     * Adopts every expired entry this worker does not own (the owner stopped renewing it) and renews it here, then
     * removes each adopted entry the provider confirms gone. An entry stays counted until then, however long its
     * owner is gone; a failed check keeps it. Concurrent calls share one pass.
     */
    reconcile(): Promise<void> {
        const confirmGone = this.confirmGone;
        if (!confirmGone) return Promise.resolve();
        return this.reconciling ??= (async () => {
            const expired = await this.call('expired', '') as string[];
            for (const member of expired) {
                // Our own entry whose renewal lapsed (Redis was unreachable): its renewal re-adds it.
                if (this.renewals.has(member) || this.adopted.has(member)) continue;
                if (await this.call('claim', member) !== 1) continue;
                logger.warn({ runner: this.options.runner, member }, 'Runner usage entry of a stopped worker adopted; it counts until the provider confirms it gone');
                this.adopt(member);
            }
            for (const [member, entry] of [...this.adopted]) {
                let gone = false;
                try { gone = await confirmGone(member, entry.at); }
                catch (error) { logger.debug({ runner: this.options.runner, member, error: String(error) }, 'Could not check an adopted runner usage entry; it stays counted'); }
                if (!gone || this.adopted.get(member) !== entry) continue;
                clearInterval(entry.timer);
                this.adopted.delete(member);
                await this.call('remove', member);
                logger.info({ runner: this.options.runner, member }, 'Adopted runner usage entry is gone at the provider; capacity freed');
            }
        })().finally(() => { this.reconciling = undefined; });
    }

    private adopt(member: string) {
        const entry = { at: Date.now(), timer: setInterval(() => {
            void this.call('touch', member).then(touched => {
                // Removed meanwhile (its owner came back and released it): nothing left to renew.
                if (touched !== 1 && this.adopted.get(member) === entry) { clearInterval(entry.timer); this.adopted.delete(member); }
            }).catch(error => logger.warn({ runner: this.options.runner, member, error: String(error) }, 'Could not renew an adopted runner usage entry'));
        }, Math.max(1000, Math.floor(this.leaseMs / 3))) };
        entry.timer.unref();
        this.adopted.set(member, entry);
    }

    /** Stops renewing and reconciling; entries still held expire with their lease and another worker adopts them. */
    close(): void {
        for (const timer of this.renewals.values()) clearInterval(timer);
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
