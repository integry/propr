/**
 * `auto_merge.require_up_to_date`: merge-queue-like behaviour for ProPR's own
 * auto-merge. A candidate that passed every other gate but whose head does not
 * contain the latest base commit is updated through GitHub's update-branch API
 * instead of merged; the check-run and sweep paths re-evaluate it once CI has
 * run on the updated head.
 *
 * Per repository only one PR is brought up to date at a time (the oldest
 * eligible one holds a turn until its updated head merges, fails CI or the
 * turn expires an hour after its last branch update), and each PR gets at most `max_branch_updates_per_hour`
 * updates per hour, so a busy base branch cannot cause an update loop.
 *
 * Independently of the update turn, {@link mergeWhenUpToDate} serialises
 * ProPR's comparison-through-merge per repository, so two current heads cannot
 * both be found up to date against the same base and then merge together. The
 * ownership is renewed while its holder works and checked again right before
 * the merge; a holder that lost it does not merge and compares again later.
 *
 * A candidate this feature defers (waiting for a turn, for the ownership, for an
 * update or its rate limit) is recorded for retry, so the auto-merge sweep
 * re-evaluates it even when no further check event arrives and the PR is not a
 * plan PR (see `autoMergeUpToDateRetry.ts`).
 */
import { randomUUID } from 'node:crypto';
import logger from '../utils/logger.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { getCheckRunsStatusForRepo, getUltrafixStateRedis } from './checkRunHelpers.js';
import type { recordAutoMergeDecisionEvent } from '../services/autoMergeGate.js';
import { deferForRetry, type UpToDateRedis } from './autoMergeUpToDateRetry.js';
export type { UpToDateRedis } from './autoMergeUpToDateRetry.js';
import { recordDecision } from './autoMergeUpToDateDecision.js';

import { prepareConfirmedBoundProof, discardBoundProof, releaseBoundTurnIfOwned, type BoundReviewProofDependencies, type BoundUpdateOwnership } from './boundCleanBranchUpdate.js';

type Log = Pick<typeof logger, 'info' | 'warn' | 'debug'>;

export interface UpToDateOctokit {
    request(route: string, params?: Record<string, unknown>): Promise<{ data: unknown }>;
    graphql?<T>(query: string, params: Record<string, unknown>): Promise<T>;
}

export interface UpToDateDependencies {
    redis?: UpToDateRedis;
    octokit?: UpToDateOctokit;
    now?: () => number;
    recordDecision?: typeof recordAutoMergeDecisionEvent;
    /** Queue the opt-in automatic conflict resolution; `queued` is false when it is disabled or refused. */
    queueConflictResolution?: (input: { owner: string; repo: string; prNumber: number }) => Promise<{ queued: boolean; reason?: string }>;
    /** Whether blocking checks failed on a head; defaults to the repository-aware check summary. */
    checksFailed?: (owner: string, repo: string, ref: string) => Promise<boolean>;
    /** How often a live holder renews its merge ownership; defaults to a third of its TTL. */
    ownershipRenewIntervalMs?: number;
    /** Inject only the durable witness store in synthetic bound-update fixtures. */
    boundReviewProof?: BoundReviewProofDependencies;
}

export interface UpToDateTarget {
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    baseRef: string;
    /** True only when the authenticated PR is assigned to another instance by the opt-in origin registry. */
    isForeignBranchUpdate?: () => Promise<boolean>;
    /** Polling owns its retry lifecycle; do not enroll this attempt in the independent sweep. */
    retryViaPolling?: boolean;
    /** Recheck polling admission for the particular follow-up about to run. */
    confirmPollAdmission?: (action: 'update-branch' | 'handle-conflict') => Promise<boolean>;
    /** A retained exact-head review must have genuine clean-tree provenance before an update. */
    preserveBoundReview?: boolean;
    log?: Log;
}

/** `up_to_date`: the head contains the latest base commit and may merge. Anything else: do not merge this head. */
export type UpToDateOutcome = 'up_to_date' | 'updated' | 'waiting';

const KEY_PREFIX = 'auto-merge:up-to-date';
const HOUR_MS = 60 * 60_000;
/** A requested update that has not produced a new head yet is not requested again for this long. */
export const BRANCH_UPDATE_PENDING_MS = 10 * 60_000;
/**
 * How long the repository's update turn survives after its holder's last
 * successful branch update. Only that progress renews it: observing the same
 * head still waiting for CI does not, so a stalled PR cannot keep the turn.
 */
export const UPDATE_TURN_TTL_SECONDS = 60 * 60;
/** How long a behind PR stays eligible for the turn without being re-evaluated. */
export const ELIGIBLE_TTL_SECONDS = 10 * 60;
/**
 * How long the repository's comparison-through-merge ownership survives when
 * its holder dies mid-operation; a live holder releases it when the merge
 * attempt finishes.
 */
export const MERGE_OWNERSHIP_TTL_SECONDS = 5 * 60;
const MARKER_TTL_SECONDS = 24 * 60 * 60;

interface BranchUpdateMarker {
    fromHead: string;
    baseSha?: string;
    requestedAt: number;
}

/** Renew the key's TTL only while it still holds the caller's token. */
const RENEW_IF_OWNER_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('expire', KEYS[1], ARGV[2])
end
return 0
`;
/** Delete the key only while it still holds the caller's token. */
const RELEASE_IF_OWNER_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
end
return 0
`;

const repoKey = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();
const keys = (owner: string, repo: string, prNumber?: number) => {
    const scope = repoKey(owner, repo);
    return {
        turn: `${KEY_PREFIX}:turn:${scope}`,
        merging: `${KEY_PREFIX}:merging:${scope}`,
        eligible: `${KEY_PREFIX}:eligible:${scope}`,
        seen: (pr: number | string) => `${KEY_PREFIX}:seen:${scope}#${pr}`,
        updates: `${KEY_PREFIX}:updates:${scope}#${prNumber}`,
        marker: `${KEY_PREFIX}:marker:${scope}#${prNumber}`,
    };
};

export function autoMergeUpdateTurnKey(owner: string, repo: string): string {
    return keys(owner, repo).turn;
}

export function autoMergeRepositoryOwnershipKey(owner: string, repo: string): string {
    return keys(owner, repo).merging;
}

function defaultRedis(deps: UpToDateDependencies): UpToDateRedis {
    return deps.redis ?? (getUltrafixStateRedis() as unknown as UpToDateRedis);
}

async function defaultOctokit(deps: UpToDateDependencies): Promise<UpToDateOctokit> {
    return deps.octokit ?? (await getAuthenticatedOctokit() as unknown as UpToDateOctokit);
}

async function defaultQueueConflictResolution(input: { owner: string; repo: string; prNumber: number }): Promise<{ queued: boolean; reason?: string }> {
    // Loaded lazily: the detector pulls in queue and settings modules the merge path does not otherwise need.
    const { maybeQueueConflictResolution } = await import('./mergeConflictAutoResolve.js');
    const result = await maybeQueueConflictResolution({
        owner: input.owner, repoName: input.repo, prNumber: input.prNumber, trigger: 'auto_merge',
        redisClient: getUltrafixStateRedis() as never, correlationId: randomUUID(),
    });
    // A resolution already queued for this conflict state is as good as a new one.
    return { queued: result.outcome === 'queued' || result.reason === 'already_queued', reason: result.reason };
}

async function defaultChecksFailed(owner: string, repo: string, ref: string): Promise<boolean> {
    return (await getCheckRunsStatusForRepo(owner, repo, ref)).anyFailed;
}

function parseJson<T>(raw: string | null): T | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

async function readMarker(redis: UpToDateRedis, key: string): Promise<BranchUpdateMarker | null> {
    const marker = parseJson<BranchUpdateMarker>(await redis.get(key));
    return marker && typeof marker.fromHead === 'string' && Number.isFinite(marker.requestedAt) ? marker : null;
}

async function recentUpdates(redis: UpToDateRedis, key: string, now: number): Promise<number[]> {
    const stored = parseJson<unknown>(await redis.get(key));
    return Array.isArray(stored) ? stored.filter((at): at is number => typeof at === 'number' && now - at < HOUR_MS && at <= now) : [];
}

async function countUpdate(redis: UpToDateRedis, key: string, now: number): Promise<void> {
    const updates = [...await recentUpdates(redis, key, now), now];
    await redis.set(key, JSON.stringify(updates), 'EX', HOUR_MS / 1000);
}

/** Give up the repository turn if this PR holds it, and leave the eligible set. */
async function leaveTurn(redis: UpToDateRedis, target: UpToDateTarget): Promise<void> {
    const k = keys(target.owner, target.repo, target.prNumber);
    if (await redis.get(k.turn) === String(target.prNumber)) await redis.del(k.turn);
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

async function compareWithBase(octokit: UpToDateOctokit, target: UpToDateTarget): Promise<{ behindBy: number; baseSha?: string }> {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
        owner: target.owner, repo: target.repo, basehead: `${target.baseRef}...${target.headSha}`,
    });
    const comparison = data as { behind_by?: unknown; base_commit?: { sha?: unknown } };
    if (typeof comparison.behind_by !== 'number' || !Number.isInteger(comparison.behind_by) || comparison.behind_by < 0) {
        throw new Error('comparison did not report behind_by');
    }
    return { behindBy: comparison.behind_by, ...(typeof comparison.base_commit?.sha === 'string' ? { baseSha: comparison.base_commit.sha } : {}) };
}

/** Whether this PR may take (or already holds) the repository's update turn; returns the PR it waits for otherwise. */
async function claimTurn(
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
        if (await redis.get(k.turn) === holder) await redis.del(k.turn);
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

async function handleUpdateFailure(
    error: unknown, target: UpToDateTarget, seen: { baseSha?: string; now: number }, deps: UpToDateDependencies,
): Promise<UpToDateOutcome> {
    const { baseSha, now } = seen;
    const log = target.log ?? logger;
    const redis = defaultRedis(deps);
    const err = error as { status?: number; message?: string; response?: { data?: { message?: string } } };
    const message = err.response?.data?.message || err.message || 'unknown error';
    await leaveTurn(redis, target);
    if (err.status === 422 && /expected head sha|head ref/i.test(message)) {
        // The head moved; its own CI and the sweep re-evaluate the new head.
        log.info({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: message }, 'PR head moved before the branch update; skipping');
        await deferForRetry(redis, target, now);
        return 'waiting';
    }
    if (err.status === 422 && /conflict/i.test(message)) {
        if (target.confirmPollAdmission && !await target.confirmPollAdmission('handle-conflict')) return 'waiting';
        let resolution: { queued: boolean; reason?: string } = { queued: false };
        try {
            resolution = await (deps.queueConflictResolution ?? defaultQueueConflictResolution)(target);
        } catch (queueError) {
            log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (queueError as Error).message }, 'Failed to queue conflict resolution for a behind PR');
        }
        // The resolver already logged the verified peer ownership. Do not turn
        // that skip into a local waiting decision or GitHub comment.
        if (resolution.reason === 'foreign_pr_origin') return 'waiting';
        const detail = resolution.queued
            ? 'automatic merge-conflict resolution was queued'
            : `automatic merge-conflict resolution did not start${resolution.reason ? ` (${resolution.reason})` : ''}`;
        await recordDecision(target, 'waiting_branch_update_conflict', { action: 'waiting', detail, baseSha, comment: !resolution.queued }, deps);
        return 'waiting';
    }
    await recordDecision(target, 'waiting_branch_update_failed', { action: 'waiting', detail: message, baseSha }, deps);
    await deferForRetry(redis, target, now);
    return 'waiting';
}

type ComparedUpdate = { redis: UpToDateRedis; octokit: UpToDateOctokit; now: number; comparison: { behindBy: number; baseSha?: string } };

async function waitForBoundProof(target: UpToDateTarget, { redis, now, comparison: { baseSha } }: ComparedUpdate,
    deps: UpToDateDependencies, ownership?: BoundUpdateOwnership): Promise<UpToDateOutcome> {
    if (ownership) await releaseBoundTurnIfOwned(redis, ownership, target.prNumber);
    // Admission may have changed during the proof read; do not enroll work for a peer or a stopped poll.
    if (await target.isForeignBranchUpdate?.()) return 'waiting';
    if (target.confirmPollAdmission && !await target.confirmPollAdmission('update-branch')) return 'waiting';
    await recordDecision(target, 'waiting_base_comparison_unavailable', { action: 'waiting', baseSha,
        detail: 'the reviewed-head clean merge trial or durable dispatch proof could not be verified; no branch update was sent' }, deps);
    await deferForRetry(redis, target, now);
    return 'waiting';
}

async function dispatchComparedUpdate(target: UpToDateTarget, seen: ComparedUpdate, deps: UpToDateDependencies, ownership?: BoundUpdateOwnership): Promise<UpToDateOutcome> {
    const { owner, repo, prNumber, headSha } = target;
    const { redis, octokit, now, comparison } = seen;
    const { baseSha } = comparison;
    const k = keys(owner, repo, prNumber);
    if (target.confirmPollAdmission && !await target.confirmPollAdmission('update-branch')) {
        if (target.preserveBoundReview && ownership) await releaseBoundTurnIfOwned(redis, ownership, target.prNumber);
        else await leaveTurn(redis, target);
        return 'waiting';
    }
    const proof = target.preserveBoundReview ? await prepareConfirmedBoundProof({ target, baseSha, ownership, redis, client: octokit, deps: deps.boundReviewProof }) : null;
    if (target.preserveBoundReview && !proof) return waitForBoundProof(target, seen, deps, ownership);
    try {
        await octokit.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch', {
            owner, repo, pull_number: prNumber, expected_head_sha: headSha,
        });
    } catch (error) {
        const status = (error as { status?: number }).status;
        // A transport failure may have dispatched the update. Keep its exact
        // proof and durable witness until genuine reconciliation.
        if (proof && (status === 403 || status === 422)) await discardBoundProof(proof, target);
        await countUpdate(redis, k.updates, now);
        return handleUpdateFailure(error, target, { baseSha, now }, deps);
    }
    await countUpdate(redis, k.updates, now);
    // Progress: the turn now lasts an hour from this update. A turn that already
    // expired (and may have been taken over) is not renewed.
    if (await redis.get(k.turn) === String(prNumber)) await redis.expire(k.turn, UPDATE_TURN_TTL_SECONDS);
    await redis.set(k.marker, JSON.stringify({ fromHead: headSha, baseSha, requestedAt: now } satisfies BranchUpdateMarker), 'EX', MARKER_TTL_SECONDS);
    await recordDecision(target, 'updated_branch', {
        action: 'branch_updated', baseSha, detail: `head was ${comparison.behindBy} commit(s) behind ${target.baseRef}`,
    }, deps);
    // A repository without CI produces no check event for the updated head.
    await deferForRetry(redis, target, now);
    return 'updated';
}

/**
 * Called when an auto-merge candidate passed every other gate and the policy
 * requires an up-to-date branch. Only `up_to_date` allows merging this head.
 * The comparison is only as fresh as the base it saw: callers that go on to
 * merge must hold the repository's merge ownership, as {@link mergeWhenUpToDate} does.
 */
export async function ensureUpToDateBeforeMerge(
    target: UpToDateTarget,
    settings: { maxBranchUpdatesPerHour: number },
    deps: UpToDateDependencies = {},
    ownership?: BoundUpdateOwnership,
): Promise<UpToDateOutcome> {
    const { owner, repo, prNumber, headSha } = target;
    const redis = defaultRedis(deps);
    const octokit = await defaultOctokit(deps);
    const now = (deps.now ?? Date.now)();
    const k = keys(owner, repo, prNumber);

    let comparison: { behindBy: number; baseSha?: string };
    try {
        comparison = await compareWithBase(octokit, target);
    } catch (error) {
        await recordDecision(target, 'waiting_base_comparison_unavailable', { action: 'waiting', detail: (error as Error).message }, deps);
        await deferForRetry(redis, target, now);
        return 'waiting';
    }
    const { baseSha } = comparison;
    if (comparison.behindBy === 0) {
        await leaveTurn(redis, target);
        await redis.del(k.marker);
        return 'up_to_date';
    }

    // Only the behind-branch update path consumes this opt-in receipt. Unknown
    // ownership keeps existing behavior; GitHub writes and update turns belong to the owner.
    if (await target.isForeignBranchUpdate?.()) {
        (target.log ?? logger).debug({ owner, repo, prNumber, reason: 'foreign_pr_origin' }, 'Skipping peer-owned PR branch update');
        return 'waiting';
    }

    const marker = await readMarker(redis, k.marker);
    if (marker && marker.fromHead === headSha && now - marker.requestedAt < BRANCH_UPDATE_PENDING_MS) {
        await recordDecision(target, 'waiting_branch_update_pending', { action: 'waiting', baseSha: marker.baseSha }, deps);
        await deferForRetry(redis, target, now);
        return 'waiting';
    }

    // A rate-limited PR is not eligible, so it cannot hold up younger PRs.
    if ((await recentUpdates(redis, k.updates, now)).length >= settings.maxBranchUpdatesPerHour) {
        await leaveTurn(redis, target);
        await recordDecision(target, 'waiting_branch_update_rate_limited', {
            action: 'waiting', baseSha, detail: `at most ${settings.maxBranchUpdatesPerHour} branch update(s) per hour`,
        }, deps);
        await deferForRetry(redis, target, now);
        return 'waiting';
    }

    if (target.preserveBoundReview && !ownership) return waitForBoundProof(target, { redis, octokit, now, comparison }, deps);

    await redis.zadd(k.eligible, prNumber, String(prNumber));
    await redis.set(k.seen(prNumber), String(now), 'EX', ELIGIBLE_TTL_SECONDS);
    const turn = await claimTurn(redis, octokit, target);
    if (!turn.claimed) {
        await recordDecision(target, 'waiting_branch_update_serialized', { action: 'waiting', baseSha, detail: `waiting for ${turn.waitingFor}` }, deps);
        // The holder's progress produces no event for this PR: the sweep retries it.
        await deferForRetry(redis, target, now);
        return 'waiting';
    }

    return dispatchComparedUpdate(target, { redis, octokit, now, comparison }, deps, ownership);

}

/**
 * Asks whether the caller still owns the repository's merge ownership, renewing
 * it when it does. A merge callback calls it right before the merge request.
 */
export type MergeOwnershipCheck = () => Promise<boolean>;

/**
 * Compare the head with the latest base and, when it is current, run `merge`,
 * all while holding the repository's merge ownership: another ProPR candidate
 * in this repository can neither compare nor merge until this merge attempt
 * finished, so it compares against the base this merge produced. The ownership
 * is renewed (token-checked) while the attempt runs; `merge` receives a check
 * it must pass right before merging. When the ownership was lost (it expired
 * and may have been taken over, so the comparison may be stale) nothing merges:
 * the candidate is deferred and a later evaluation reacquires the ownership and
 * compares again. A candidate that finds the ownership taken is deferred too.
 * Returns `up_to_date` when `merge` ran without its ownership check refusing.
 * The retry entry of a merged PR is settled by the sweep, which finds it closed.
 */
export async function mergeWhenUpToDate(
    target: UpToDateTarget,
    settings: { maxBranchUpdatesPerHour: number },
    merge: (stillOwned: MergeOwnershipCheck) => Promise<void>,
    deps: UpToDateDependencies = {},
): Promise<UpToDateOutcome> {
    const log = target.log ?? logger;
    const redis = defaultRedis(deps);
    const now = deps.now ?? Date.now;
    const k = keys(target.owner, target.repo, target.prNumber);
    const token = `${target.prNumber}:${randomUUID()}`;
    if (!await redis.set(k.merging, token, 'EX', MERGE_OWNERSHIP_TTL_SECONDS, 'NX')) {
        const holder = (await redis.get(k.merging))?.split(':')[0];
        log.debug({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, holder },
            'Another auto-merge in this repository is comparing or merging; waiting');
        await recordDecision(target, 'waiting_branch_update_serialized', {
            action: 'waiting', detail: `waiting for the auto-merge of ${holder ? `PR #${holder}` : 'another PR'} to finish`,
        }, deps);
        // The holder's merge produces no event for this PR: the sweep retries it.
        await deferForRetry(redis, target, now());
        return 'waiting';
    }

    let lost = false;
    const stillOwned: MergeOwnershipCheck = async () => {
        if (lost) return false;
        try {
            lost = Number(await redis.eval(RENEW_IF_OWNER_SCRIPT, 1, k.merging, token, MERGE_OWNERSHIP_TTL_SECONDS)) !== 1;
        } catch (error) {
            // Unknown ownership is treated as lost: the merge must not rely on a stale comparison.
            log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (error as Error).message },
                'Failed to confirm auto-merge ownership');
            lost = true;
        }
        return !lost;
    };
    // Renew while the comparison and the merge are in flight; a failed renewal only marks the ownership lost.
    const renewal = setInterval(() => { void stillOwned(); }, deps.ownershipRenewIntervalMs ?? MERGE_OWNERSHIP_TTL_SECONDS * 1000 / 3);
    renewal.unref?.();
    try {
        let outcome = await ensureUpToDateBeforeMerge(target, settings, deps, { key: k.merging, token, turnKey: k.turn });
        if (outcome === 'up_to_date') {
            // The comparison is valid only while nobody else could have merged since.
            let refused = !await stillOwned();
            if (!refused) {
                // The callback's own last check decides; a renewal failing after it confirmed does not undo a sent merge.
                await merge(async () => {
                    const owned = await stillOwned();
                    refused = !owned;
                    return owned;
                });
            }
            if (refused) {
                outcome = 'waiting';
                log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber },
                    'Auto-merge ownership was lost before the merge; not merging, the PR is compared again later');
                await recordDecision(target, 'waiting_branch_update_serialized', {
                    action: 'waiting', detail: 'the merge ownership expired before the merge; comparing again with the latest base',
                }, deps);
                await deferForRetry(redis, target, now());
            }
        }
        return outcome;
    } finally {
        clearInterval(renewal);
        try {
            // Only our own ownership is released; an expired one may have been taken over.
            await redis.eval(RELEASE_IF_OWNER_SCRIPT, 1, k.merging, token);
        } catch (error) {
            log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (error as Error).message },
                'Failed to release auto-merge ownership; it expires on its own');
        }
    }
}

/**
 * Called when CI does not allow merging yet. For a PR whose branch ProPR
 * updated, records that it waits for CI on the updated head. The turn is kept but
 * not renewed, so it still expires an hour after the update if CI never settles;
 * failed blocking checks end the turn so the next PR can be updated.
 */
export async function noteCiWaitAfterBranchUpdate(
    target: Omit<UpToDateTarget, 'baseRef'>,
    deps: UpToDateDependencies = {},
): Promise<void> {
    const log = target.log ?? logger;
    try {
        const redis = defaultRedis(deps);
        const k = keys(target.owner, target.repo, target.prNumber);
        const marker = await readMarker(redis, k.marker);
        // No update, or the update has not produced a new head yet.
        if (!marker || marker.fromHead === target.headSha) return;
        if (await (deps.checksFailed ?? defaultChecksFailed)(target.owner, target.repo, target.headSha)) {
            await leaveTurn(redis, { ...target, baseRef: '' });
            await redis.del(k.marker);
            await recordDecision(target, 'waiting_for_ci_updated_head', {
                action: 'waiting', baseSha: marker.baseSha, detail: 'blocking checks failed on the updated head',
            }, deps);
            return;
        }
        await recordDecision(target, 'waiting_for_ci_updated_head', { action: 'waiting', baseSha: marker.baseSha }, deps);
    } catch (error) {
        log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (error as Error).message }, 'Failed to note CI wait after a branch update');
    }
}
