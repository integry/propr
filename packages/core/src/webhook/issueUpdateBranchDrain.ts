import type { Redis } from 'ioredis';
import type { IssueUpdateTarget } from './issueUpdates.js';
import { key } from './issueUpdateRecord.js';
import { ISSUE_UPDATE_DRAINS_KEY, retainIndexedDrain } from './issueUpdateHandoff.js';

type Store = Pick<Redis, 'eval' | 'get' | 'hset' | 'hdel' | 'hmget' | 'zrangebyscore'>;
export type PollDrain = { polling?: { body: string | null; retryCommentId?: number; contextCommentIds?: number[] } };
export type DrainObligation = PollDrain & { target: IssueUpdateTarget; pr?: number; branch?: string; publicationTaskId?: string; since: number; applied: string[]; owedAt: number };
/** The task that retained a branch drain and, once verified, the PR it opened. */
export type DrainPublication = { taskId?: string; pr?: number };

// Releases a retained obligation only if it is still the version being
// settled: a concurrent writer may have replaced it with one still owed.
const HDEL_IF_UNCHANGED = `if redis.call('hget', KEYS[1], ARGV[1]) == ARGV[2] then return redis.call('hdel', KEYS[1], ARGV[1]) end; return 0`;
export const releaseIfUnchanged = (redis: Pick<Redis, 'eval'>, hash: string, field: string, version: string) =>
    redis.eval(HDEL_IF_UNCHANGED, 1, hash, field, version);
export const pendingDrainField = (target: IssueUpdateTarget, branch: string) => `${key(target)}|branch:${branch}`;

/**
 * Retains the final drain before post-processing can open a PR for `branch`,
 * so updates arriving after the last agent checkpoint stay owed to whatever PR
 * is opened even if the worker cannot record the drain afterwards. The worker
 * must not proceed to open a PR when this fails.
 */
export async function retainIssueUpdateDrain(redis: Store, target: IssueUpdateTarget,
    drain: PollDrain & { branch: string; publicationTaskId?: string; since: number; applied: Iterable<string>; owedAt?: number }): Promise<void> {
    const obligation: DrainObligation = { polling: drain.polling, target, branch: drain.branch, publicationTaskId: drain.publicationTaskId, since: drain.since, applied: [...drain.applied], owedAt: drain.owedAt ?? Date.now() };
    await retainIndexedDrain(redis, key(target), pendingDrainField(target, drain.branch), JSON.stringify(obligation));
}

const PROMOTE_EXACT_DRAIN = `if redis.call('hget', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('hset', KEYS[1], ARGV[1], ARGV[3]); return 1`;

async function ownBranchDrain(redis: Store, target: IssueUpdateTarget, branch: string, taskId: string) {
    const field = pendingDrainField(target, branch);
    const [raw] = await redis.hmget(ISSUE_UPDATE_DRAINS_KEY, field);
    if (!raw) return null;
    const drain = JSON.parse(raw) as DrainObligation;
    return drain.publicationTaskId === taskId && drain.branch === branch ? { field, raw, drain } : null;
}

/** Only an independently verified publication receipt can unlock this task's
 * drain. Keep the existing indexed field so late issue updates stay covered. */
export async function promoteIssueUpdatePublication(redis: Store, target: IssueUpdateTarget,
    branch: string, publication: { taskId: string; pr: number }): Promise<void> {
    const owned = await ownBranchDrain(redis, target, branch, publication.taskId);
    if (!owned || owned.drain.pr !== undefined) return;
    const exact = { ...owned.drain, pr: publication.pr };
    await redis.eval(PROMOTE_EXACT_DRAIN, 1, ISSUE_UPDATE_DRAINS_KEY, owned.field, owned.raw, JSON.stringify(exact));
}

/** Releases a drain retained for a branch on which no PR was opened. With a
 * publication task, only that task's drain (unpromoted or promoted to `pr`) is released. */
export async function releaseIssueUpdateDrain(redis: Store, target: IssueUpdateTarget, branch: string, publication: DrainPublication = {}): Promise<void> {
    if (!publication.taskId) {
        await redis.hdel(ISSUE_UPDATE_DRAINS_KEY, pendingDrainField(target, branch));
        return;
    }
    const owned = await ownBranchDrain(redis, target, branch, publication.taskId);
    if (owned && (owned.drain.pr === undefined || owned.drain.pr === publication.pr)) await releaseIfUnchanged(redis, ISSUE_UPDATE_DRAINS_KEY, owned.field, owned.raw);
}
