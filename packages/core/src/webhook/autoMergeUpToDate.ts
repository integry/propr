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
import { getCheckRunsStatusForRepo, getCurrentPRHead, getUltrafixStateRedis } from './checkRunHelpers.js';
import type { recordAutoMergeDecisionEvent } from '../services/autoMergeGate.js';
import type { AutoMergeDecision } from '../workflow/autoMergePolicy.js';
import { deferForRetry, type UpToDateRedis } from './autoMergeUpToDateRetry.js';
import { claimTurn, leaveTurn, settleFailedUpdateTurn, keys, RELEASE_IF_OWNER_SCRIPT, ELIGIBLE_TTL_SECONDS, UPDATE_TURN_TTL_SECONDS } from './autoMergeUpdateTurn.js';
export { autoMergeUpdateTurnKey, autoMergeRepositoryOwnershipKey, ELIGIBLE_TTL_SECONDS, UPDATE_TURN_TTL_SECONDS } from './autoMergeUpdateTurn.js';
export type { UpToDateRedis } from './autoMergeUpToDateRetry.js';
import { recordDecision } from './autoMergeUpToDateDecision.js';
import { handleUpdateConflict } from './autoMergeUpToDateConflict.js';
import { prepareConfirmedBoundProof, confirmBoundDispatch, discardBoundProof, enrollBoundUpdate, admitBoundConflict, releaseBoundTurnIfOwned, type BoundReviewProofDependencies, type BoundUpdateOwnership, type BoundUpdateProof } from './boundCleanBranchUpdate.js';
import { BRANCH_UPDATE_PENDING_MS, MARKER_TTL_SECONDS, readMarker, recentUpdates, countUpdate, durableUpdateEnabled, reservePendingUpdate, renewPendingUpdateTurn, definiteUpdateRejection, restorePriorPendingUpdate, type BranchUpdateMarker, type PendingUpdateIntent } from './autoMergeUpdateIntent.js';
export { BRANCH_UPDATE_PENDING_MS } from './autoMergeUpdateIntent.js';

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
    /** Confirm the failing CI evidence is still on the current PR head before releasing its turn. */
    confirmCurrentHead?: (target: Pick<UpToDateTarget, 'owner' | 'repo' | 'prNumber' | 'headSha'>) => Promise<boolean>;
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
    /** Update-only attempt on an old head whose CI is not ready. Never release its turn on a current-head comparison. */
    updateBeforeCi?: true;
    /** Renew the serialization lease before a branch mutation. */
    confirmMergeOwnership?: MergeOwnershipCheck;
    /** Internal repository lease token, bound to the durable pending update receipt. */
    mergeOwnershipToken?: string;
    /** Polling owns its retry lifecycle; do not enroll this attempt in the independent sweep. */
    retryViaPolling?: boolean;
    /** Recheck polling or early-update admission for the particular follow-up about to run. */
    confirmPollAdmission?: (action: 'update-branch' | 'handle-conflict') => Promise<boolean>;
    /** A retained exact-head review must have genuine clean-tree provenance before an update. */
    preserveBoundReview?: boolean;
    log?: Log;
}

/** `up_to_date`: the head contains the latest base commit and may merge. Anything else: do not merge this head. */
export type UpToDateOutcome = 'up_to_date' | 'updated' | 'waiting';
export type UpToDateSettings = NonNullable<AutoMergeDecision['upToDate']>;

/**
 * How long the repository's comparison-through-merge ownership survives when
 * its holder dies mid-operation; a live holder releases it when the merge
 * attempt finishes.
 */
export const MERGE_OWNERSHIP_TTL_SECONDS = 5 * 60;

/** Renew the key's TTL only while it still holds the caller's token. */
const RENEW_IF_OWNER_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('expire', KEYS[1], ARGV[2])
end
return 0
`;

function defaultRedis(deps: UpToDateDependencies): UpToDateRedis {
    return deps.redis ?? (getUltrafixStateRedis() as unknown as UpToDateRedis);
}

async function defaultOctokit(deps: UpToDateDependencies): Promise<UpToDateOctokit> {
    return deps.octokit ?? (await getAuthenticatedOctokit() as unknown as UpToDateOctokit);
}

async function defaultChecksFailed(owner: string, repo: string, ref: string): Promise<boolean> {
    return (await getCheckRunsStatusForRepo(owner, repo, ref)).anyFailed;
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

type FailedUpdateEvidence = { baseSha?: string; now: number; intent?: PendingUpdateIntent };

async function settleFailedDispatch(definitive: boolean, target: UpToDateTarget, seen: FailedUpdateEvidence, deps: UpToDateDependencies): Promise<boolean> {
    const redis = defaultRedis(deps);
    const { baseSha, now } = seen;
    if (seen.intent) {
        if (!definitive) {
            await recordDecision(target, 'waiting_branch_update_pending', { action: 'waiting', baseSha,
                detail: 'the update response was not confirmed; waiting for GitHub to publish the new head' }, deps);
            await deferForRetry(redis, target, now);
            return false;
        }
        if (seen.intent.previousRaw) {
            // A retry can be rejected just as its previous uncertain update is
            // accepted. Keep that older receipt until its head is observed.
            if (await restorePriorPendingUpdate(redis, target, seen.intent)) await deferForRetry(redis, target, now);
            return false;
        }
        if (!target.mergeOwnershipToken || !await settleFailedUpdateTurn(redis, target, seen.intent.raw, target.mergeOwnershipToken)) return false;
    } else if (target.preserveBoundReview && target.mergeOwnershipToken) {
        const k = keys(target.owner, target.repo, target.prNumber);
        const ownership = { key: k.merging, token: target.mergeOwnershipToken, turnKey: k.turn,
            eligibleKey: k.eligible, seenKey: k.seen(target.prNumber) };
        // A late legacy rejection must not release a successor's turn even
        // when the same PR number has already acquired another merge lease.
        return await releaseBoundTurnIfOwned(redis, ownership, target.prNumber) !== 'stale';
    } else await leaveTurn(redis, target);
    return true;
}

async function handleUpdateFailure(
    error: unknown, target: UpToDateTarget, seen: FailedUpdateEvidence, deps: UpToDateDependencies,
): Promise<UpToDateOutcome> {
    const { baseSha, now } = seen;
    const log = target.log ?? logger;
    const redis = defaultRedis(deps);
    const err = error as { status?: number; message?: string; response?: { data?: { message?: string } } };
    const message = err.response?.data?.message || err.message || 'unknown error';
    if (!await settleFailedDispatch(definiteUpdateRejection(error), target, seen, deps)) return 'waiting';
    if (err.status === 422 && /expected head sha|head ref/i.test(message)) {
        // The head moved; its own CI and the sweep re-evaluate the new head.
        log.info({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: message }, 'PR head moved before the branch update; skipping');
        await deferForRetry(redis, target, now);
        return 'waiting';
    }
    if (err.status === 422 && /conflict/i.test(message)) {
        if (target.confirmPollAdmission && !await target.confirmPollAdmission('handle-conflict')) return 'waiting';
        if (target.confirmMergeOwnership && !await target.confirmMergeOwnership()) {
            await deferForRetry(redis, target, now);
            return 'waiting';
        }
        return handleUpdateConflict(target, baseSha, deps);
    }
    await recordDecision(target, 'waiting_branch_update_failed', { action: 'waiting', detail: message, baseSha }, deps);
    await deferForRetry(redis, target, now);
    return 'waiting';
}

type ComparedUpdate = { redis: UpToDateRedis; octokit: UpToDateOctokit; now: number; comparison: { behindBy: number; baseSha?: string } };

async function waitForBoundProof(target: UpToDateTarget, { redis, now, comparison: { baseSha } }: ComparedUpdate,
    deps: UpToDateDependencies, ownership?: BoundUpdateOwnership): Promise<UpToDateOutcome> {
    if (ownership && await releaseBoundTurnIfOwned(redis, ownership, target.prNumber) === 'stale') return 'waiting';
    // Admission may have changed during the proof read; do not enroll work for a peer or a stopped poll.
    if (await target.isForeignBranchUpdate?.()) return 'waiting';
    if (target.confirmPollAdmission && !await target.confirmPollAdmission('update-branch')) return 'waiting';
    await recordDecision(target, 'waiting_base_comparison_unavailable', { action: 'waiting', baseSha,
        detail: 'the reviewed-head clean merge trial or durable dispatch proof could not be verified; no branch update was sent' }, deps);
    await deferForRetry(redis, target, now);
    return 'waiting';
}

async function existingUpdateWait(target: UpToDateTarget, state: { now: number; redis: UpToDateRedis }, deps: UpToDateDependencies): Promise<boolean> {
    const { owner, repo, prNumber, headSha } = target;
    const { now, redis } = state;
    const marker = (await readMarker(redis, keys(owner, repo, prNumber).marker, target.updateBeforeCi))?.marker;
    // Another evaluator may have just updated this branch between the CI
    // observation and acquisition of the repository lock. Do not restart CI
    // on that newly produced head, even if the base has moved in the meantime.
    if (target.updateBeforeCi && marker && marker.fromHead !== headSha) return true;
    if (marker && marker.fromHead === headSha && now - marker.requestedAt < BRANCH_UPDATE_PENDING_MS) {
        await recordDecision(target, 'waiting_branch_update_pending', { action: 'waiting', baseSha: marker.baseSha }, deps);
        await deferForRetry(redis, target, now);
        return true;
    }

    return false;
}

async function admitBranchUpdate(target: UpToDateTarget, redis: UpToDateRedis, now: number, ownership?: BoundUpdateOwnership): Promise<boolean> {
    if (target.confirmPollAdmission && !await target.confirmPollAdmission('update-branch')) {
        if (target.preserveBoundReview && ownership) await releaseBoundTurnIfOwned(redis, ownership, target.prNumber);
        else if (!target.confirmMergeOwnership || await target.confirmMergeOwnership()) await leaveTurn(redis, target);
        return false;
    }
    if (target.confirmMergeOwnership && !await target.confirmMergeOwnership()) {
        await deferForRetry(redis, target, now);
        return false;
    }
    if (await redis.get(keys(target.owner, target.repo, target.prNumber).turn) !== String(target.prNumber)) {
        await deferForRetry(redis, target, now);
        return false;
    }
    return true;
}

type DurableComparedUpdate = ComparedUpdate & { settings: UpToDateSettings };

/** A known-unsent request cannot leave dispatch provenance; an uncertain Redis
 * reservation itself remains conservative. Recheck live admission after all
 * marker/budget reads, then bind the exact proof and ownership in the reservation CAS. */
async function reserveDurableIntent(target: UpToDateTarget, { redis, settings, comparison: { baseSha } }: DurableComparedUpdate,
    now: number, proof?: BoundUpdateProof): Promise<PendingUpdateIntent | null> {
    try {
        await deferForRetry(redis, target, now);
        return await reservePendingUpdate(redis, target, { settings, baseSha, now,
            ...(proof && { proof: { ...proof.reservationGuard, confirm: () => confirmBoundDispatch(target, proof) } }),
        });
    } catch (error) {
        if (proof) await discardBoundProof(proof, target);
        throw error;
    }
}

async function requestBranchUpdate(target: UpToDateTarget, input: DurableComparedUpdate,
    deps: UpToDateDependencies, ownership?: BoundUpdateOwnership): Promise<UpToDateOutcome> {
    const { settings, comparison: { baseSha }, redis, octokit } = input;
    const preparation = target.preserveBoundReview ? await prepareConfirmedBoundProof({ target, baseSha, ownership, redis, client: octokit, deps: deps.boundReviewProof }) : null;
    if (preparation?.kind === 'conflict') {
        return await admitBoundConflict(target, redis, ownership) ? handleUpdateConflict(target, baseSha, deps) : 'waiting';
    }
    const proof = preparation?.proof;
    if (target.preserveBoundReview && !proof) return waitForBoundProof(target, input, deps, ownership);
    const durable = durableUpdateEnabled(target, settings);
    const now = durable ? (deps.now ?? Date.now)() : input.now;
    // Keep the durable sweep obligation before accepting the mutation.
    const intent = durable ? await reserveDurableIntent(target, input, now, proof) : null;
    if (durable && !intent) {
        if (proof) {
            await discardBoundProof(proof, target);
            return waitForBoundProof(target, input, deps, ownership);
        }
        return 'waiting';
    }
    return dispatchBranchUpdate(target, input, deps, { now, intent, proof });
}

async function dispatchBranchUpdate(target: UpToDateTarget, input: ComparedUpdate, deps: UpToDateDependencies,
    dispatch: { now: number; intent: PendingUpdateIntent | null; proof?: BoundUpdateProof }): Promise<UpToDateOutcome> {
    const { now, intent, proof } = dispatch;
    const { owner, repo, prNumber, headSha } = target;
    const { comparison, redis, octokit } = input;
    const { baseSha } = comparison;
    const k = keys(owner, repo, prNumber);
    try {
        await octokit.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch', {
            owner, repo, pull_number: prNumber, expected_head_sha: headSha,
        });
    } catch (error) {
        // A transport failure may have dispatched the update. Keep its exact
        // proof and durable witness until genuine reconciliation.
        if (proof && definiteUpdateRejection(error)) await discardBoundProof(proof, target);
        if (!intent) await countUpdate(redis, k.updates, now);
        return handleUpdateFailure(error, target, { baseSha, now, ...(intent && { intent }) }, deps);
    }
    if (intent) await renewPendingUpdateTurn(redis, target, intent.raw);
    else {
        // Legacy opt-off behavior: account for the response and record the update.
        await countUpdate(redis, k.updates, now);
        await redis.eval(RENEW_IF_OWNER_SCRIPT, 1, k.turn, String(prNumber), UPDATE_TURN_TTL_SECONDS);
        await redis.set(k.marker, JSON.stringify({ fromHead: headSha, baseSha, requestedAt: now } satisfies BranchUpdateMarker), 'EX', MARKER_TTL_SECONDS);
    }
    await recordDecision(target, 'updated_branch', {
        action: 'branch_updated', baseSha, detail: `head was ${comparison.behindBy} commit(s) behind ${target.baseRef}`,
    }, deps);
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
    settings: UpToDateSettings,
    deps: UpToDateDependencies = {},
    ownership?: BoundUpdateOwnership,
): Promise<UpToDateOutcome> {
    const { owner, repo, prNumber } = target;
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
    if (target.confirmMergeOwnership && !await target.confirmMergeOwnership()) {
        await deferForRetry(redis, target, now);
        return 'waiting';
    }
    if (comparison.behindBy === 0) {
        if (target.updateBeforeCi) return 'waiting';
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

    if (await existingUpdateWait(target, { now, redis }, deps)) return 'waiting';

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

    if (target.preserveBoundReview && ownership) {
        if (!await enrollBoundUpdate(redis, ownership, prNumber, ELIGIBLE_TTL_SECONDS)) return 'waiting';
    } else {
        await redis.zadd(k.eligible, prNumber, String(prNumber));
        await redis.set(k.seen(prNumber), String(now), 'EX', ELIGIBLE_TTL_SECONDS);
    }
    const turn = await claimTurn(redis, octokit, target);
    if (!turn.claimed) {
        await recordDecision(target, 'waiting_branch_update_serialized', { action: 'waiting', baseSha, detail: `waiting for ${turn.waitingFor}` }, deps);
        // The holder's progress produces no event for this PR: the sweep retries it.
        await deferForRetry(redis, target, now);
        return 'waiting';
    }

    if (!await admitBranchUpdate(target, redis, now, ownership)) return 'waiting';
    return requestBranchUpdate(target, { settings, comparison, now, redis, octokit }, deps, ownership);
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
    settings: UpToDateSettings,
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
        let outcome = await ensureUpToDateBeforeMerge(
            { ...target, confirmMergeOwnership: stillOwned, mergeOwnershipToken: token }, settings, deps,
            { key: k.merging, token, turnKey: k.turn, eligibleKey: k.eligible, seenKey: k.seen(target.prNumber) },
        );
        if (outcome === 'up_to_date' && !target.updateBeforeCi) {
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

/** Update a behind old head through exactly the same repository/turn serializer, never merge it. */
export function updateBranchBeforeCi(
    target: UpToDateTarget, settings: UpToDateSettings, deps: UpToDateDependencies = {},
): Promise<UpToDateOutcome> {
    return mergeWhenUpToDate({ ...target, updateBeforeCi: true }, settings, async () => {}, deps);
}

/**
 * Called when CI does not allow merging yet. For a PR whose branch ProPR
 * updated, records that it waits for CI on the updated head. The turn is kept but
 * not renewed, so it still expires an hour after the update if CI never settles;
 * failed blocking checks end the turn so the next PR can be updated. Returns
 * true when this is an updated head (or its marker could not be read), so an
 * early update cannot restart its still-running CI.
 */
export async function noteCiWaitAfterBranchUpdate(
    target: Omit<UpToDateTarget, 'baseRef'>,
    deps: UpToDateDependencies = {},
): Promise<boolean> {
    const log = target.log ?? logger;
    try {
        const redis = defaultRedis(deps);
        const k = keys(target.owner, target.repo, target.prNumber);
        const snapshot = await readMarker(redis, k.marker, true);
        // No update, or the update has not produced a new head yet.
        if (!snapshot || snapshot.marker.fromHead === target.headSha) return false;
        const { marker, raw } = snapshot;
        if (await (deps.checksFailed ?? defaultChecksFailed)(target.owner, target.repo, target.headSha)) {
            const current = deps.confirmCurrentHead ?? (async pr => await getCurrentPRHead(pr.owner, pr.repo, pr.prNumber) === pr.headSha);
            if (!await current(target) || !await settleFailedUpdateTurn(redis, target, raw)) return true;
            await recordDecision(target, 'waiting_for_ci_updated_head', {
                action: 'waiting', baseSha: marker.baseSha, detail: 'blocking checks failed on the updated head',
            }, deps);
            return true;
        }
        await recordDecision(target, 'waiting_for_ci_updated_head', { action: 'waiting', baseSha: marker.baseSha }, deps);
    } catch (error) {
        log.warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (error as Error).message }, 'Failed to note CI wait after a branch update');
    }
    return true;
}
