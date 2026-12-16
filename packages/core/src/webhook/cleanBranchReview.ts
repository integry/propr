interface GitHubReader {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
}
interface MarkerReader { get(key: string): Promise<string | null> }

export const cleanMergeTreeKey = (repository: string, prNumber: number, head: string) =>
    `clean-branch-update:tree:${repository.toLowerCase()}#${prNumber}:${head}`;

/** Match the actual signed merge against GitHub's conflict-free trial merge.
 * Parent identities alone cannot rule out edits made during conflict resolution.
 */
export async function inheritsCleanBranchReview(
    client: GitHubReader | (() => Promise<GitHubReader>), redis: MarkerReader | null | undefined, repository: string,
    ...[prNumber, reviewed, head, base]: [prNumber: number, reviewed: string | null | undefined, head: string, base: string | undefined]
): Promise<boolean> {
    if (!redis || !reviewed || !base || reviewed === head) return false;
    const [owner, repo] = repository.split('/');
    try {
        const marker = await redis.get(cleanMergeTreeKey(repository, prNumber, reviewed));
        if (!marker) return false;
        const expected = JSON.parse(marker) as { base: string; tree: string };
        const github = typeof client === 'function' ? await client() : client;
        const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{ref}', { owner, repo, ref: head });
        const commit = data as { sha: string; committer?: { login: string }; parents: { sha: string }[];
            commit: { verification?: { verified: boolean }; tree: { sha: string } } };
        if (commit.sha !== head || commit.committer?.login !== 'web-flow' || !commit.commit.verification?.verified
            || commit.parents.length !== 2 || commit.parents[0].sha !== reviewed) return false;
        const mergedBase = commit.parents[1].sha;
        if (expected.base !== mergedBase || !expected.tree || expected.tree !== commit.commit.tree.sha) return false;
        if (base === mergedBase) return true;
        const compare = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
            owner, repo, basehead: `${mergedBase}...${base}`, per_page: 1,
        });
        return (compare.data as { behind_by: number }).behind_by === 0;
    } catch {
        return false;
    }
}

export async function effectiveReviewHead(
    sources: { github: GitHubReader; redis?: MarkerReader | null },
    pr: { repository: string; prNumber: number; head: string; base?: string },
    reviewed: string | null | undefined, waitingForCi?: boolean,
) {
    if (waitingForCi || !reviewed) return reviewed || null;
    const inherited = await inheritsCleanBranchReview(sources.github, sources.redis, pr.repository, pr.prNumber, reviewed, pr.head, pr.base);
    return inherited ? pr.head : reviewed;
}
