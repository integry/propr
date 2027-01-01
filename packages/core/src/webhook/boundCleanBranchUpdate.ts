import { randomUUID } from 'node:crypto';
import logger from '../utils/logger.js';
import { recordCleanBranchDispatch, discardCleanBranchDispatch } from './cleanBranchDispatchStore.js';
import { cleanTrialMarker, discardUnsentCleanProof, observedCleanTrial } from './cleanBranchUpdateProof.js';
import type { UpToDateRedis } from './autoMergeUpToDateRetry.js';

const TRIAL_QUERY = `query BoundReviewMergeTrial($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) { nameWithOwner pullRequest(number:$number) {
    state isDraft mergeable headRefOid baseRefOid baseRefName headRepository { nameWithOwner }
    potentialMergeCommit { tree { oid } parents(first:2) { nodes { oid } } }
  } }
}`;

type ProofTarget = { owner: string; repo: string; prNumber: number; headSha: string; baseRef: string };
type DispatchTarget = ProofTarget & { isForeignBranchUpdate?: () => Promise<boolean>; confirmPollAdmission?: (action: 'update-branch' | 'handle-conflict') => Promise<boolean>; confirmMergeOwnership?: () => Promise<boolean>; log?: Pick<typeof logger, 'warn'> };
export interface BoundUpdateOwnership { key: string; token: string; turnKey: string; eligibleKey: string; seenKey: string }
export interface BoundReviewProofDependencies {
    recordDispatch?: typeof recordCleanBranchDispatch;
    discardDispatch?: typeof discardCleanBranchDispatch;
}
export interface BoundUpdateProof {
    /** Exact raw proof included in durable intent's atomic reservation. */
    reservationGuard: { key: string; value: string };
    /** Last check immediately before sending the expected-head-pinned mutation. */
    confirm(): Promise<boolean>;
    /** Only when the attempt was not sent, or GitHub definitively refused it. */
    discard(): Promise<void>;
}

interface TrialPR {
    state?: string; isDraft?: boolean; mergeable?: string;
    headRefOid?: string; baseRefOid?: string; baseRefName?: string;
    headRepository?: { nameWithOwner?: string } | null;
    potentialMergeCommit?: { tree: { oid: string }; parents: { nodes: { oid: string }[] } } | null;
}
interface TrialClient { graphql?<T>(query: string, params: Record<string, unknown>): Promise<T> }
type BoundTrial = { kind: 'conflict' } | { kind: 'clean'; base: string; tree: string };
export type BoundUpdatePreparation = { kind: 'conflict' } | { kind: 'ready'; proof: BoundUpdateProof };

async function readBoundTrial(client: TrialClient, target: ProofTarget, baseSha: string): Promise<BoundTrial | null> {
    if (!client.graphql) return null;
    const { owner, repo, prNumber, headSha, baseRef } = target;
    const result = await client.graphql<{ repository?: { nameWithOwner?: string; pullRequest?: TrialPR | null } | null }>(TRIAL_QUERY, { owner, repo, number: prNumber });
    const repository = `${owner}/${repo}`.toLowerCase();
    const pr = result?.repository?.pullRequest;
    if (result?.repository?.nameWithOwner?.toLowerCase() !== repository || pr?.headRepository?.nameWithOwner?.toLowerCase() !== repository
        || pr.state !== 'OPEN' || pr.isDraft !== false || pr.headRefOid !== headSha
        || pr.baseRefOid !== baseSha || pr.baseRefName !== baseRef) return null;
    return classifyBoundTrial(pr, headSha, baseSha);
}

function classifyBoundTrial(pr: TrialPR, headSha: string, baseSha: string): BoundTrial | null {
    // Conflict is an affirmative observation about this exact open candidate,
    // not the absence of a clean trial. UNKNOWN, inconsistent or incomplete
    // responses must still fail closed.
    if (pr.mergeable === 'CONFLICTING' && pr.potentialMergeCommit === null) return { kind: 'conflict' };
    if (pr.mergeable !== 'MERGEABLE') return null;
    const trial = observedCleanTrial({ headRefOid: headSha, baseRefOid: baseSha, potentialMergeCommit: pr.potentialMergeCommit });
    return trial ? { kind: 'clean', ...trial } : null;
}

// Atomically maintain the exact repository turn and merge-owner fence. An
// ambiguous older attempt at the same head may still produce a commit; never
// replace its tree/base witness with a different one. Identical proof can be
// shared, but its original marker identity must remain intact.
const STORE_TRIAL = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then return false end
local prior = redis.call('GET', KEYS[3])
if prior then
    local ok, parsed = pcall(cjson.decode, prior)
    if not ok or type(parsed) ~= 'table' or parsed.base ~= ARGV[3] or parsed.tree ~= ARGV[4] then return false end
    return prior
end
redis.call('SET', KEYS[3], ARGV[5], 'EX', ARGV[6])
return ARGV[5]
`;
const CONFIRM_TRIAL = `
if redis.call('GET', KEYS[1]) == ARGV[1] and redis.call('GET', KEYS[2]) == ARGV[2] and redis.call('GET', KEYS[3]) == ARGV[3] then return 1 end
return 0
`;

/** Prepare the same signed-tree provenance consumed by matchCleanBranchReview
 * before a bound review's normal require_up_to_date update can be dispatched. */
async function prepareBoundUpdateProof(input: {
    target: ProofTarget; baseSha?: string; ownership?: BoundUpdateOwnership;
    redis: Pick<UpToDateRedis, 'eval'>; client: TrialClient; deps?: BoundReviewProofDependencies;
}): Promise<BoundUpdatePreparation | null> {
    const { target, baseSha, ownership, redis, client, deps } = input;
    if (!baseSha || !ownership) return null;
    const trial = await readBoundTrial(client, target, baseSha);
    if (!trial || trial.kind === 'conflict') return trial;
    const { owner, repo, prNumber, headSha } = target;
    const repository = `${owner}/${repo}`;
    const attemptId = `bound-clean:${randomUUID()}`;
    const marker = cleanTrialMarker({ repository, prNumber, head: headSha }, { base: trial.base, tree: trial.tree }, attemptId);
    const discardWitness = () => (deps?.discardDispatch ?? discardCleanBranchDispatch)(attemptId);
    // As with the clean sweep, an absent/expired Redis witness for a known
    // dispatch must never make that update look like an ordinary manual head.
    await (deps?.recordDispatch ?? recordCleanBranchDispatch)({ attemptId, repository, prNumber, parent: headSha, base: trial.base });
    let observed: unknown;
    try {
        observed = await redis.eval(STORE_TRIAL, 3, ownership.key, ownership.turnKey, marker.key,
            ownership.token, String(prNumber), trial.base, trial.tree, marker.value, 90 * 86400);
    } catch (error) {
        // No request was sent. CAS cleanup is safe even if an EVAL reply was lost.
        await discardUnsentCleanProof(redis, marker, discardWitness).catch(() => undefined);
        throw error;
    }
    if (typeof observed !== 'string' || !observed) {
        await discardUnsentCleanProof(redis, marker, discardWitness);
        return null;
    }
    return { kind: 'ready', proof: {
        reservationGuard: { key: marker.key, value: observed },
        confirm: async () => Number(await redis.eval(CONFIRM_TRIAL, 3, ownership.key, ownership.turnKey, marker.key,
            ownership.token, String(prNumber), observed)) === 1,
        discard: () => observed === marker.value ? discardUnsentCleanProof(redis, marker, discardWitness) : discardWitness(),
    } };
}

/** Bound evaluations use their unique merge-owner token as the seen receipt.
 * Enrollment is fenced too: a suspended former owner cannot reinsert itself. */
export async function enrollBoundUpdate(redis: Pick<UpToDateRedis, 'eval'>, ownership: BoundUpdateOwnership, prNumber: number, ttlSeconds: number): Promise<boolean> {
    return Number(await redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        redis.call('ZADD', KEYS[2], ARGV[2], ARGV[2])
        redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[3])
        return 1
    `, 3, ownership.key, ownership.eligibleKey, ownership.seenKey, ownership.token, String(prNumber), ttlSeconds)) === 1;
}

/** Withdraw this exact enrollment and its retained turn atomically, even when
 * the turn expired during the proof read. Never delete a replacement owner's
 * or a newer enrollment's receipt. Only 'released' authorizes conflict work. */
export async function releaseBoundTurnIfOwned(redis: Pick<UpToDateRedis, 'eval'>, ownership: BoundUpdateOwnership, prNumber: number): Promise<'released' | 'withdrawn' | 'stale'> {
    const status = Number(await redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        local seen = redis.call('GET', KEYS[4])
        if seen and seen ~= ARGV[1] then return 0 end
        redis.call('ZREM', KEYS[3], ARGV[2])
        redis.call('DEL', KEYS[4])
        if redis.call('GET', KEYS[2]) == ARGV[2] then
            redis.call('DEL', KEYS[2])
            return 1
        end
        return 2
    `, 4, ownership.key, ownership.turnKey, ownership.eligibleKey, ownership.seenKey, ownership.token, String(prNumber)));
    return status === 1 ? 'released' : status === 2 ? 'withdrawn' : 'stale';
}

export async function admitBoundConflict(target: DispatchTarget, redis: Pick<UpToDateRedis, 'eval'>, ownership?: BoundUpdateOwnership): Promise<boolean> {
    if (!ownership) return false;
    const admitted = !await target.isForeignBranchUpdate?.()
        && (!target.confirmPollAdmission || await target.confirmPollAdmission('handle-conflict'))
        && (!target.confirmMergeOwnership || await target.confirmMergeOwnership());
    // Re-check the exact owner after asynchronous admission, and release the
    // ineligible turn even when polling/peer admission no longer allows work.
    const released = await releaseBoundTurnIfOwned(redis, ownership, target.prNumber);
    return admitted && released === 'released';
}

export async function discardBoundProof(proof: BoundUpdateProof, target: DispatchTarget): Promise<void> {
    await proof.discard().catch(error => (target.log ?? logger).warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (error as Error).message }, 'Could not confirm cleanup of unsent bound clean-branch proof'));
}

export async function confirmBoundDispatch(target: DispatchTarget, proof: BoundUpdateProof): Promise<boolean> {
    if (await target.isForeignBranchUpdate?.()) return false;
    if (target.confirmPollAdmission && !await target.confirmPollAdmission('update-branch')) return false;
    if (target.confirmMergeOwnership && !await target.confirmMergeOwnership()) return false;
    return proof.confirm();
}

/** A final ownership/turn and proof check follows every awaited trial, SQL
 * and polling/peer-admission read. No request may follow an unknown proof. */
export async function prepareConfirmedBoundProof(input: Parameters<typeof prepareBoundUpdateProof>[0] & { target: DispatchTarget }): Promise<BoundUpdatePreparation | null> {
    const { target } = input;
    let proof: BoundUpdateProof | null = null;
    try {
        const preparation = await prepareBoundUpdateProof(input);
        if (!preparation || preparation.kind === 'conflict') return preparation;
        proof = preparation.proof;
        if (await confirmBoundDispatch(target, proof)) return preparation;
    } catch (error) {
        (target.log ?? logger).warn({ owner: target.owner, repo: target.repo, prNumber: target.prNumber, error: (error as Error).message }, 'Bound clean-branch proof unavailable');
    }
    if (proof) await discardBoundProof(proof, target);
    return null;
}
