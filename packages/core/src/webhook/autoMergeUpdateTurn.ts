import type { UpToDateOctokit, UpToDateTarget } from './autoMergeUpToDate.js';
import type { UpToDateRedis } from './autoMergeUpToDateRetry.js';

const KEY_PREFIX = 'auto-merge:up-to-date';
/**
 * How long the repository's update turn survives after its holder's last
 * successful branch update. Only that progress renews it: observing the same
 * head still waiting for CI does not, so a stalled PR cannot keep the turn.
 */
export const UPDATE_TURN_TTL_SECONDS = 60 * 60;
/** How long a behind PR stays eligible for the turn without being re-evaluated. */
export const ELIGIBLE_TTL_SECONDS = 10 * 60;

/** Delete the key only while it still holds the caller's token. */
export const RELEASE_IF_OWNER_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
end
return 0
`;

const repoKey = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();
export const keys = (owner: string, repo: string, prNumber?: number) => {
    const scope = repoKey(owner, repo);
    return {
        turn: `${KEY_PREFIX}:turn:${scope}`,
        merging: `${KEY_PREFIX}:merging:${scope}`,
        eligible: `${KEY_PREFIX}:eligible:${scope}`,
        seen: (pr: number | string) => `${KEY_PREFIX}:seen:${scope}#${pr}`,
        updates: `${KEY_PREFIX}:updates:${scope}#${prNumber}`,
        marker: `${KEY_PREFIX}:marker:${scope}#${prNumber}`,
        last: `${KEY_PREFIX}:last:${scope}#${prNumber}`,
    };
};

export function autoMergeUpdateTurnKey(owner: string, repo: string): string {
    return keys(owner, repo).turn;
}

export function autoMergeRepositoryOwnershipKey(owner: string, repo: string): string {
    return keys(owner, repo).merging;
}

/** Give up the repository turn if this PR holds it, and leave the eligible set. */
export async function leaveTurn(redis: UpToDateRedis, target: UpToDateTarget): Promise<void> {
    const k = keys(target.owner, target.repo, target.prNumber);
    await redis.eval(RELEASE_IF_OWNER_SCRIPT, 1, k.turn, String(target.prNumber));
    await redis.zrem(k.eligible, String(target.prNumber));
    await redis.del(k.seen(target.prNumber));
}

/** The oldest (lowest-numbered) PR that was recently found eligible for an update. */
async function oldestEligible(redis: UpToDateRedis, owner: string, repo: string): Promise<number | null> {
    const k = keys(owner, repo);
    for (const member of await redis.zrange(k.eligible, 0, -1)) {
        if (await redis.get(k.seen(member))) return Number(member);
        await redis.zrem(k.eligible, member);
    }
    return null;
}

async function isPullRequestOpen(octokit: UpToDateOctokit, owner: string, repo: string, prNumber: number): Promise<boolean> {
    try {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: prNumber });
        return (data as { state?: string }).state === 'open';
    } catch {
        // Unknown: keep the turn rather than let two updates race.
        return true;
    }
}

/** Whether this PR may take (or already holds) the repository's update turn; returns the PR it waits for otherwise. */
export async function claimTurn(
    redis: UpToDateRedis, octokit: UpToDateOctokit, target: UpToDateTarget,
): Promise<{ claimed: true } | { claimed: false; waitingFor: string }> {
    const k = keys(target.owner, target.repo, target.prNumber);
    const me = String(target.prNumber);
    const holder = await redis.get(k.turn);
    // Holding the turn already does not renew it; only a successful update does.
    if (holder === me) return { claimed: true };
    if (holder) {
        if (await isPullRequestOpen(octokit, target.owner, target.repo, Number(holder))) return { claimed: false, waitingFor: `PR #${holder}` };
        // The holder was merged or closed outside ProPR; its turn is over.
        await redis.eval(RELEASE_IF_OWNER_SCRIPT, 1, k.turn, holder);
        await redis.zrem(k.eligible, holder);
        await redis.del(k.seen(holder));
    }
    const oldest = await oldestEligible(redis, target.owner, target.repo);
    if (oldest !== null && oldest !== target.prNumber) return { claimed: false, waitingFor: `PR #${oldest} (older)` };
    const acquired = await redis.set(k.turn, me, 'EX', UPDATE_TURN_TTL_SECONDS, 'NX');
    if (!acquired) return { claimed: false, waitingFor: `PR #${await redis.get(k.turn) ?? '?'}` };
    // The holder is no longer waiting for a turn.
    await redis.zrem(k.eligible, me);
    return { claimed: true };
}

/**
 * A failed CI observer is outside the comparison/update lease. Release only
 * the marker it actually read, never a newer request or a turn a concurrent
 * update is about to renew. A definitely rejected request can instead settle
 * under its own exact lease. The lease check and all cleanup are one operation.
 */
const SETTLE_FAILED_UPDATE_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
local lease = redis.call('get', KEYS[2])
if (ARGV[3] == '' and lease) or (ARGV[3] ~= '' and lease ~= ARGV[3]) then return 0 end
if redis.call('get', KEYS[3]) == ARGV[2] then redis.call('del', KEYS[3]) end
redis.call('del', KEYS[1])
redis.call('zrem', KEYS[4], ARGV[2])
redis.call('del', KEYS[5])
return 1
`;

export async function settleFailedUpdateTurn(redis: UpToDateRedis, target: Omit<UpToDateTarget, 'baseRef'>, expectedMarker: string, ownershipToken = ''): Promise<boolean> {
    const k = keys(target.owner, target.repo, target.prNumber);
    return Number(await redis.eval(SETTLE_FAILED_UPDATE_SCRIPT, 5,
        k.marker, k.merging, k.turn, k.eligible, k.seen(target.prNumber), expectedMarker, String(target.prNumber), ownershipToken)) === 1;
}
