import type { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import type logger from '../utils/logger.js';
import type { ConflictPullRequest, MergeConflictRedis } from './mergeConflictAutoResolve.js';

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
interface FanoutPageOptions {
    owner: string;
    repoName: string;
    baseBranch?: string;
    redisClient: MergeConflictRedis;
}

/** Open PRs evaluated per base-branch push or sweep, per repository. */
export const MAX_PULL_REQUESTS_PER_FANOUT = 30;
/** How long a fan-out page cursor survives without being advanced. */
export const FANOUT_CURSOR_TTL_SECONDS = 7 * 24 * 3600;

interface FanoutPage {
    repository: {
        fullDatabaseId?: string | number | null;
        url?: string;
        pullRequests: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<{
                number: number;
                isDraft: boolean;
                mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
                labels: { nodes: Array<{ name: string }> };
                headRefName: string;
                headRefOid: string;
                headRepository: { id: string } | null;
                baseRefName: string;
                baseRefOid: string;
            }>;
        };
    } | null;
}

const fanoutQuery = (originLookup: boolean) => `query ConflictSweep($owner: String!, $repo: String!, $base: String, $first: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
        ${originLookup ? 'fullDatabaseId url' : ''}
        pullRequests(states: OPEN, baseRefName: $base, first: $first, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
            pageInfo { hasNextPage endCursor }
            nodes {
                number isDraft mergeable
                labels(first: 100) { nodes { name } }
                headRefName headRefOid headRepository { id }
                baseRefName baseRefOid
            }
        }
    }
}`;

/** Adapt GitHub's authenticated GraphQL base repository to the REST identity shape, without rounding IDs. */
function fanoutBaseRepository(repository: FanoutPage['repository']): unknown {
    const raw = repository?.fullDatabaseId;
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw))) return undefined;
    const id = Number(raw);
    return Number.isSafeInteger(id) && id > 0 ? { id, html_url: repository?.url } : undefined;
}

export async function listFanoutPage(
    octokit: Octokit, options: FanoutPageOptions, log: ReturnType<typeof logger.withCorrelation>, originLookup: boolean,
): Promise<ConflictPullRequest[]> {
    const { owner, repoName, baseBranch, redisClient } = options;
    const cursorKey = `merge-conflict-graphql-cursor:${owner.toLowerCase()}/${repoName.toLowerCase()}:${baseBranch ?? '*'}`;
    const after = (await redisClient.get(cursorKey).catch(error => {
        log.warn({ owner, repoName, baseBranch, error: (error as Error).message }, 'Could not read the merge conflict sweep cursor');
        return null;
    })) || null;
    const result = await octokit.graphql<FanoutPage>(fanoutQuery(originLookup), {
        owner, repo: repoName, base: baseBranch ?? null, first: MAX_PULL_REQUESTS_PER_FANOUT, after,
    });
    const page = result.repository?.pullRequests;
    const baseRepository = fanoutBaseRepository(result.repository);
    const next = page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : '';
    await redisClient.set(cursorKey, next ?? '', 'EX', FANOUT_CURSOR_TTL_SECONDS).catch(error => {
        log.warn({ owner, repoName, baseBranch, error: (error as Error).message }, 'Could not save the merge conflict sweep cursor');
    });
    return (page?.nodes ?? []).filter(pr => pr && !pr.isDraft && pr.headRepository).map(pr => ({
        number: pr.number,
        state: 'open',
        labels: pr.labels.nodes,
        mergeable: pr.mergeable === 'UNKNOWN' ? null : pr.mergeable === 'MERGEABLE',
        head: { ref: pr.headRefName, sha: pr.headRefOid, repo: {} },
        base: { ref: pr.baseRefName, sha: pr.baseRefOid, repo: baseRepository },
    }));
}
