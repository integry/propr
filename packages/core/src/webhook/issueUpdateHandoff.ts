import type { Redis } from 'ioredis';

type Store = Pick<Redis, 'eval' | 'get' | 'hset' | 'hmget' | 'zrangebyscore'>;

export const ISSUE_UPDATE_RETENTION_SECONDS = 7 * 24 * 60 * 60;
/** A branch without a confirmed PR outlasts post-processing, not the entire journal. */
export const ISSUE_UPDATE_PENDING_DRAIN_SECONDS = 24 * 60 * 60;
/** Final drains not yet durably handed to the redirect sweep. */
export const ISSUE_UPDATE_DRAINS_KEY = 'issue-updates:v1:drains';

// Only the field names are indexed. Keep concurrent matrix branches separate,
// trim stale hints even on busy issues, and expire the index on idle ones.
const INDEX_DRAIN = `redis.call('zremrangebyscore', KEYS[1], '-inf', ARGV[1])
redis.call('zadd', KEYS[1], ARGV[2], ARGV[3])
return redis.call('expire', KEYS[1], ARGV[4])`;

/** The worker awaits both writes before opening a PR. If its later PR-specific
 * write fails, the indexed branch drain still covers the handoff. */
export async function retainIndexedDrain(redis: Store, issueKey: string, field: string, version: string) {
    await redis.hset(ISSUE_UPDATE_DRAINS_KEY, field, version);
    const now = Date.now();
    const ttl = ISSUE_UPDATE_RETENTION_SECONDS;
    await redis.eval(INDEX_DRAIN, 1, `${issueKey}:draining`, now, now + ttl * 1000, field, ttl);
}

function coversUpdate(raw: string | null, time: number, now: number): boolean {
    if (!raw) return false;
    try {
        const drain = JSON.parse(raw) as { since: number; owedAt: number; pr?: number; branch?: string };
        const seconds = drain.pr ? ISSUE_UPDATE_RETENTION_SECONDS : ISSUE_UPDATE_PENDING_DRAIN_SECONDS;
        return !!(drain.pr || drain.branch) && time >= drain.since && now - drain.owedAt <= seconds * 1000;
    } catch {
        return false; // The sweep removes malformed records.
    }
}

/**
 * The completion label may already be visible while the PR pointer write
 * is being retried. Only an unexpired drain for this issue and checkpoint
 * can bridge that gap. The index is a hint, never evidence by itself.
 */
export async function pendingIssueHandoff(redis: Store, issueKey: string, time: number) {
    const now = Date.now();
    const fields = await redis.zrangebyscore(`${issueKey}:draining`, now, '+inf');
    if (fields.length) {
        const drains = await redis.hmget(ISSUE_UPDATE_DRAINS_KEY, ...fields);
        if (drains.some(raw => coversUpdate(raw, time, now))) return true;
    }
    // A concurrent sweep publishes the pointer before removing its drain.
    // Re-read it after the evidence check; RECORD then orders us with publication.
    return !!await redis.get(`${issueKey}:pr`);
}
