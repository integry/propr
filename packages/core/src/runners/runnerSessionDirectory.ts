import type { Redis } from 'ioredis';
import { runnerSessionHolderKey, type RunnerSessionHolderRecord } from '@propr/shared';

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

/**
 * Fences owed to runners whose session ended, in the instance Redis, so a
 * fence is still carried out when the API process that scheduled it restarts.
 */
export function createRedisRunnerFenceSchedule(redis: Pick<Redis, 'zadd' | 'zrem' | 'zrangebyscore' | 'eval'>, key: string = FENCE_SCHEDULE_KEY) {
    return {
        async schedule(runnerId: string, dueAt: number): Promise<void> {
            await redis.zadd(key, dueAt, runnerId);
        },
        async cancel(runnerId: string): Promise<void> {
            await redis.zrem(key, runnerId);
        },
        async due(now: number): Promise<string[]> {
            return redis.zrangebyscore(key, '-inf', now);
        },
        async complete(runnerId: string, now: number): Promise<void> {
            await redis.eval(COMPLETE_IF_DUE, 1, key, runnerId, String(now));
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
export function createRedisRunnerSessionWatch(redis: Pick<Redis, 'zadd' | 'zrem' | 'zrangebyscore' | 'eval'>) {
    return createRedisRunnerFenceSchedule(redis, SESSION_WATCH_KEY);
}
