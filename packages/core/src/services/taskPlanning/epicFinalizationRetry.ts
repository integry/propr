/**
 * Recovery for epic finalizations whose required writes failed. Finalization ends with one
 * `epic_queue` / `finalized` journal event and, for `ready_to_merge` and `needs_attention`, one
 * Inbox notification (`recordEpicPRFinalization`). When either write fails, the resolved
 * finalization (its result, outcome, score and detail) is kept here as an obligation, and the
 * daemon's sweep (`src/daemon/epicFinalizationRetrySweep.ts`) records it again until every
 * required write is recorded or intentionally skipped. Both writes are deduplicated per loop
 * end, so a retry completes only what is missing.
 *
 * An obligation is released only by a retry that observed it and completed: an obligation
 * rewritten meanwhile (a later failure of the same finalization) is kept for the next sweep.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { recordEpicPRFinalization, type EpicPRFinalizationInput, type EpicPRFinalizationRecord } from './epicPRFinalization.js';

type Log = Pick<typeof logger, 'info' | 'warn' | 'error'>;

export const EPIC_FINALIZATION_RETRY_KEY = 'epic-finalization:retry';
const RETRY_BASE_DELAY_MS = 60 * 1000;
const RETRY_MAX_DELAY_MS = 30 * 60 * 1000;
/** An obligation failing this long is logged as an error on each further attempt; it is still kept. */
export const EPIC_FINALIZATION_RETRY_ALERT_AGE_MS = 24 * 60 * 60 * 1000;

const COMPARE_AND_DELETE_FIELD = `
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
    return redis.call('HDEL', KEYS[1], ARGV[1])
end
return 0
`;

const COMPARE_AND_SET_FIELD = `
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
    return 1
end
return 0
`;

/** The Lua scripts this module evaluates, exported so fakes can match them by identity. */
export const EPIC_FINALIZATION_RETRY_SCRIPTS = {
    compareAndDeleteField: COMPARE_AND_DELETE_FIELD,
    compareAndSetField: COMPARE_AND_SET_FIELD,
} as const;

/** The minimal Redis surface the obligation store needs. */
export interface EpicFinalizationRetryRedis {
    hget(key: string, field: string): Promise<string | null>;
    hset(key: string, field: string, value: string): Promise<unknown>;
    hgetall(key: string): Promise<Record<string, string>>;
    eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export interface EpicFinalizationRetry {
    /** The resolved finalization to record. */
    input: EpicPRFinalizationInput;
    attempts: number;
    /** When the finalization was first attempted; also the journal event's time. */
    firstFailedAt: number;
    nextAttemptAt: number;
}

/** One obligation per finalization: the same identity the journal and notification deduplicate on. */
export function epicFinalizationRetryField(input: Pick<EpicPRFinalizationInput, 'repository' | 'prNumber' | 'workEpoch' | 'result'>): string {
    return JSON.stringify([input.repository, input.prNumber, input.workEpoch, input.result]);
}

function parseRetry(value: string | null | undefined): EpicFinalizationRetry | null {
    if (!value) return null;
    try {
        const parsed = JSON.parse(value) as Partial<EpicFinalizationRetry>;
        const input = parsed.input as Partial<EpicPRFinalizationInput> | undefined;
        if (!input || typeof input.repository !== 'string' || typeof input.prNumber !== 'number' || !input.plan
            || typeof input.result !== 'string' || typeof input.outcome !== 'string' || typeof input.workEpoch !== 'number') return null;
        return {
            input: input as EpicPRFinalizationInput,
            attempts: Number(parsed.attempts) || 0,
            firstFailedAt: Number(parsed.firstFailedAt) || 0,
            nextAttemptAt: Number(parsed.nextAttemptAt) || 0,
        };
    } catch {
        return null;
    }
}

function backoff(attempts: number): number {
    return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));
}

async function defaultRedis(): Promise<EpicFinalizationRetryRedis> {
    const { getUltrafixStateRedis } = await import('../../webhook/checkRunHelpers.js');
    return getUltrafixStateRedis() as unknown as EpicFinalizationRetryRedis;
}

/** Records (or extends) the obligation to finish recording a finalization. Throws when it cannot be stored. */
export async function recordEpicFinalizationRetry(
    redis: EpicFinalizationRetryRedis, input: EpicPRFinalizationInput, now: number = Date.now(),
): Promise<void> {
    const field = epicFinalizationRetryField(input);
    const previous = parseRetry(await redis.hget(EPIC_FINALIZATION_RETRY_KEY, field));
    const attempts = (previous?.attempts ?? 0) + 1;
    const retry: EpicFinalizationRetry = {
        input,
        attempts,
        firstFailedAt: previous?.firstFailedAt || now,
        nextAttemptAt: now + backoff(attempts),
    };
    await redis.hset(EPIC_FINALIZATION_RETRY_KEY, field, JSON.stringify(retry));
}

export interface EpicFinalizationRecoveryRecord extends EpicPRFinalizationRecord {
    /** True when a failed write was kept as an obligation for the retry sweep. */
    retryScheduled: boolean;
}

/**
 * Records a finalization and, when a required write failed, keeps it as an obligation the retry
 * sweep completes. Never throws; when even the obligation cannot be stored, it is logged as an
 * error and `retryScheduled` is false.
 */
export async function recordEpicPRFinalizationWithRecovery(
    input: EpicPRFinalizationInput,
    { redis, database = db, now = Date.now, log = logger }: {
        redis?: EpicFinalizationRetryRedis; database?: Knex; now?: () => number; log?: Log;
    } = {},
): Promise<EpicFinalizationRecoveryRecord> {
    const record = await recordEpicPRFinalization(input, { database, now, log });
    if (record.complete) return { ...record, retryScheduled: false };
    const retryScheduled = await scheduleEpicFinalizationRetry(input, { redis, now, log });
    return { ...record, retryScheduled };
}

/** Stores the obligation for a finalization whose writes failed; false (logged) when it cannot be stored. Never throws. */
export async function scheduleEpicFinalizationRetry(
    input: EpicPRFinalizationInput,
    { redis, now = Date.now, log = logger }: { redis?: EpicFinalizationRetryRedis; now?: () => number; log?: Log } = {},
): Promise<boolean> {
    const context = { repository: input.repository, prNumber: input.prNumber, result: input.result, workEpoch: input.workEpoch };
    try {
        await recordEpicFinalizationRetry(redis ?? await defaultRedis(), input, now());
        log.info(context, 'Epic finalization was not fully recorded; scheduled a retry');
        return true;
    } catch (error) {
        log.error({ ...context, error: (error as Error).message }, 'Epic finalization was not fully recorded and its retry could not be stored');
        return false;
    }
}

export interface EpicFinalizationRetrySweepOptions {
    redis?: EpicFinalizationRetryRedis;
    database?: Knex;
    now?: () => number;
    log?: Log;
}

/**
 * Records every due finalization obligation again; returns how many were completed. A completed
 * obligation is released only while it still holds the value this sweep observed; a failed one is
 * kept with a longer backoff. An obligation that can no longer be parsed is dropped with an error.
 */
export async function sweepEpicFinalizationRetries(
    { redis, database = db, now = Date.now, log = logger }: EpicFinalizationRetrySweepOptions = {},
): Promise<number> {
    const client = redis ?? await defaultRedis();
    const entries = await client.hgetall(EPIC_FINALIZATION_RETRY_KEY);
    let completed = 0;
    for (const [field, value] of Object.entries(entries ?? {})) {
        const pending = parseRetry(value);
        if (!pending) {
            log.error({ field }, 'Dropping an epic finalization retry that cannot be read');
            await client.eval(COMPARE_AND_DELETE_FIELD, 1, EPIC_FINALIZATION_RETRY_KEY, field, value);
            continue;
        }
        const current = now();
        if (pending.nextAttemptAt > current) continue;
        const { input } = pending;
        const context = { repository: input.repository, prNumber: input.prNumber, result: input.result, workEpoch: input.workEpoch };
        let record: EpicPRFinalizationRecord;
        try {
            record = await recordEpicPRFinalization(input, { database, log, now: () => pending.firstFailedAt || current });
        } catch (error) {
            record = { journal: 'failed', notification: 'failed', complete: false };
            log.warn({ ...context, error: (error as Error).message }, 'Epic finalization retry failed');
        }
        if (record.complete) {
            await client.eval(COMPARE_AND_DELETE_FIELD, 1, EPIC_FINALIZATION_RETRY_KEY, field, value);
            log.info({ ...context, attempts: pending.attempts }, 'Epic finalization recorded by its retry');
            completed++;
            continue;
        }
        const attempts = pending.attempts + 1;
        const next: EpicFinalizationRetry = { ...pending, attempts, nextAttemptAt: current + backoff(attempts) };
        await client.eval(COMPARE_AND_SET_FIELD, 1, EPIC_FINALIZATION_RETRY_KEY, field, value, JSON.stringify(next));
        const failing = { ...context, attempts, journal: record.journal, notification: record.notification };
        if (current - pending.firstFailedAt > EPIC_FINALIZATION_RETRY_ALERT_AGE_MS) {
            log.error(failing, 'Epic finalization is still not recorded; keeping it for the next retry');
        } else {
            log.warn(failing, 'Epic finalization retry did not record every write; retrying later');
        }
    }
    return completed;
}
