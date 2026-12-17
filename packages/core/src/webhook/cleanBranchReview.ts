interface GitHubReader {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
}
interface MarkerReader { get(key: string): Promise<string | null> }
interface ExpectedMerge { base: string; tree: string }
interface GitHubCommit {
    sha: string;
    committer?: { login: string };
    parents: { sha: string }[];
    commit: { verification?: { verified: boolean }; tree: { sha: string } };
}

export const cleanMergeTreeKey = (repository: string, prNumber: number, head: string) =>
    `clean-branch-update:tree:${repository.toLowerCase()}#${prNumber}:${head}`;

// Normal CI remediation can update the same reviewed branch repeatedly. Never
// turn an unknown result after a known update into “no review on this head”.
const MAX_INHERITED_UPDATES = 16;
export type CleanBranchReviewMatch = 'inherited' | 'unrelated' | 'unavailable';

function readExpectedMerge(raw: string | null): ExpectedMerge | null {
    if (!raw) return null;
    const parsed: Partial<ExpectedMerge> | null = JSON.parse(raw);
    return typeof parsed?.base === 'string' && parsed.base && typeof parsed.tree === 'string' && parsed.tree
        ? { base: parsed.base, tree: parsed.tree } : null;
}

async function useCurrentBase(github: GitHubReader, repo: { owner: string; repo: string }, base: string, mergedBases: Set<string>) {
    mergedBases.delete(base);
    for (const mergedBase of mergedBases) {
        const { data } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
            ...repo, basehead: `${mergedBase}...${base}`, per_page: 1,
        });
        if ((data as { behind_by: number }).behind_by !== 0) return false;
    }
    return true;
}

type ReviewProvenance = {
    head: string;
    reviewed: string;
    expectedReviewed: ExpectedMerge | null;
    github: GitHubReader;
    project: { owner: string; repo: string };
    marker: (head: string) => Promise<string | null>;
};

async function readCleanMergeChain({ head, reviewed, expectedReviewed, github, project, marker }: ReviewProvenance) {
    const mergedBases = new Set<string>();
    let next = head;
    let valid = true;
    for (let count = 0; count < MAX_INHERITED_UPDATES; ++count) {
        const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{ref}', { ...project, ref: next });
        const commit = data as GitHubCommit;
        if (commit.sha !== next) return null;
        const actor = commit.committer?.login;
        if ((actor && actor !== 'web-flow') || commit.parents.length !== 2) return false;
        const [parent, base] = commit.parents.map(entry => entry.sha);
        if (!parent || !base || parent === next) return null;
        const expected = parent === reviewed ? expectedReviewed : readExpectedMerge(await marker(parent));
        if (actor !== 'web-flow' || !commit.commit.verification?.verified || expected?.base !== base || expected?.tree !== commit.commit.tree.sha) valid = false;
        mergedBases.add(base);
        if (parent === reviewed) return valid ? mergedBases : null;
        next = parent;
    }
    return null;
}

/** A known clean update can inherit only a fully verified, current-base merge chain. */
export async function matchCleanBranchReview(
    client: GitHubReader | (() => Promise<GitHubReader>), redis: MarkerReader | null | undefined, repository: string,
    ...[prNumber, reviewed, head, base]: [prNumber: number, reviewed: string | null | undefined, head: string, base: string | undefined]
): Promise<CleanBranchReviewMatch> {
    if (!reviewed || !base || reviewed === head) return 'unrelated';
    if (!redis) return 'unavailable';
    const [owner, repo] = repository.split('/');
    const marker = (parent: string) => redis.get(cleanMergeTreeKey(repository, prNumber, parent));
    try {
        // An expired/evicted marker is not evidence that the head is unrelated.
        // Inspect the pinned chain so signed merges missing proof remain unknown,
        // while a genuine intervening non-update commit still ends inheritance.
        const expectedReviewed = readExpectedMerge(await marker(reviewed));
        const github = typeof client === 'function' ? await client() : client;
        const project = { owner, repo };
        const merged = await readCleanMergeChain({ head, reviewed, expectedReviewed, github, project, marker });
        if (merged === false) return 'unrelated';
        return merged && await useCurrentBase(github, project, base, merged) ? 'inherited' : 'unavailable';
    } catch {
        return 'unavailable';
    }
}

export async function effectiveReviewHead(
    sources: { github: GitHubReader; redis?: MarkerReader | null },
    pr: { repository: string; prNumber: number; head: string; base?: string },
    reviewed: string | null | undefined, waitingForCi?: boolean,
) {
    if (waitingForCi || !reviewed) return reviewed || null;
    const match = await matchCleanBranchReview(sources.github, sources.redis, pr.repository, pr.prNumber, reviewed, pr.head, pr.base);
    return match === 'inherited' ? pr.head : reviewed;
}
