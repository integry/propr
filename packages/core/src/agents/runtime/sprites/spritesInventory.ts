/* eslint-disable max-lines -- marker, reservation and recovery logic share the inventory's Redis transactions */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createInstanceId } from '../../../idle/idleParticipants.js';
import { withRetry } from '../../../utils/retryHandler.js';
import { createHash, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { SpritesClient } from '@fly/sprites';
import { spriteCapacityConfig, spritePoolKey, spriteTaskPoolSizeKey } from '@propr/shared';
import logger from '../../../utils/logger.js';
import { logSpriteLeaseExpiry, readSpriteLeaseHolder, spriteLeaseExpiredError, SpriteLeaseExpired, SpriteLeaseReleased, type OwnedSpriteLease, type SpriteLeaseHolder } from './spritesLease.js';

type Provider = Pick<SpritesClient, 'listAllSprites' | 'getSprite' | 'deleteSprite'>;

/** How long an acknowledged delete may keep the Sprite visible before it counts as failed (tests shorten it). */
export const spriteDeleteSettle = { ms: 20_000 };
export type SpritePoolRedis = Pick<Redis, 'eval' | 'set' | 'get' | 'hsetnx' | 'hget' | 'hset' | 'hgetall'>;
type Phase = 'idle' | 'inUse' | 'provisioning';
type SpriteCreateFence = { retryAt: number };
// Longer than the SDK's two-minute create request. A crash during create must
// not immediately turn a transient 404 into another worker's free slot.
const leaseMs = 3 * 60_000;
const localLeaseMs = leaseMs - 10_000;
// A delayed reservation acknowledgement can still dispatch a create until its original
// local deadline. Then allow the SDK's full two-minute request before listing.
const createRequestMs = 120_000;
const dispatchMs = localLeaseMs - createRequestMs;
// Redis TIME is truncated to seconds, so round the fence past the final millisecond.
const recoverySeconds = Math.ceil(localLeaseMs / 1000) + 1;
const redisSeconds = "tonumber(redis.call('TIME')[1])";
const sizeMatches = "tonumber(redis.call('HGET', meta, 'size')) == redis.call('HLEN', runners)";
const restoreMarker = `local marker = redis.call('GET', deployment)
if marker and marker ~= expectedMarker then return redis.error_reply('Conflicting Sprite marker') end
if not marker then redis.call('SETNX', deployment, expectedMarker) end`;
const beginSnapshot = `local meta, runners, deployment = KEYS[1], KEYS[2], KEYS[3]
local expectedMarker = ARGV[3]
${restoreMarker}
local generation = redis.call('HGET', meta, 'generation')
if generation and (redis.call('HEXISTS', meta, 'firstInstall') == 1 or ${sizeMatches}) then return {generation, ${redisSeconds}} end
local now = ${redisSeconds}
local untilTime = tonumber(redis.call('HGET', meta, 'recoverAfter'))
if not untilTime or not generation then
    untilTime = now + tonumber(ARGV[2])
    redis.call('HSET', meta, 'generation', ARGV[1], 'recoverAfter', untilTime)
    redis.call('HDEL', meta, 'size')
end
if now < untilTime then return untilTime end
return {generation, now}`;
// A busy healthy pool can still inspect individual machines under their leases.
// Publishing preserves legacy phases and uses the create fields to recover
// outstanding reservations even if the runners hash alone was evicted.
const publish = `local meta, runners = KEYS[1], KEYS[2]
local fence = tonumber(redis.call('HGET', meta, 'recoverAfter'))
if redis.call('HGET', meta, 'generation') ~= ARGV[1] then
    if ${sizeMatches} then return -1 end
    if fence and fence > ${redisSeconds} then return fence end
    return 0
end
if redis.call('HDEL', meta, 'firstInstall') == 1 then
    if ARGV[4] == '1' then
        local retryAt = ${redisSeconds} + ${recoverySeconds}
        redis.call('HSET', meta, 'recoverAfter', retryAt)
        return retryAt
    end
else
    if fence then
        if tonumber(ARGV[2]) < fence then
            if fence > ${redisSeconds} then return fence end
            return 0
        end
    elseif not (${sizeMatches}) then return 0 end
end
for i = 6, #ARGV do redis.call('HSETNX', runners, ARGV[i], 'orphan') end
for _, field in ipairs(redis.call('HKEYS', meta)) do
    if string.sub(field, 1, 6) == 'propr-' then
        redis.call('HSET', runners, field, redis.call('HGET', meta, field))
        redis.call('HDEL', meta, field)
    elseif string.sub(field, 1, 7) == 'create:' then
        redis.call('HSETNX', runners, string.sub(field, 8), 'provisioning')
    end
end
redis.call('HSET', meta, 'size', redis.call('HLEN', runners))
redis.call('HDEL', meta, 'recoverAfter')
redis.call('HSETNX', meta, 'orphansDeleted', '0')
redis.call('HSETNX', meta, 'cap', ARGV[3])
redis.call('HSETNX', meta, 'tokenCap', ARGV[5])
return 1`;

// The name identifies the temporary login Sprite across lease expiry and Redis recovery.
const poolCapacity = `local tokenCap = tonumber(redis.call('HGET', meta, 'tokenCap'))
local cap = tonumber(redis.call('GET', setting)) or tonumber(redis.call('HGET', meta, 'cap'))
if tokenCap and cap then cap = math.min(cap, tokenCap - 1) end
local function isLogin(name) return string.sub(name, 24, 27) == 'aux-' end
local function countLogins()
    local logins = 0
    for _, name in ipairs(redis.call('HKEYS', runners)) do
        if isLogin(name) then logins = logins + 1 end
    end
    return logins
end`;

// The task pool size now (the Settings override, else PROPR_SPRITES_MAX or the default, within the token maximum) and the task Sprites counted.
const capacityScript = `local meta, runners, setting = unpack(KEYS)
${poolCapacity}
local logins = countLogins()
return {cap or -1, tokenCap or -1, redis.call('HLEN', runners) - logins, redis.call('GET', setting) or ''}`;

const reserve = `local meta, runners, lease, waiting, deployment, setting = unpack(KEYS)
local expectedMarker = ARGV[4]
${restoreMarker}
local size = tonumber(redis.call('HGET', meta, 'size'))
${poolCapacity}
if not size or not cap or not tokenCap then return -1 end
if size ~= redis.call('HLEN', runners) then return 0 end
if redis.call('GET', lease) == ARGV[2] then
    redis.call('PEXPIRE', lease, ARGV[3])
    redis.call('HSET', meta, 'create:' .. ARGV[1], ${redisSeconds} + ${recoverySeconds})
    redis.call('HSET', runners, ARGV[1], 'provisioning')
    return 1
end
local speculative = ARGV[5] == '1'
if speculative and redis.call('EXISTS', waiting) == 1 then return 0 end
local login = isLogin(ARGV[1])
local logins = countLogins()
if size >= tokenCap or (login and logins >= 1) or (not login and size - logins >= cap) then
    if not login and not speculative then redis.call('SET', waiting, ARGV[2], 'PX', 10000) end
    return 0
end
if redis.call('HEXISTS', runners, ARGV[1]) == 1 or not redis.call('SET', lease, ARGV[2], 'PX', ARGV[3], 'NX') then return 0 end
redis.call('HSET', runners, ARGV[1], 'provisioning')
redis.call('HSET', meta, 'generation', ARGV[1], 'create:' .. ARGV[1], ${redisSeconds} + ${recoverySeconds}, 'size', redis.call('HLEN', runners))
return 1`;

// An operator can delete a checked-out or idle machine. Its name is never reused.
// Never free a live provisioning reservation on a 404: create may still be in flight.
const removeRunner = `if redis.call('HDEL', KEYS[1], ARGV[1]) == 1 then
        redis.call('HSET', KEYS[3], 'generation', ARGV[1] .. ':gone')
        if redis.call('HEXISTS', KEYS[3], 'size') == 1 then redis.call('HINCRBY', KEYS[3], 'size', -1) end
    end
    redis.call('HDEL', KEYS[3], 'create:' .. ARGV[1])`;
const missing = `local phase = redis.call('HGET', KEYS[1], ARGV[1])
local owner = redis.call('GET', KEYS[2])
if ARGV[2] ~= '' and owner and owner ~= ARGV[2] then return 0 end
if phase == 'idle' or phase == 'inUse' then
    ${removeRunner}
    redis.call('DEL', KEYS[2])
end
return 1`;

// Every mutation after reservation is fenced, including a cleaner's final acknowledgement.
const update = `if redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
local action = ARGV[4]
local runners, meta, setting = KEYS[1], KEYS[3], KEYS[4]
if (action == 'inUse' or action == 'idle') and redis.call('HEXISTS', runners, ARGV[1]) == 1 then
    ${poolCapacity}
    if cap and not isLogin(ARGV[1]) and redis.call('HLEN', runners) - countLogins() > cap then return -1 end
end
if action == 'gone' or action == 'deleted' then
    ${removeRunner}
    redis.call('DEL', KEYS[2])
    if action == 'deleted' then redis.call('HINCRBY', KEYS[3], 'orphansDeleted', 1) end
elseif action == 'abandon' then
    if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then redis.call('HSET', KEYS[1], ARGV[1], 'orphan') end
    redis.call('DEL', KEYS[2])
else
    if action ~= 'renew' then
        if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then redis.call('HDEL', KEYS[3], 'size') end
        if action ~= 'provisioning' then redis.call('HDEL', KEYS[3], 'create:' .. ARGV[1]) end
        redis.call('HSET', KEYS[1], ARGV[1], action)
    end
    redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
return 1`;

function positive(value: string | undefined, fallback: number, name: string) {
    const number = Number(value ?? fallback);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Invalid ${name}`);
    return number;
}

export function spriteGone(error: unknown) {
    return (error as { statusCode?: number })?.statusCode === 404;
}

function isDeploymentMarker(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
}

async function listProviderSprites(provider: Provider, prefix: string) {
    try { return await provider.listAllSprites(prefix); }
    catch (error) {
        // Retry logging may report the message and stack. Do not retain an
        // SDK response body or cause, including when a pool's token expires.
        const safe = new Error('Could not list Sprites with the configured token');
        if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) safe.name = error.name;
        throw safe;
    }
}

async function deploymentMarker(redis: SpritePoolRedis, provider: Provider, env: NodeJS.ProcessEnv, key: string) {
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
    const file = path.join(env.DATA_DIR || path.join(process.cwd(), 'data'), 'sprites-deployment-' + digest);
    // A delayed opener may initialize only the generation it observed before reading the file.
    await redis.hsetnx(key, 'generation', randomUUID());
    const observed = await redis.hget(key, 'generation');
    let saved: string | undefined;
    try { saved = readFileSync(file, 'utf8').trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const markerKey = key + ':deployment';
    const existing = saved ?? (env.PROPR_INSTANCE_ID?.trim() ? digest : await redis.get(markerKey));
    const randomInstall = existing === null;
    const candidate = existing ?? randomUUID().replaceAll('-', '').slice(0, 16);
    if (!isDeploymentMarker(candidate)) throw new Error('Invalid persisted Sprite deployment marker');
    // A worker without a durable marker must not claim an organization with an
    // unrecognized deployment. A concurrent heartbeat may still restore its marker.
    const unknownPrefixes = randomInstall ? (await listProviderSprites(provider, 'propr-'))
        .flatMap(sprite => sprite.name.match(/^propr-[0-9a-f]{16}-/) ?? []) : [];
    const hasUnknownSprites = unknownPrefixes.length > 0;
    // A stable marker may have in-flight creates even when the provider listing is empty.
    const marker = await redis.eval(`if ARGV[3] == '0' and redis.call('SET', KEYS[2], ARGV[1], 'NX') and ARGV[2] == redis.call('HGET', KEYS[1], 'generation')
            and redis.call('HLEN', KEYS[1]) == 1 then
            redis.call('HSET', KEYS[1], 'firstInstall', 1)
        end
        return redis.call('GET', KEYS[2])`, 2, key, markerKey, candidate, randomInstall ? observed ?? '' : '', hasUnknownSprites ? '1' : '0');
    if (!marker && hasUnknownSprites) {
        const examples = [...new Set(unknownPrefixes)].slice(0, 3).join(', ');
        throw new Error('Cannot initialize a Sprite deployment marker. '
            + `Found Sprites with an unknown deployment marker in this organization (${unknownPrefixes.length} total, example prefixes ${examples}). `
            + 'Set a distinct PROPR_INSTANCE_ID for this installation, or delete those Sprites with sprite destroy <name> if they are orphans from a removed installation.');
    }
    if (!isDeploymentMarker(marker) || (saved && saved !== marker)) throw new Error('Invalid or conflicting Sprite deployment marker');
    if (!saved && createInstanceId(file, marker, 0o600) !== marker) throw new Error('Could not persist Sprite deployment marker');
    return marker;
}

const retryOptions = { baseDelay: 100, maxDelay: 1000, shouldRetry: (error: unknown) =>
    !(error instanceof SpriteLeaseExpired || ['AbortError', 'TimeoutError'].includes((error as Error)?.name)) };

export class SpriteInventory {
    private readonly owner = randomUUID();
    private readonly owned = new Map<string, OwnedSpriteLease>();
    private cleanup?: Promise<void>;
    private closing = false;
    private timers: NodeJS.Timeout[] = [];

    private constructor(
        private readonly redis: SpritePoolRedis,
        private readonly provider: Provider,
        private readonly config: { key: string; prefix: string; marker: string; queueMinutes: number; orphanAgeMs: number; cap: number; tokenCap: number; rotatingCredentials: boolean },
        private disconnect?: () => void,
    ) {}

    get prefix() { return this.config.prefix; }

    /**
     * The task pool size every worker enforces (the Settings override, else `PROPR_SPRITES_MAX`, within
     * `PROPR_SPRITES_TOKEN_MAX` less the login Sprite) and the task Sprites the pool counts now.
     */
    async capacity(): Promise<{ limit: number; source: string; used: number }> {
        const [cap, tokenCap, used, override] = await this.redis.eval(capacityScript, 3, this.config.key, this.runners, spriteTaskPoolSizeKey(this.config.key)) as [number, number, number, string];
        const limit = cap > 0 ? cap : this.config.cap;
        const token = tokenCap > 0 ? tokenCap : this.config.tokenCap;
        const configured = override ? `task pool size ${override} (Settings)` : `task pool size ${this.config.cap} (PROPR_SPRITES_MAX or the default)`;
        const capped = override && Number(override) > limit ? `, capped at ${limit} by PROPR_SPRITES_TOKEN_MAX ${token} less the login Sprite` : '';
        return { limit, source: configured + capped, used: Math.max(0, Number(used)) };
    }

    get queueMinutes() { return this.config.queueMinutes; }

    async listTaskSprites() {
        return (await listProviderSprites(this.provider, this.prefix)).filter(sprite =>
            this.matches(sprite.name) && !sprite.name.startsWith(this.prefix + 'aux-'));
    }

    static async open(provider: Provider, env: NodeJS.ProcessEnv, store?: SpritePoolRedis, rotatingCredentials = false) {
        const { poolSize: cap, tokenCap } = spriteCapacityConfig(env);
        const queueMinutes = positive(env.PROPR_SPRITES_QUEUE_TIMEOUT, 10, 'PROPR_SPRITES_QUEUE_TIMEOUT');
        const age = positive(env.PROPR_SPRITES_ORPHAN_AGE, 30, 'PROPR_SPRITES_ORPHAN_AGE') * 60_000;
        let owned: Redis | undefined;
        if (!store) {
            const { buildRedisRuntimeConfig } = await import('../../../webhook/checkRunHelpers.js');
            const { url, options } = buildRedisRuntimeConfig(env);
            const bounded = { ...options, maxRetriesPerRequest: 1, commandTimeout: 5000 };
            owned = url ? new Redis(url, bounded) : new Redis(bounded);
        }
        const redis = store ?? owned!;
        try {
            // Stable across worker restarts and token rotation, unique even for two installs in one Fly org.
            const key = spritePoolKey(env.PROPR_INSTANCE_ID);
            const marker = await deploymentMarker(redis, provider, env, key);
            const config = { key, cap, tokenCap, marker, queueMinutes, rotatingCredentials, prefix: `propr-${marker}-`, orphanAgeMs: age };
            const inventory = new SpriteInventory(redis, provider, config, () => owned?.disconnect());
            await redis.hset(key, 'cap', cap, 'tokenCap', tokenCap);
            void inventory.sweep().catch(() => logger.warn('Sprite pool startup sweep failed'));
            return inventory;
        } catch (error) {
            owned?.disconnect();
            throw error;
        }
    }

    start(yieldIdle: () => Promise<void>) {
        const every = (ms: number, fn: () => Promise<void>) => {
            let running = false;
            this.timers.push(setInterval(() => {
                if (running) return;
                running = true;
                void fn().catch(() => logger.warn('Sprite pool maintenance failed')).finally(() => { running = false; });
            }, ms).unref());
        };
        every(5000, async () => {
            await this.redis.set(this.config.key + ':deployment', this.config.marker, 'NX');
            await Promise.all([...this.owned.keys()].map(name => this.change(name, 'renew')));
        });
        every(5000, async () => {
            if (this.closing) return;
            const waiting = await this.redis.get(this.config.key + ':waiting');
            if (waiting && waiting !== this.owner) await yieldIdle();
        });
        every(5 * 60_000, async () => { if (!this.closing) await this.sweep(); });
    }

    async close() {
        this.closing = true;
        try { await this.cleanup; }
        finally { this.disconnectWhenReleased(); }
    }

    private disconnectWhenReleased() {
        if (!this.closing || this.owned.size || this.cleanup) return;
        for (const timer of this.timers) clearInterval(timer);
        this.disconnect?.();
        this.disconnect = undefined;
    }

    private get runners() { return this.config.key + ':runners'; }

    private admission(name: string, speculative: boolean) {
        const { key, marker } = this.config;
        return this.redis.eval(reserve, 6, key, this.runners, this.lease(name), key + ':waiting', key + ':deployment', spriteTaskPoolSizeKey(key),
            name, this.owner, leaseMs, marker, speculative ? '1' : '0');
    }

    private async snapshot() {
        const { key, cap, tokenCap, marker } = this.config;
        const start = await this.redis.eval(beginSnapshot, 3, key, this.runners, key + ':deployment', randomUUID(), recoverySeconds, marker);
        if (typeof start === 'number') return { retryAt: start * 1000 };
        if (!Array.isArray(start)) return;
        const [generation, listedAt] = start as [string, number];
        const listed = await listProviderSprites(this.provider, this.prefix);
        const present = new Set(listed.map(sprite => sprite.name).filter(name => this.matches(name)));
        const hasPrefix = listed.some(sprite => sprite.name.startsWith(this.prefix));
        const result = await this.redis.eval(publish, 2, key, this.runners, generation, listedAt, cap, hasPrefix ? 1 : 0, tokenCap, ...present);
        if (result === 1 || result === -1) return { listedAt, present };
        if (typeof result === 'number' && result > 1) return { retryAt: result * 1000 };
    }

    async reserve(name: string, speculative = false): Promise<boolean | SpriteCreateFence> {
        try {
            return await withRetry(async () => {
                let sent = performance.now();
                let result = await this.admission(name, speculative);
                if (result === -1) {
                    const snapshot = await this.snapshot();
                    if (!snapshot) return false;
                    if (snapshot.retryAt !== undefined) return snapshot;
                    sent = performance.now();
                    result = await this.admission(name, speculative);
                }
                if (result !== 1) return false;
                this.owned.set(name, { lost: new AbortController(), deadline: 0, createDeadline: sent + dispatchMs, reservedAt: sent });
                if (!this.arm(name, sent)) {
                    await this.change(name, 'gone'); // No create can have started.
                    throw new SpriteLeaseExpired('Sprite reservation expired before acknowledgement');
                }
                return true;
            }, retryOptions, 'reserve Sprite');
        } catch (error) {
            // A lost response may have reserved this name, but no create was sent.
            await this.change(name, 'gone').catch(() => {});
            throw error;
        }
    }

    private arm(name: string, sent: number) {
        const lease = this.owned.get(name);
        if (!lease) return false;
        const deadline = Math.max(lease.deadline, sent + localLeaseMs);
        const now = performance.now();
        if (deadline <= now || (lease.deadline && lease.deadline <= now)) {
            this.expire(name, `Redis confirmed the lease ${Math.round(now - sent)} ms ago, after its local deadline`);
            return false;
        }
        if (deadline > lease.deadline) {
            clearTimeout(lease.expiry);
            lease.deadline = deadline;
            lease.renewedAt = sent;
            lease.expiry = setTimeout(() => this.expire(name, 'no renewal reached Redis before the local deadline'), deadline - now).unref();
        }
        return true;
    }

    checkCreate(name: string) {
        this.signal(name).throwIfAborted();
        const lease = this.owned.get(name);
        if (!lease || performance.now() >= lease.createDeadline) throw new Error('Sprite reservation expired before create');
    }

    signal(name: string) {
        const lease = this.owned.get(name);
        if (lease && performance.now() >= lease.deadline) this.expire(name, 'no renewal reached Redis before the local deadline');
        return this.owned.get(name)?.lost.signal ?? AbortSignal.abort(new SpriteLeaseExpired(`Sprite lease expired for ${name}: this worker holds no lease on it`));
    }

    private dropLease(name: string, reason: Error = new SpriteLeaseReleased(name)) {
        const lease = this.owned.get(name);
        if (!lease) return;
        clearTimeout(lease.expiry);
        this.owned.delete(name);
        lease.lost.abort(reason);
    }

    /** The lease is lost: fail everything under it with the reason, and log who holds the key now and when it expires. */
    private expire(name: string, cause: string, holder?: SpriteLeaseHolder) {
        const lease = this.owned.get(name);
        if (!lease) return;
        const loss = { sprite: name, owner: this.owner, cause, now: performance.now(), reservedAt: lease.reservedAt, renewedAt: lease.renewedAt, deadline: lease.deadline };
        this.dropLease(name, spriteLeaseExpiredError(loss, holder));
        // Read the key before a closing inventory disconnects.
        logSpriteLeaseExpiry(loss, holder ?? readSpriteLeaseHolder(this.redis, this.lease(name)));
        this.disconnectWhenReleased();
    }

    private lease(name: string) { return this.config.key + ':lease:' + name; }

    private async change(name: string, action: Phase | 'renew' | 'abandon' | 'gone' | 'deleted', owner: string = this.owner) {
        const extendsLease = action === 'renew' || action === 'inUse' || action === 'idle' || action === 'provisioning';
        if (extendsLease && owner === this.owner && this.signal(name).aborted) return false;
        const sent = performance.now();
        const changed = await this.redis.eval(update, 4, this.runners, this.lease(name), this.config.key, spriteTaskPoolSizeKey(this.config.key), name, owner, leaseMs, action);
        if (changed === -1) return false; // The task pool was reduced; the caller retires this Sprite.
        if (owner === this.owner && !changed && this.owned.has(name)) this.expire(name, `Redis refused to ${action === 'renew' ? 'renew' : `record "${action}" under`} the lease`,
            await readSpriteLeaseHolder(this.redis, this.lease(name)).catch(() => undefined));
        if (!changed || !extendsLease) return !!changed;
        return owner === this.owner ? this.arm(name, sent) : performance.now() < sent + localLeaseMs;
    }

    async phase(name: string, phase: Phase) {
        return withRetry(() => this.change(name, phase), retryOptions, 'update Sprite phase');
    }

    stopRenewing(name: string) {
        this.dropLease(name);
        this.disconnectWhenReleased();
    }

    async deleteOwned(name: string, timeout: AbortSignal) {
        const lease = AbortSignal.any([this.signal(name), timeout]);
        await withRetry(async () => { lease.throwIfAborted(); return this.change(name, 'renew'); }, retryOptions, 'renew Sprite lease');
        lease.throwIfAborted();
        await this.deleteConfirmed(name);
    }

    // Sprites 2 deletes asynchronously: an acknowledged Sprite reads as `deleting` for a few
    // seconds before it is gone, so confirm by polling instead of reading it once.
    private async deleteConfirmed(name: string) {
        let deleted = false;
        try {
            await this.provider.deleteSprite(name);
            deleted = true;
            const deadline = Date.now() + spriteDeleteSettle.ms;
            for (let wait = 250; ; wait = Math.min(wait * 2, 4_000)) {
                await this.provider.getSprite(name);
                if (Date.now() >= deadline) break;
                await new Promise(resolve => setTimeout(resolve, Math.min(wait, Math.max(0, deadline - Date.now()))));
            }
        } catch (error) {
            if (spriteGone(error)) return deleted;
            // Do not leak SDK response bodies. Errors outside this provider
            // boundary (such as lease loss) retain their actual type/reason.
            throw new Error('Could not confirm Sprite deletion');
        }
        throw new Error('Sprite still exists after deletion');
    }

    async finish(name: string, action: 'gone' | 'abandon') {
        try { await withRetry(() => this.change(name, action), retryOptions, 'finish Sprite lease'); }
        finally { this.stopRenewing(name); }
    }

    sweep(): Promise<void> {
        return this.cleanup ??= this.reconcile().finally(() => { this.cleanup = undefined; });
    }

    private async reconcile() {
        const listing = await withRetry(() => this.snapshot(), retryOptions, 'list Sprite inventory');
        if (!listing?.present) return;
        const tracked = await this.redis.hgetall(this.runners);
        // Confirm absent slots first. A paginated listing can miss a concurrently created machine.
        for (const [name, phase] of Object.entries(tracked)) {
            if (!this.matches(name) || listing.present.has(name)) continue;
            if (phase === 'inUse' || phase === 'idle') {
                try { await this.provider.getSprite(name); }
                catch (error) {
                    // A replacement token with narrower visibility may see another
                    // worker's live Sprite as missing. Only its owning inventory can
                    // remove that lease before expiry. Check ownership atomically.
                    if (spriteGone(error)) await this.redis.eval(missing, 3, this.runners, this.lease(name), this.config.key, name, this.config.rotatingCredentials ? this.owner : '');
                }
            } else await this.inspect(name, listing.listedAt);
        }
        for (const name of listing.present) await this.inspect(name);
    }

    private matches(name: string) {
        return name.startsWith(this.prefix) && /^(?:aux-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name.slice(this.prefix.length));
    }

    private async inspect(name: string, absentAt?: number) {
        const cleaner = randomUUID();
        // Only a listing begun after the outstanding create window can establish absence.
        if (!await this.redis.eval(`local untilTime = redis.call('HGET', KEYS[1], 'create:' .. ARGV[1])
            if ARGV[4] ~= '' and untilTime and tonumber(untilTime) > tonumber(ARGV[4]) then return false end
            return redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3], 'NX')`, 2, this.config.key, this.lease(name), name, cleaner, leaseMs, absentAt ?? '')) return;
        try {
            let sprite;
            try {
                sprite = await this.provider.getSprite(name);
            } catch (error) {
                if (!spriteGone(error)) throw error;
                await this.change(name, 'gone', cleaner);
                return;
            }
            const created = sprite.createdAt?.getTime();
            if (absentAt === undefined && sprite.name === name && created !== undefined && Number.isFinite(created) && Date.now() - created > this.config.orphanAgeMs
                && (await sprite.listSessions()).length === 0
                && await this.change(name, 'renew', cleaner)) {
                const deleted = await this.deleteConfirmed(name);
                await this.change(name, deleted ? 'deleted' : 'gone', cleaner);
                return;
            }
        } catch {
            logger.warn({ sprite: name }, 'Could not verify or delete orphan Sprite');
        }
        await this.change(name, 'abandon', cleaner);
    }
}
