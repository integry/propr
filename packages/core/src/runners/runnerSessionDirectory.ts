import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { runnerSessionHolderKey, type RunnerSessionHolderRecord } from '@propr/shared';
import type { RunnerFenceClaim, RunnerFenceQueue, RunnerFenceSchedule } from './runnerSessionFences.js';

/**
 * Which API process holds each runner's session, so a worker in any process
 * can find the session it needs. The holder writes the record when the
 * runner authenticates, refreshes it while the session lives (it expires on
 * its own when the holder dies), and removes it, only if it is still its own,
 * when the session ends.
 */
/** What a refresh found: the session's own record (now extended), none, or another session's. */
export type RunnerSessionRefresh = 'refreshed' | 'absent' | 'superseded';

export interface RunnerSessionDirectory {
    /** Records a newly authenticated session as the runner's, replacing any older one. */
    claim(record: RunnerSessionHolderRecord, ttlMs: number): Promise<void>;
    /** Records the session only when no record exists; false when another session's record is there. */
    claimIfAbsent(record: RunnerSessionHolderRecord, ttlMs: number): Promise<boolean>;
    /** Extends the record's lifetime when it is still `sessionId`'s. */
    refresh(runnerId: string, sessionId: string, ttlMs: number): Promise<RunnerSessionRefresh>;
    /** Removes the record when it is still `sessionId`'s. */
    release(runnerId: string, sessionId: string): Promise<void>;
    lookup(runnerId: string): Promise<RunnerSessionHolderRecord | null>;
}

/** How long a holder record lives without a refresh. */
export const RUNNER_SESSION_RECORD_TTL_MS = 60_000;
/** How often the holder refreshes its records. */
export const RUNNER_SESSION_RECORD_REFRESH_MS = 20_000;

function parseRecord(raw: string | null): RunnerSessionHolderRecord | null {
    if (!raw) return null;
    try {
        const value = JSON.parse(raw) as Partial<RunnerSessionHolderRecord>;
        if (typeof value.runnerId !== 'string' || typeof value.sessionId !== 'string' || typeof value.url !== 'string'
            || typeof value.holder !== 'string') return null;
        return value as RunnerSessionHolderRecord;
    } catch {
        return null;
    }
}

const REFRESH_IF_OWNED = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, record = pcall(cjson.decode, raw)
if not ok or record.sessionId ~= ARGV[1] then return -1 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

const DELETE_IF_OWNED = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, record = pcall(cjson.decode, raw)
if not ok or record.sessionId ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

type DirectoryRedis = Pick<Redis, 'get' | 'set' | 'eval'>;

/** The directory over the instance Redis. */
export function createRedisRunnerSessionDirectory(redis: DirectoryRedis): RunnerSessionDirectory {
    return {
        async claim(record, ttlMs) {
            await redis.set(runnerSessionHolderKey(record.runnerId), JSON.stringify(record), 'PX', Math.max(1, Math.round(ttlMs)));
        },
        async claimIfAbsent(record, ttlMs) {
            const result = await redis.set(runnerSessionHolderKey(record.runnerId), JSON.stringify(record), 'PX', Math.max(1, Math.round(ttlMs)), 'NX');
            return result === 'OK';
        },
        async refresh(runnerId, sessionId, ttlMs) {
            const result = Number(await redis.eval(REFRESH_IF_OWNED, 1, runnerSessionHolderKey(runnerId), sessionId, String(Math.max(1, Math.round(ttlMs)))));
            return result === 1 ? 'refreshed' : result === 0 ? 'absent' : 'superseded';
        },
        async release(runnerId, sessionId) {
            await redis.eval(DELETE_IF_OWNED, 1, runnerSessionHolderKey(runnerId), sessionId);
        },
        async lookup(runnerId) {
            return parseRecord(await redis.get(runnerSessionHolderKey(runnerId)));
        },
    };
}

/** A directory in this process's memory, for a single process and for tests. */
export function createMemoryRunnerSessionDirectory(now: () => number = Date.now): RunnerSessionDirectory & { records: Map<string, { record: RunnerSessionHolderRecord; expiresAt: number }> } {
    const records = new Map<string, { record: RunnerSessionHolderRecord; expiresAt: number }>();
    const live = (runnerId: string) => {
        const entry = records.get(runnerId);
        if (entry && entry.expiresAt <= now()) records.delete(runnerId);
        return records.get(runnerId);
    };
    return {
        records,
        async claim(record, ttlMs) { records.set(record.runnerId, { record: { ...record }, expiresAt: now() + ttlMs }); },
        async claimIfAbsent(record, ttlMs) {
            if (live(record.runnerId)) return false;
            records.set(record.runnerId, { record: { ...record }, expiresAt: now() + ttlMs });
            return true;
        },
        async refresh(runnerId, sessionId, ttlMs) {
            const entry = live(runnerId);
            if (!entry) return 'absent';
            if (entry.record.sessionId !== sessionId) return 'superseded';
            entry.expiresAt = now() + ttlMs;
            return 'refreshed';
        },
        async release(runnerId, sessionId) {
            if (live(runnerId)?.record.sessionId === sessionId) records.delete(runnerId);
        },
        async lookup(runnerId) { return live(runnerId)?.record ?? null; },
    };
}

const FENCE_SCHEDULE_KEY = 'propr:runner-session-fences';
/** Deadlines by which a live session's holder must have refreshed it (see `createRedisRunnerSessionWatch`). */
const SESSION_WATCH_KEY = 'propr:runner-session-watch';

const COMPLETE_IF_DUE = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if score and tonumber(score) <= tonumber(ARGV[2]) then redis.call('ZREM', KEYS[1], ARGV[1]) return 1 end
return 0
`;

// KEYS: the fence schedule, the fence's claim, the runner's session holder record.
// Replies {token, claimed at (Redis TIME, ms)}, or false.
const CLAIM_FENCE = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score or tonumber(score) > tonumber(ARGV[2]) then return false end
if redis.call('EXISTS', KEYS[2]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return false end
local t = redis.call('TIME')
redis.call('SET', KEYS[2], ARGV[3], 'PX', ARGV[4])
return {ARGV[3], tostring(t[1] * 1000 + math.floor(t[2] / 1000))}
`;

const CANCEL_UNCLAIMED_FENCE = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
`;

const FINISH_CLAIMED_FENCE = `
if redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[2])
if ARGV[3] == '1' then redis.call('ZREM', KEYS[1], ARGV[1]) end
return 1
`;

type ScheduleRedis = Pick<Redis, 'zadd' | 'zrem' | 'zrangebyscore' | 'eval'>;

/** Deadlines per runner in a sorted set of the instance Redis. */
function createRedisDeadlineSchedule(redis: ScheduleRedis, key: string): RunnerFenceSchedule {
    return {
        async schedule(runnerId, dueAt) {
            await redis.zadd(key, dueAt, runnerId);
        },
        async cancel(runnerId) {
            await redis.zrem(key, runnerId);
        },
        async due(now) {
            return redis.zrangebyscore(key, '-inf', now);
        },
        async complete(runnerId, now) {
            await redis.eval(COMPLETE_IF_DUE, 1, key, runnerId, String(now));
        },
    };
}

/**
 * Fences owed to runners whose session ended, in the instance Redis, so a
 * fence is still carried out when the API process that scheduled it restarts.
 * Claiming a fence and cancelling it are atomic with each other and with the
 * runner's session holder record (see `RunnerFenceQueue`).
 */
export function createRedisRunnerFenceSchedule(redis: ScheduleRedis, key: string = FENCE_SCHEDULE_KEY): RunnerFenceQueue {
    const deadlines = createRedisDeadlineSchedule(redis, key);
    const claimKey = (runnerId: string) => `${key}:claim:${runnerId}`;
    return {
        schedule: deadlines.schedule,
        due: deadlines.due,
        async cancel(runnerId) {
            return Number(await redis.eval(CANCEL_UNCLAIMED_FENCE, 2, key, claimKey(runnerId), runnerId)) === 1 ? 'cancelled' : 'fencing';
        },
        async claim(runnerId, now, holdMs): Promise<RunnerFenceClaim | null> {
            const token = randomUUID();
            const result = await redis.eval(CLAIM_FENCE, 3, key, claimKey(runnerId), runnerSessionHolderKey(runnerId),
                runnerId, String(now), token, String(Math.max(1, Math.round(holdMs))));
            if (!Array.isArray(result) || result[0] !== token) return null;
            const claimedAt = Number(result[1]);
            if (!Number.isFinite(claimedAt)) throw new Error('The fence claim did not report its time');
            return { token, claimedAt };
        },
        async finish(runnerId, token) {
            await redis.eval(FINISH_CLAIMED_FENCE, 2, key, claimKey(runnerId), runnerId, token, '1');
        },
        async release(runnerId, token) {
            await redis.eval(FINISH_CLAIMED_FENCE, 2, key, claimKey(runnerId), runnerId, token, '0');
        },
    };
}

/**
 * The watch over live sessions, in the instance Redis: while a session lives
 * its holder keeps pushing the runner's deadline forward. A holder that dies
 * without ending its sessions (killed, crashed) stops doing so; the deadline
 * passes and any surviving or restarted API process marks the runner
 * disconnected and schedules its fence.
 */
export function createRedisRunnerSessionWatch(redis: ScheduleRedis): RunnerFenceSchedule {
    return createRedisDeadlineSchedule(redis, SESSION_WATCH_KEY);
}
