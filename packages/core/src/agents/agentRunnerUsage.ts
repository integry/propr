/**
 * Provider resources that occupy a runner's capacity without an admission
 * holder: Fly build Machines and Machines kept past their run (for credential
 * or workspace recovery, or a create whose outcome is unknown). They live in
 * the runner's usage set beside the admission ledger
 * (`agentAdmissionRunnerUsageKey`), so the admission acquire of every worker
 * counts them against the runner limit together with the runner's holders.
 *
 * Each entry is scored by a lease deadline its owning process renews; an
 * entry whose owner died expires instead of holding capacity forever.
 */
import { Redis } from 'ioredis';
import logger from '../utils/logger.js';
import { agentAdmissionKeys, agentAdmissionRunnerUsageKey } from './agentRunAdmissionLedger.js';

/** The Redis calls the usage set needs. */
export interface AgentRunnerUsageRedis {
    eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * KEYS: holders hash, usage set. ARGV: op (take | renew | remove | count),
 * member, lease ms, force ('1': never waits), limit ('' = unlimited), runner id.
 * `take` admits a new entry only while the runner's holders (those not charged
 * under a parent on the same runner) plus its live entries are under the limit.
 */
const USAGE_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local op, member = ARGV[1], ARGV[2]
if op == 'remove' then return redis.call('ZREM', KEYS[2], member) end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if op == 'count' then return redis.call('ZCARD', KEYS[2]) end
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
    signal?: AbortSignal;
}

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
    async take(member: string, { force = false, signal }: AgentRunnerUsageTake = {}): Promise<() => void> {
        let waiting = false;
        while (true) {
            signal?.throwIfAborted();
            if (await this.call('take', member, force, force ? undefined : await this.options.limit()) === 1) break;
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

    /** Stops renewing; entries still held expire with their lease. */
    close(): void {
        for (const timer of this.renewals.values()) clearInterval(timer);
        this.renewals.clear();
        this.ownedClient?.disconnect();
        this.ownedClient = undefined;
    }
}
