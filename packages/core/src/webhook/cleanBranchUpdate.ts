import { randomUUID } from 'node:crypto';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { db } from '../db/connection.js';
import { readPrOriginRegistry } from '../intake/prOriginRegistry.js';
import { loadCleanBranchUpdateSettings, type CleanBranchUpdateMode } from '../config/cleanBranchUpdateSettings.js';
import { loadPrLabel } from '../config/configManager.js';
import logger from '../utils/logger.js';
import { getCheckRunsStatusForRepo, getUltrafixLoopState, readActiveTasksForPR } from './checkRunHelpers.js';
import { isSystemBotLogin } from './followupAssignmentGate.js';
import { autoMergeRepositoryOwnershipKey, autoMergeUpdateTurnKey, MERGE_OWNERSHIP_TTL_SECONDS } from './autoMergeUpToDate.js';
import type { MergeConflictRedis } from './mergeConflictAutoResolve.js';
import { discardCleanBranchDispatch, recordCleanBranchDispatch } from './cleanBranchDispatchStore.js';
import { cleanMergeTreeKey } from './cleanBranchReview.js';

interface Candidate {
    potentialMergeCommit?: { tree: { oid: string }; parents: { nodes: { oid: string }[] } } | null;
    number: number;
    state: string;
    isDraft: boolean;
    mergeable: string;
    mergeStateStatus: string;
    headRepository: { nameWithOwner: string } | null;
    headRefName: string;
    headRefOid: string;
    baseRefOid: string;
    author: { __typename: string; login: string } | null;
    labels: { nodes: { name: string }[] };
}

const QUERY = `query CleanBranchUpdates($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    databaseId url
    pullRequests(states: OPEN, first: 50, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number state isDraft mergeable mergeStateStatus headRepository { nameWithOwner }
        potentialMergeCommit { tree { oid } parents(first: 2) { nodes { oid } } }
        headRefName headRefOid baseRefOid author { __typename login } labels(first: 100) { nodes { name } } }
    }
  }
}`;

type Client = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
const defaults = {
    readActiveTasksForPR, getCheckRunsStatusForRepo, getUltrafixLoopState, isManagedContinuation,
    recordCleanBranchDispatch, discardCleanBranchDispatch,
};

type CandidateUpdateOptions = [
    label: string,
    client: Pick<Client, 'request'>,
    redis: Pick<MergeConflictRedis, 'eval' | 'get' | 'set'>,
    deps?: typeof defaults,
];

function eligibleRepository(repository: string, pr: Candidate, mode: CleanBranchUpdateMode) {
    const canonicalName = pr.headRepository?.nameWithOwner;
    if (mode === 'off' || pr.state !== 'OPEN' || pr.isDraft || pr.mergeable !== 'MERGEABLE' || pr.mergeStateStatus === 'DIRTY' || !pr.headRefName
        || canonicalName?.toLowerCase() !== repository.toLowerCase()) return null;
    return canonicalName;
}

/** The continuation worker holds the source PR lease, not necessarily this PR's.
 * Skip both mapped continuations and branch reservations before the PR mapping is written.
 */
export async function isManagedContinuation(repository: string, pr: Pick<Candidate, 'number' | 'headRefName'>, database = db) {
    return Boolean(await database('pr_continuations').where({ repository: repository.toLowerCase() })
        .andWhere(query => query.where({ continuation_pr: pr.number }).orWhere({ branch_name: pr.headRefName }))
        .first('continuation_pr'));
}

async function failingOrActive(pr: Candidate, label: string, repository: string, deps: typeof defaults) {
    const [owner, repo] = repository.split('/');
    const login = pr.author?.__typename === 'Bot' ? `${pr.author.login}[bot]` : pr.author?.login ?? '';
    return isSystemBotLogin(login) || pr.labels.nodes.some(({ name }) =>
        name.toLowerCase() === label.toLowerCase() || name.toLowerCase() === 'propr')
        || (await deps.getUltrafixLoopState(owner, repo, pr.number))?.active
        || (await deps.getCheckRunsStatusForRepo(owner, repo, pr.headRefOid)).anyFailed;
}

interface CleanUpdateLease {
    pr: string;
    repository: string;
    turn: string;
    cooldown: string;
    token: string;
}

type CleanUpdateRedis = CandidateUpdateOptions[2];

// Follow-ups and conflict jobs acquire this exact PR key; the repository key
// is also used by mergeWhenUpToDate. Neither a cooldown nor expected_head_sha
// alone protects the gap between the work snapshot and sending the request.
async function acquireUpdateLease(redis: CleanUpdateRedis, lease: CleanUpdateLease, prNumber: number) {
    return Number(await redis.eval(`
        if redis.call('GET', KEYS[1]) == ARGV[1] or redis.call('EXISTS', KEYS[2], KEYS[4]) > 0 then return 0 end
        if redis.call('EXISTS', KEYS[3]) == 1 then return -1 end
        redis.call('SET', KEYS[3], ARGV[2], 'EX', ARGV[3])
        redis.call('SET', KEYS[4], ARGV[2], 'EX', ARGV[3])
        return 1
    `, 4, lease.turn, lease.cooldown, lease.pr, lease.repository, String(prNumber), lease.token, MERGE_OWNERSHIP_TTL_SECONDS));
}

async function releaseUpdateLease(redis: CleanUpdateRedis, lease: CleanUpdateLease) {
    await redis.eval(`
        for i = 1, 2 do
            if redis.call('GET', KEYS[i]) == ARGV[1] then redis.call('DEL', KEYS[i]) end
        end
        return 1
    `, 2, lease.pr, lease.repository, lease.token);
}

interface TrialMarker { key: string; value: string }

async function recordTrialBeforeUpdate(redis: CleanUpdateRedis, lease: CleanUpdateLease, pr: Candidate, marker: TrialMarker) {
    // Store provenance before GitHub can emit a head-change event. Both
    // leases and the turn must still allow the update after the work read.
    return Number(await redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
        if redis.call('GET', KEYS[3]) == ARGV[2] or redis.call('EXISTS', KEYS[4]) == 1 then return 0 end
        redis.call('SET', KEYS[4], ARGV[3], 'EX', 3600)
        redis.call('SET', KEYS[5], ARGV[4], 'EX', ARGV[5])
        return 1
    `, 5, lease.pr, lease.repository, lease.turn, lease.cooldown, marker.key,
        lease.token, String(pr.number), pr.headRefOid, marker.value, 90 * 86400)) === 1;
}

async function discardUnsentAttempt(redis: CleanUpdateRedis, marker: TrialMarker, discardWitness: () => Promise<void>) {
    // An unacknowledged write may have reached Redis. The token is part of the
    // marker value, so a newer attempt's proof is never removed.
    const confirmed = Number(await redis.eval(`
        if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
        return 1
    `, 1, marker.key, marker.value)) === 1;
    if (!confirmed) throw new Error('Clean branch trial cleanup was not confirmed');
    await discardWitness();
}

function observedCleanTrial(pr: Candidate) {
    const trial = pr.potentialMergeCommit;
    return trial?.parents.nodes[0]?.oid === pr.baseRefOid && trial.parents.nodes[1]?.oid === pr.headRefOid && trial.tree.oid
        ? { base: pr.baseRefOid, tree: trial.tree.oid } : null;
}

async function updateWhileIdle(pr: Candidate, repository: string, context: {
    client: CandidateUpdateOptions[1]; redis: CleanUpdateRedis; deps: typeof defaults; lease: CleanUpdateLease;
    trial: NonNullable<ReturnType<typeof observedCleanTrial>>;
}) {
    const { client, redis, deps, lease, trial } = context;
    const work = await deps.readActiveTasksForPR(repository, pr.number);
    if (work.activeTasks.length || work.queuedJobs.length) return 'work_active';
    const marker = {
        key: cleanMergeTreeKey(repository, pr.number, pr.headRefOid),
        value: JSON.stringify({ ...trial, attemptId: lease.token }),
    };
    const discardWitness = () => deps.discardCleanBranchDispatch(lease.token);
    // Record a durable witness before the final (Redis) ownership and tree-proof
    // check. A lost Redis marker cannot make one of our updates look manual.
    await deps.recordCleanBranchDispatch({ attemptId: lease.token, repository, prNumber: pr.number, parent: pr.headRefOid, base: trial.base });
    const ready = await recordTrialBeforeUpdate(redis, lease, pr, marker).catch(async error => {
        // No GitHub request has started. Clear the SQL witness only after Redis
        // confirms our trial is absent; otherwise the result must stay unknown.
        await discardUnsentAttempt(redis, marker, discardWitness).catch(err => {
            logger.warn({ repository, prNumber: pr.number, err }, 'Could not confirm cleanup of unsent clean branch trial');
        });
        throw error;
    });
    if (!ready) {
        await discardWitness();
        return 'turn_or_cooldown';
    }
    const [owner, repo] = repository.split('/');
    // The local leases protect dispatch. GitHub accepts this operation
    // asynchronously; its expected head is the remote fence, not our locks.
    try {
        await client.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch', {
            owner, repo, pull_number: pr.number, expected_head_sha: pr.headRefOid,
        });
        return 'updated';
    } catch (error) {
        const status = (error as { status?: number }).status;
        if (status !== 422 && status !== 403) throw error;
        // These responses did not accept the request. Delete only our own cached
        // proof and witness; an ambiguous transport failure must retain them.
        await discardUnsentAttempt(redis, marker, discardWitness);
        return status === 422 ? 'stale_or_conflicted' : 'forbidden';
    }
}

export async function updateCleanCandidate(requestedRepository: string, pr: Candidate, mode: CleanBranchUpdateMode,
    ...[label, client, redis, deps = defaults]: CandidateUpdateOptions) {
    const repository = eligibleRepository(requestedRepository, pr, mode);
    if (!repository) return 'ineligible';
    const [owner, repo] = repository.split('/');
    const cooldown = `clean-branch-update:${repository.toLowerCase()}#${pr.number}`;
    if (await redis.get(cooldown)) return 'cooldown';
    const { data } = await client.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
        owner, repo, basehead: `${pr.baseRefOid}...${pr.headRefOid}`, per_page: 1,
    });
    if (!(data.behind_by > 0)) return 'up_to_date';
    if (mode === 'failing_or_active' && !await failingOrActive(pr, label, repository, deps)) return 'outside_mode';
    const trial = observedCleanTrial(pr);
    if (!trial) return 'trial_unavailable';
    if (await deps.isManagedContinuation(repository, pr)) return 'continuation_managed';

    const lease = {
        pr: `lock:pr:${owner}:${repo}:${pr.number}`, repository: autoMergeRepositoryOwnershipKey(owner, repo),
        turn: autoMergeUpdateTurnKey(owner, repo), cooldown, token: `${pr.number}:clean-update-${randomUUID()}`,
    };
    const acquired = await acquireUpdateLease(redis, lease, pr.number);
    if (acquired !== 1) return acquired === -1 ? 'work_active' : 'turn_or_cooldown';
    const outcome = await updateWhileIdle(pr, repository, { client, redis, deps, lease, trial }).catch(async error => {
        await releaseUpdateLease(redis, lease).catch(err => {
            logger.warn({ repository, prNumber: pr.number, err }, 'Could not release clean branch update leases after failure');
        });
        throw error;
    });
    await releaseUpdateLease(redis, lease);
    return outcome;
}

export async function sweepCleanBranchUpdates(repositories: readonly string[], redis: MergeConflictRedis, deps = defaults) {
    const resolveMode = await loadCleanBranchUpdateSettings();
    for (const repository of new Set(repositories)) {
        const mode = resolveMode(repository);
        if (mode === 'off') continue;
        const [owner, repo] = repository.split('/');
        try {
            const client = await getAuthenticatedOctokit();
            const cursorKey = `clean-branch-update:cursor:${repository.toLowerCase()}`;
            const result = await client.graphql<{ repository: { databaseId: number | null; url: string; pullRequests: {
                nodes: Candidate[]; pageInfo: { hasNextPage: boolean; endCursor: string };
            } } }>(QUERY, { owner, repo, after: await redis.get(cursorKey) || null });
            const page = result.repository.pullRequests;
            // Bind the receipt to the authenticated base repository, not a head name or PR label.
            const baseRepository = { id: result.repository.databaseId, html_url: result.repository.url };
            const origins = page.nodes.length ? await readPrOriginRegistry() : undefined;
            const label = await loadPrLabel();
            for (const pr of page.nodes) {
                const fields = { repository, prNumber: pr.number, headSha: pr.headRefOid, baseSha: pr.baseRefOid, mode };
                try {
                    const outcome = origins?.(baseRepository, pr.number) === 'foreign'
                        ? 'foreign_pr_origin'
                        : await updateCleanCandidate(repository, pr, mode, label, client, redis, deps);
                    logger[outcome === 'updated' || outcome === 'forbidden' ? 'info' : 'debug']({ ...fields, outcome }, 'Clean branch update');
                } catch (err) {
                    logger.warn({ ...fields, err }, 'Clean branch update failed');
                }
            }
            await redis.set(cursorKey, page.pageInfo.hasNextPage ? page.pageInfo.endCursor : '', 'EX', 86400);
        } catch (err) {
            logger.warn({ repository, err }, 'Clean branch update sweep failed');
        }
    }
}
