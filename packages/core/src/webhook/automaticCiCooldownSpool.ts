import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { AUTOMATIC_CI_WAKE_SLACK_MS, MAX_AUTOMATIC_CI_COOLDOWN_MS } from './automaticCiCooldownPolicy.js';
import { AUTOMATIC_CI_FINISH_DELIVERY_SCRIPT } from './automaticCiFinishDeliveryScript.js';

const MAX_COMMENTS = 32; // Includes withdrawn IDs so repeated deletes cannot grow the key.
export const MAX_AUTOMATIC_CI_ORIGINALS = MAX_COMMENTS; // Reserve a separate bounded transfer for primary originals.
export const MAX_AUTOMATIC_CI_PAYLOAD_BYTES = 16 * 1024;
const MAX_LEASE_MS = 60_000;

export type AutomaticCiSpoolScope = {
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    branchName: string;
    llm?: string | null;
    reasoningLevel?: string;
    /** Fresh immutable identifier assigned to one collector, never reused. */
    generation: string;
};

export type AutomaticCiSpoolSchedule = {
    /** Authoritative BullMQ delayed-set wake; never inferred from untrusted input. */
    wakeAt: number;
    primaryJobId: string;
    /** Stable, durably queued recovery job for this generation. */
    fallbackJobId: string;
};

export type AutomaticCiSpoolComment = {
    id: number;
    /** Monotonic upstream comment revision, not the webhook arrival time. */
    revision: number;
    /** Already-authorized, size-limited normal comment payload. */
    payload: string;
};

export type AutomaticCiOriginal = AutomaticCiSpoolComment & { receiptKey: string };

export type AutomaticCiAppendGuard = {
    indexKey: string;
    expectedIndexValue: string;
    delayedKey: string;
    primaryJobId: string;
    primaryScore: string;
    fallbackJobId: string;
    fallbackScore: string;
    /** Private exact repo/PR/comment/body-revision key, survives Stop and wake. */
    receiptKey: string;
};

type MutationStatus = 'created' | 'duplicate' | 'stored' | 'withdrawn' | 'superseded'
    | 'closed' | 'missing' | 'full' | 'not-ready' | 'wrong-owner' | 'busy' | 'fenced'
    | 'changed' | 'conflict' | 'sealed' | 'released' | 'lease-lost' | 'extended' | 'terminal' | 'primary-pending' | 'deferred';
type Mutation = { status: MutationStatus };
type Claim =
    | { status: 'claimed'; fence: number; version: number }
    | { status: 'sealed' | 'terminal'; executionJobId: string }
    | { status: 'deferred'; resumeAt: number }
    | { status: 'missing' | 'not-ready' | 'wrong-owner' | 'busy' | 'lease-lost' | 'primary-pending' };
type Handoff =
    | { status: 'sealed'; comments: AutomaticCiSpoolComment[] }
    | { status: 'missing' | 'not-ready' | 'wrong-owner' | 'lease-lost' | 'terminal' };

/**
 * One Redis key per repo/PR/collector generation. Lua uses Redis time, keeps an
 * absolute deadline, and never needs to scan unrelated keys or consume the
 * ordinary PR pending-comment list. Sealing atomically records the destination
 * and moves payloads from the collection into its durable handoff.
 */
const SPOOL_SCRIPT = `
local key = KEYS[1]
local op = ARGV[1]
local alive = redis.call('EXISTS', key) == 1
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

if op == 'open' or op == 'extend' then
    local wake = tonumber(ARGV[2])
    if alive then
        local current = tonumber(redis.call('HGET', key, 'wake'))
        if redis.call('HGET', key, 'primary') ~= ARGV[3]
            or redis.call('HGET', key, 'fallback') ~= ARGV[4] then return {'conflict'} end
        if current == wake then return {'duplicate'} end
        if op == 'open' then return {'conflict'} end
        if wake <= current or wake <= now or wake > tonumber(redis.call('HGET', key, 'maxWake'))
            or redis.call('HEXISTS', key, 'sealedBy') == 1 then return {'closed'} end
        local expires = math.max(tonumber(redis.call('HGET', key, 'expires')), wake + tonumber(ARGV[6]))
        redis.call('HSET', key, 'wake', ARGV[2], 'expires', expires)
        redis.call('HDEL', key, 'owner', 'token', 'until')
        redis.call('HINCRBY', key, 'version', 1)
        redis.call('PEXPIREAT', key, expires)
        return {'extended'}
    end
    if op == 'extend' then return {'missing'} end
    local maxWake = now + tonumber(ARGV[5])
    if wake <= now or wake > maxWake then return {'closed'} end
    local expires = wake + tonumber(ARGV[6])
    redis.call('HSET', key, 'wake', ARGV[2], 'primary', ARGV[3], 'fallback', ARGV[4],
        'maxWake', maxWake, 'expires', expires, 'version', 0, 'fence', 0, 'count', 0)
    redis.call('PEXPIREAT', key, expires)
    return {'created'}
end
-- A lost webhook acknowledgement can replay after wake, cancellation or
-- even spool expiry. An accepted exact-body receipt must beat all guards.
if op == 'append' and KEYS[4] and redis.call('EXISTS', KEYS[4]) == 1 then return {'duplicate'} end
if not alive then return {'missing'} end
if (op == 'read' or op == 'claim' or op == 'release' or op == 'seal' or op == 'settle' or op == 'defer')
    and redis.call('GET', KEYS[2]) ~= ARGV[3] then return {'lease-lost'} end

local wake = tonumber(redis.call('HGET', key, 'wake'))
local primary = redis.call('HGET', key, 'primary')
local fallback = redis.call('HGET', key, 'fallback')
local executor = redis.call('HGET', key, 'sealedBy')
local sealed = executor ~= false
local terminal = redis.call('HEXISTS', key, 'terminal') == 1

-- Only the actual BullMQ attempt may finish a primary outside the PR lease
-- (including preflight and lock contention). Never alter an already elected
-- winner. Move only accepted siblings; existing exact receipts stay intact.
local function closeCollection(winner, retire, excluded)
    redis.call('HSET', key, 'sealedBy', winner)
    if retire then redis.call('HSET', key, 'terminal', '1') end
    for _, field in ipairs(redis.call('HKEYS', key)) do
        if string.sub(field, 1, 2) == 'p:' then
            local id = string.sub(field, 3)
            local cutoff = excluded[id]
            local revision = cutoff and tonumber(redis.call('HGET', key, 'r:' .. id))
            local withheld = cutoff and (cutoff == 'all' or not revision or revision <= tonumber(cutoff))
            if not retire and not withheld then
                redis.call('HSET', key, 'h:' .. id, redis.call('HGET', key, field))
            end
            redis.call('HDEL', key, field)
        end
    end
    redis.call('HDEL', key, 'owner', 'token', 'until')
end

local function settleExecutor()
    redis.call('HSET', key, 'terminal', '1')
    for _, field in ipairs(redis.call('HKEYS', key)) do
        if string.sub(field, 1, 2) == 'h:' then redis.call('HDEL', key, field) end
    end
end

${AUTOMATIC_CI_FINISH_DELIVERY_SCRIPT}

if op == 'append' or op == 'withdraw' then
    if op == 'append' and KEYS[2] then
        if redis.call('GET', KEYS[2]) ~= ARGV[6]
            or redis.call('HGET', key, 'publishedIndex') ~= ARGV[6]
            or primary ~= ARGV[7] or fallback ~= ARGV[9]
            or redis.call('ZSCORE', KEYS[3], primary) ~= ARGV[8]
            or redis.call('ZSCORE', KEYS[3], fallback) ~= ARGV[10] then return {'changed'} end
    end
    local field = 'r:' .. ARGV[2]
    local rev = tonumber(ARGV[3])
    local storedRev = redis.call('HGET', key, field)
    local prefix = 'p:'
    if sealed then prefix = 'h:' end
    local payloadKey = prefix .. ARGV[2]
    local previous = redis.call('HGET', key, payloadKey)
    if storedRev and tonumber(storedRev) > rev then return {'superseded'} end
    if op == 'append' then
        if storedRev and tonumber(storedRev) == rev then
            if not previous then return {'superseded'} end
            if previous ~= ARGV[4] then return {'conflict'} end
            if KEYS[4] then
                local retain = tonumber(redis.call('HGET', key, 'maxWake')) + tonumber(ARGV[12])
                redis.call('SET', KEYS[4], ARGV[11], 'PXAT', retain, 'NX')
            end
            return {'duplicate'}
        end
        if sealed or now >= wake then return {'closed'} end
    elseif sealed then
        -- Do not affect a newer revision or register a new sealed report.
        if not storedRev or tonumber(storedRev) ~= rev or not previous then return {'superseded'} end
    elseif storedRev and tonumber(storedRev) == rev and not previous then
        return {'duplicate'}
    end
    if not storedRev then
        if tonumber(redis.call('HGET', key, 'count')) >= tonumber(ARGV[5]) then return {'full'} end
        redis.call('HINCRBY', key, 'count', 1)
    end
    redis.call('HSET', key, field, ARGV[3])
    redis.call('HINCRBY', key, 'version', 1)
    if op == 'withdraw' then
        redis.call('HDEL', key, payloadKey)
        return {'withdrawn'}
    end
    redis.call('HSET', key, payloadKey, ARGV[4])
    if KEYS[4] then
        local retain = tonumber(redis.call('HGET', key, 'maxWake')) + tonumber(ARGV[12])
        -- A held PR lease can outlast the first wake. Its accepted payload
        -- cannot expire sooner than the receipt that suppresses its redelivery.
        redis.call('HSET', key, 'expires', retain)
        redis.call('PEXPIREAT', key, retain)
        redis.call('SET', KEYS[4], ARGV[11], 'PXAT', retain, 'NX')
    end
    return {'stored'}
end

if op == 'read' or op == 'settle' or op == 'defer' then
    if not sealed then
        if ARGV[2] == primary or ARGV[2] == fallback then return {'not-ready'} end
        return {'wrong-owner'}
    end
    if ARGV[2] ~= executor then return {'wrong-owner'} end
    if terminal then return {'terminal'} end
    if op == 'settle' then
        settleExecutor()
        return {'terminal'}
    end
    if op == 'defer' then
        local retryAt = tonumber(ARGV[4])
        local current = tonumber(redis.call('HGET', key, 'resumeAt') or '0')
        if retryAt == current and retryAt > now then return {'duplicate'} end
        if retryAt <= now or retryAt < current or retryAt > tonumber(redis.call('HGET', key, 'maxWake')) then return {'closed'} end
        local expires = math.max(tonumber(redis.call('HGET', key, 'expires')), retryAt + tonumber(ARGV[5]))
        redis.call('HSET', key, 'resumeAt', ARGV[4], 'expires', expires)
        redis.call('PEXPIREAT', key, expires)
        return {'deferred'}
    end
    if now < tonumber(redis.call('HGET', key, 'resumeAt') or '0') then return {'not-ready'} end
    local result = {'sealed'}
    for _, field in ipairs(redis.call('HKEYS', key)) do
        if string.sub(field, 1, 2) == 'h:' then
            local id = string.sub(field, 3)
            table.insert(result, id)
            table.insert(result, redis.call('HGET', key, 'r:' .. id))
            table.insert(result, redis.call('HGET', key, field))
        end
    end
    return result
end

local job = ARGV[2]
if job ~= fallback and job ~= primary then return {'wrong-owner'} end
if terminal then return {'terminal', executor} end
if sealed then
    local resumeAt = redis.call('HGET', key, 'resumeAt')
    if job == executor and resumeAt and now < tonumber(resumeAt) then return {'deferred', resumeAt} end
    return {'sealed', executor}
end
if op == 'claim' and job == fallback and ARGV[5] == 'primary-stopped' then
    -- The trusted worker verified the exact original task's durable Stop.
    -- Preserve the generation receipt, but neither owner may run its reports.
    closeCollection(primary, true, {})
    return {'terminal', primary}
end
if now < wake then return {'not-ready'} end

local token = ARGV[3]
local version = redis.call('HGET', key, 'version')
local leaseUntil = tonumber(redis.call('HGET', key, 'until') or '0')
local ownerMatches = job == redis.call('HGET', key, 'owner') and token == redis.call('HGET', key, 'token')
if op == 'claim' then
    -- Before sealing, a wake at the same timestamp may not out-race the
    -- original retry. The trusted caller checks durable primary state first.
    if job == fallback and ARGV[5] ~= 'primary-unavailable' then return {'primary-pending'} end
    if leaseUntil > now then
        if not ownerMatches then return {'busy'} end
        return {'claimed', redis.call('HGET', key, 'fence'), version}
    end
    local fence = redis.call('HINCRBY', key, 'fence', 1)
    redis.call('HSET', key, 'owner', job, 'token', token,
        'until', math.min(now + tonumber(ARGV[4]), tonumber(redis.call('HGET', key, 'expires'))))
    return {'claimed', tostring(fence), version}
end
if leaseUntil <= now or not ownerMatches
    or ARGV[4] ~= redis.call('HGET', key, 'fence') then return {'fenced'} end
if op == 'release' then
    redis.call('HDEL', key, 'owner', 'token', 'until')
    return {'released'}
end
if ARGV[5] ~= version then return {'changed'} end
-- This is durable transfer, not a side-effect receipt. The exact winner
-- is recorded before removing the old collection and never changes.
closeCollection(job, false, {})
return {'sealed', job}
`;

function positiveInteger(value: number, label: string): void {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`Invalid ${label}`);
}

function identity(value: string, label: string): void {
    if (!/^[\w.-]{1,128}$/.test(value)) throw new RangeError(`Invalid ${label}`);
}

function jobIdentity(value: string): void {
    if (!/^[\w.:-]{1,200}$/.test(value)) throw new RangeError('Invalid job identity');
}

/** Actual PR lock issued by acquireCurrentPRProcessingLock, not a surrogate worker token. */
export type AutomaticCiSpoolLease = { jobId: string; lockKey: string; lockToken: string };
type DeliveryLease = { queueQualifiedName: string; jobId: string; lockToken: string; receiptKeys: string[] };

/**
 * Storage only; admission must confirm a durable same-generation wake job
 * before accepting any append. The primary gets first opportunity to seal
 * under the regular PR lock, together with its own original work. The fallback
 * may seal only when the caller can verify the exact primary is unavailable.
 * Only the recorded winner may read under the regular PR lock. Use its normal
 * durable execution journal, cancellation/revision recheck, and retry policy
 * to gate side effects; a repeatable read is not an execution receipt.
 */
export class AutomaticCiCooldownSpool {
    constructor(private readonly redis: Pick<Redis, 'eval'>, private readonly keyPrefix = 'pr-auto-ci-cooldown:v1:') {}

    /** Scoped generation key so advertisement and proof can be committed atomically. */
    generationKey(scope: AutomaticCiSpoolScope): string {
        identity(scope.repoOwner, 'repository owner');
        identity(scope.repoName, 'repository name');
        identity(scope.generation, 'collector generation');
        positiveInteger(scope.pullRequestNumber, 'pull request number');
        if (!scope.branchName || Buffer.byteLength(scope.branchName, 'utf8') > 1024) throw new RangeError('Invalid branch');
        if ((scope.llm?.length ?? 0) > 200 || (scope.reasoningLevel?.length ?? 0) > 100) throw new RangeError('Invalid model route');
        const owner = scope.repoOwner.toLowerCase();
        const repo = scope.repoName.toLowerCase();
        const hash = createHash('sha256').update(JSON.stringify([
            owner, repo, scope.pullRequestNumber, scope.branchName, scope.llm ?? null,
            scope.reasoningLevel ?? null, scope.generation,
        ])).digest('hex');
        return this.keyPrefix + hash;
    }

    private async call(scope: AutomaticCiSpoolScope, operation: string, lease: AutomaticCiSpoolLease | AutomaticCiAppendGuard | DeliveryLease | undefined, ...args: Array<string | number>): Promise<string[]> {
        const storageKey = this.generationKey(scope);
        if (!lease) return await this.redis.eval(SPOOL_SCRIPT, 1, storageKey, operation, ...args) as string[];
        if ('indexKey' in lease) return await this.redis.eval(SPOOL_SCRIPT, 4,
            storageKey, lease.indexKey, lease.delayedKey, lease.receiptKey, operation, ...args) as string[];

        jobIdentity(lease.jobId);
        if (!lease.lockToken || Buffer.byteLength(lease.lockToken, 'utf8') > 512) throw new RangeError('Invalid PR lock token');
        if ('queueQualifiedName' in lease) {
            if (operation !== 'finish-delivery' || !lease.queueQualifiedName) throw new RangeError('Invalid queue delivery');
            const { receiptKeys } = lease;
            return await this.redis.eval(SPOOL_SCRIPT, 2 + receiptKeys.length, storageKey, `${lease.queueQualifiedName}:${lease.jobId}:lock`,
                ...receiptKeys, operation, lease.jobId, lease.lockToken, ...args) as string[];
        }
        // A continuation may share its source's PR lock. This does not change
        // the actual PR/branch/route used to derive the spool key above.
        const prefix = `lock:pr:${scope.repoOwner.toLowerCase()}:${scope.repoName.toLowerCase()}:`;
        if (!lease.lockKey.toLowerCase().startsWith(prefix)
            || !/^[1-9]\d{0,14}$/.test(lease.lockKey.slice(prefix.length))) throw new RangeError('Invalid PR lock scope');
        return await this.redis.eval(SPOOL_SCRIPT, 2, storageKey, lease.lockKey, operation, lease.jobId, lease.lockToken, ...args) as string[];
    }

    open(scope: AutomaticCiSpoolScope, schedule: AutomaticCiSpoolSchedule): Promise<Mutation> {
        return this.setSchedule(scope, schedule, 'open');
    }

    /** Caller must verify the same durable wake owner has the later wake. */
    extend(scope: AutomaticCiSpoolScope, schedule: AutomaticCiSpoolSchedule): Promise<Mutation> {
        return this.setSchedule(scope, schedule, 'extend');
    }

    private async setSchedule(scope: AutomaticCiSpoolScope, schedule: AutomaticCiSpoolSchedule, operation: 'open' | 'extend'): Promise<Mutation> {
        positiveInteger(schedule.wakeAt, 'wake time');
        jobIdentity(schedule.primaryJobId);
        jobIdentity(schedule.fallbackJobId);
        if (schedule.primaryJobId === schedule.fallbackJobId) throw new RangeError('Expected distinct scheduled jobs');
        const result = await this.call(scope, operation, undefined, schedule.wakeAt, schedule.primaryJobId, schedule.fallbackJobId,
            MAX_AUTOMATIC_CI_COOLDOWN_MS, AUTOMATIC_CI_WAKE_SLACK_MS);
        return { status: result[0] as MutationStatus };
    }

    async append(scope: AutomaticCiSpoolScope, comment: AutomaticCiSpoolComment,
        guard?: AutomaticCiAppendGuard): Promise<Mutation> {
        positiveInteger(comment.id, 'comment ID');
        positiveInteger(comment.revision, 'comment revision');
        if (Buffer.byteLength(comment.payload, 'utf8') > MAX_AUTOMATIC_CI_PAYLOAD_BYTES) return { status: 'full' };
        const result = await this.call(scope, 'append', guard, comment.id, comment.revision, comment.payload, MAX_COMMENTS, guard?.expectedIndexValue ?? '', guard?.primaryJobId ?? '', guard?.primaryScore ?? '',
            guard?.fallbackJobId ?? '', guard?.fallbackScore ?? '', scope.generation, AUTOMATIC_CI_WAKE_SLACK_MS);
        return { status: result[0] as MutationStatus };
    }

    appendGuarded(scope: AutomaticCiSpoolScope, comment: AutomaticCiSpoolComment, guard: AutomaticCiAppendGuard): Promise<Mutation> {
        return this.append(scope, comment, guard);
    }

    async withdraw(scope: AutomaticCiSpoolScope, id: number, revision: number): Promise<Mutation> {
        positiveInteger(id, 'comment ID');
        positiveInteger(revision, 'comment revision');
        const result = await this.call(scope, 'withdraw', undefined, id, revision, '', MAX_COMMENTS);
        return { status: result[0] as MutationStatus };
    }

    async claim(scope: AutomaticCiSpoolScope, lease: AutomaticCiSpoolLease, options?: {
        leaseMs?: number;
        /** Requires exact durable queue and task evidence under the current PR lease. */
        primaryState?: 'primary-unavailable' | 'primary-stopped';
    }): Promise<Claim> {
        const leaseMs = options?.leaseMs ?? MAX_LEASE_MS;
        positiveInteger(leaseMs, 'lease duration');
        if (leaseMs > MAX_LEASE_MS) throw new RangeError('Claim duration exceeds limit');
        const [status, a, b] = await this.call(scope, 'claim', lease, leaseMs, options?.primaryState ?? '');
        if (status === 'deferred') return { status, resumeAt: Number(a) };
        if (status === 'claimed') return { status, fence: Number(a), version: Number(b) };
        if (status === 'sealed' || status === 'terminal') return { status, executionJobId: a };
        return { status: status as 'missing' | 'not-ready' | 'wrong-owner' | 'busy' | 'lease-lost' | 'primary-pending' };
    }

    async release(scope: AutomaticCiSpoolScope, lease: AutomaticCiSpoolLease, fence: number): Promise<Mutation> {
        positiveInteger(fence, 'claim fence');
        const result = await this.call(scope, 'release', lease, fence);
        return { status: result[0] as MutationStatus };
    }

    async seal(scope: AutomaticCiSpoolScope, lease: AutomaticCiSpoolLease, claim: { fence: number; version: number }): Promise<Mutation> {
        positiveInteger(claim.fence, 'claim fence');
        if (!Number.isSafeInteger(claim.version) || claim.version < 0) throw new RangeError('Invalid claim version');
        const result = await this.call(scope, 'seal', lease, claim.fence, claim.version);
        return { status: result[0] as MutationStatus };
    }

    /** Non-executing disposition before queue acknowledgement, even if neither job ever gets the PR lease. */
    async finishQueueDelivery(scope: AutomaticCiSpoolScope, delivery: { queueQualifiedName: string; jobId: string; lockToken: string },
        { peerJobId, disposition, excluded, expectedHeadSha, originals = [] }: {
            peerJobId: string; disposition: 'retire' | 'withdraw' | 'handoff'; expectedHeadSha?: string;
            excluded: Array<{ id: number; throughRevision?: number }>; originals?: AutomaticCiOriginal[];
        }): Promise<void> {
        jobIdentity(peerJobId);
        const exclusions = excluded.flatMap(({ id, throughRevision }) => {
            positiveInteger(id, 'excluded comment');
            if (throughRevision !== undefined) positiveInteger(throughRevision, 'excluded revision');
            return [id, throughRevision ?? 'all'];
        });
        if (originals.length > MAX_AUTOMATIC_CI_ORIGINALS || (originals.length && (disposition !== 'handoff' || !expectedHeadSha))) {
            throw new RangeError('Invalid primary CI transfer size or disposition');
        }
        const inputs = originals.flatMap(({ id, revision, payload, receiptKey }) => {
            positiveInteger(id, 'original comment');
            positiveInteger(revision, 'original revision');
            if (Buffer.byteLength(payload, 'utf8') > MAX_AUTOMATIC_CI_PAYLOAD_BYTES
                || !/^pr-auto-ci-cooldown-receipt:v1:[a-f0-9]{64}$/.test(receiptKey)) throw new RangeError('Invalid original CI evidence');
            return [id, revision, payload];
        });
        const [status] = await this.call(scope, 'finish-delivery', { ...delivery, receiptKeys: originals.map(row => row.receiptKey) },
            peerJobId, disposition, AUTOMATIC_CI_WAKE_SLACK_MS, excluded.length, expectedHeadSha ?? '', ...exclusions, ...inputs);
        if (!['missing', 'duplicate', 'terminal', 'sealed'].includes(status)) throw new Error(`Could not finish automatic CI primary: ${status}`);
    }

    /** Durably retains the sealed overlay before delaying this same active queue job. */
    async deferExecution(scope: AutomaticCiSpoolScope, lease: AutomaticCiSpoolLease, retryAt: number): Promise<Mutation> {
        positiveInteger(retryAt, 'retry time');
        const [status] = await this.call(scope, 'defer', lease, retryAt, AUTOMATIC_CI_WAKE_SLACK_MS);
        return { status: status as MutationStatus };
    }

    /** Call only after the winning job's completion/cancellation is durably recorded. */
    async settleHandoff(scope: AutomaticCiSpoolScope, lease: AutomaticCiSpoolLease): Promise<Mutation> {
        const [status] = await this.call(scope, 'settle', lease);
        return { status: status as MutationStatus };
    }

    async readHandoff(scope: AutomaticCiSpoolScope, lease: AutomaticCiSpoolLease): Promise<Handoff> {
        const [status, ...rows] = await this.call(scope, 'read', lease);
        if (status !== 'sealed') return { status: status as 'missing' | 'not-ready' | 'wrong-owner' | 'lease-lost' | 'terminal' };
        const comments: AutomaticCiSpoolComment[] = [];
        for (let i = 0; i < rows.length; i += 3) {
            comments.push({ id: Number(rows[i]), revision: Number(rows[i + 1]), payload: rows[i + 2] });
        }
        comments.sort((a, b) => a.id - b.id);
        return { status, comments };
    }
}
