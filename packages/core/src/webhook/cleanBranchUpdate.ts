import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { loadCleanBranchUpdateSettings, type CleanBranchUpdateMode } from '../config/cleanBranchUpdateSettings.js';
import { loadPrLabel } from '../config/configManager.js';
import logger from '../utils/logger.js';
import { getCheckRunsStatusForRepo, getUltrafixLoopState, readActiveTasksForPR } from './checkRunHelpers.js';
import { isSystemBotLogin } from './followupAssignmentGate.js';
import { autoMergeUpdateTurnKey } from './autoMergeUpToDate.js';
import type { MergeConflictRedis } from './mergeConflictAutoResolve.js';
import { cleanMergeTreeKey } from './cleanBranchReview.js';

interface Candidate {
    potentialMergeCommit?: { tree: { oid: string }; parents: { nodes: { oid: string }[] } } | null;
    number: number;
    state: string;
    isDraft: boolean;
    mergeable: string;
    mergeStateStatus: string;
    headRepository: { nameWithOwner: string } | null;
    headRefOid: string;
    baseRefOid: string;
    author: { __typename: string; login: string } | null;
    labels: { nodes: { name: string }[] };
}

const QUERY = `query CleanBranchUpdates($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 50, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number state isDraft mergeable mergeStateStatus headRepository { nameWithOwner }
        potentialMergeCommit { tree { oid } parents(first: 2) { nodes { oid } } }
        headRefOid baseRefOid author { __typename login } labels(first: 100) { nodes { name } } }
    }
  }
}`;

type Client = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
const defaults = { readActiveTasksForPR, getCheckRunsStatusForRepo, getUltrafixLoopState };

type CandidateUpdateOptions = [
    label: string,
    client: Pick<Client, 'request'>,
    redis: Pick<MergeConflictRedis, 'eval' | 'get' | 'set'>,
    deps?: typeof defaults,
];

function eligibleRepository(repository: string, pr: Candidate, mode: CleanBranchUpdateMode) {
    const canonicalName = pr.headRepository?.nameWithOwner;
    if (mode === 'off' || pr.state !== 'OPEN' || pr.isDraft || pr.mergeable !== 'MERGEABLE' || pr.mergeStateStatus === 'DIRTY'
        || canonicalName?.toLowerCase() !== repository.toLowerCase()) return null;
    return canonicalName;
}

async function failingOrActive(pr: Candidate, label: string, repository: string, deps: typeof defaults) {
    const [owner, repo] = repository.split('/');
    const login = pr.author?.__typename === 'Bot' ? `${pr.author.login}[bot]` : pr.author?.login ?? '';
    return isSystemBotLogin(login) || pr.labels.nodes.some(({ name }) =>
        name.toLowerCase() === label.toLowerCase() || name.toLowerCase() === 'propr')
        || (await deps.getUltrafixLoopState(owner, repo, pr.number))?.active
        || (await deps.getCheckRunsStatusForRepo(owner, repo, pr.headRefOid)).anyFailed;
}

export async function updateCleanCandidate(requestedRepository: string, pr: Candidate, mode: CleanBranchUpdateMode,
    ...[label, client, redis, deps = defaults]: CandidateUpdateOptions) {
    const repository = eligibleRepository(requestedRepository, pr, mode);
    if (!repository) return 'ineligible';
    const [owner, repo] = repository.split('/');
    const pull_number = pr.number;
    const cooldown = `clean-branch-update:${repository.toLowerCase()}#${pull_number}`;
    if (await redis.get(cooldown)) return 'cooldown';
    const { data } = await client.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
        owner, repo, basehead: `${pr.baseRefOid}...${pr.headRefOid}`, per_page: 1,
    });
    if (!(data.behind_by > 0)) return 'up_to_date';
    if (mode === 'failing_or_active' && !await failingOrActive(pr, label, repository, deps)) return 'outside_mode';
    const work = await deps.readActiveTasksForPR(repository, pull_number);
    if (work.activeTasks.length || work.queuedJobs.length) return 'work_active';

    // Reserve before the PUT. A lost response or permission failure also consumes
    // the cooldown, so overlapping sweeps and retries cannot repeatedly kick CI.
    const reserved = await redis.eval(`
        if redis.call('GET', KEYS[1]) == ARGV[1] then return 0 end
        return redis.call('SET', KEYS[2], ARGV[2], 'EX', 3600, 'NX')
    `, 2, autoMergeUpdateTurnKey(owner, repo), cooldown, String(pull_number), pr.headRefOid);
    if (!reserved) return 'turn_or_cooldown';
    try {
        await client.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch', {
            owner, repo, pull_number, expected_head_sha: pr.headRefOid,
        });
        const trial = pr.potentialMergeCommit;
        if (trial?.parents.nodes[0]?.oid === pr.baseRefOid && trial.parents.nodes[1]?.oid === pr.headRefOid) {
            await redis.set(cleanMergeTreeKey(repository, pull_number, pr.headRefOid), JSON.stringify({ base: pr.baseRefOid, tree: trial.tree.oid }), 'EX', 90 * 86400);
        }
        return 'updated';
    } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 422) return 'stale_or_conflicted';
        if (status === 403) return 'forbidden';
        throw error;
    }
}

export async function sweepCleanBranchUpdates(repositories: readonly string[], redis: MergeConflictRedis) {
    const resolveMode = await loadCleanBranchUpdateSettings();
    for (const repository of new Set(repositories)) {
        const mode = resolveMode(repository);
        if (mode === 'off') continue;
        const [owner, repo] = repository.split('/');
        try {
            const client = await getAuthenticatedOctokit();
            const cursorKey = `clean-branch-update:cursor:${repository.toLowerCase()}`;
            const result = await client.graphql<{ repository: { pullRequests: {
                nodes: Candidate[]; pageInfo: { hasNextPage: boolean; endCursor: string };
            } } }>(QUERY, { owner, repo, after: await redis.get(cursorKey) || null });
            const page = result.repository.pullRequests;
            const label = await loadPrLabel();
            for (const pr of page.nodes) {
                const fields = { repository, prNumber: pr.number, headSha: pr.headRefOid, baseSha: pr.baseRefOid, mode };
                try {
                    const outcome = await updateCleanCandidate(repository, pr, mode, label, client, redis);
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
