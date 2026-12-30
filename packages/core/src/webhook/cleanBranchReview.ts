import type { Knex } from 'knex';
import { wasCleanBranchUpdateDispatched } from './cleanBranchDispatchStore.js';

interface GitHubReader {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
}
interface MarkerReader { get(key: string): Promise<string | null> }
interface ExpectedMerge { base: string; tree: string }
interface GitHubCommit {
    sha: string;
    committer?: { login: string } | null;
    parents: { sha: string }[];
    commit: { verification?: { verified: boolean }; tree: { sha: string } };
}

export const cleanMergeTreeKey = (repository: string, prNumber: number, head: string) =>
    `clean-branch-update:tree:${repository.toLowerCase()}#${prNumber}:${head}`;

// Normal CI remediation can update the same reviewed branch repeatedly. Never
// turn an unknown result after a known update into “no review on this head”.
const MAX_INHERITED_UPDATES = 16;
export type CleanBranchReviewMatch = 'inherited' | 'unrelated' | 'unavailable';
export type CleanBranchDispatchLookup = (repository: string, prNumber: number, parent: string) => Promise<boolean>;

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
    github: GitHubReader;
    project: { owner: string; repo: string };
    marker: (head: string) => Promise<string | null>;
    wasDispatched: (parent: string) => Promise<boolean>;
};

function verifyMerge(commit: GitHubCommit, base: string, expected: ExpectedMerge | null) {
    return expected?.base === base && commit.committer?.login === 'web-flow'
        && commit.commit.verification?.verified === true && expected.tree === commit.commit.tree.sha;
}

async function readCleanMergeChain({ head, reviewed, github, project, marker, wasDispatched }: ReviewProvenance) {
    const mergedBases = new Set<string>();
    const heads = new Set([head]);
    let next = head;
    let completeProof = true;
    let sawDispatch = false;
    for (let count = 0; count < MAX_INHERITED_UPDATES; ++count) {
        const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{ref}', { ...project, ref: next });
        const commit = data as GitHubCommit;
        if (commit.sha !== next) return null;
        const actor = commit.committer?.login;
        if ((actor && actor !== 'web-flow') || commit.parents.length !== 2) return false;
        const [parent, base] = commit.parents.map(entry => entry.sha);
        if (!parent || !base || parent === next) return null;
        const expected = readExpectedMerge(await marker(parent));
        // Keep walking manual-looking hops: a later manual update must not hide a
        // known dispatch or unavailable proof farther back on the same chain.
        if (expected || await wasDispatched(parent)) sawDispatch = true;
        completeProof &&= verifyMerge(commit, base, expected);
        mergedBases.add(base);
        heads.add(parent);
        if (parent === reviewed) {
            if (completeProof) return { mergedBases, heads };
            // A signature is needed to inherit, not to classify a chain with
            // no dispatch evidence as ordinary stale review history.
            return sawDispatch ? null : false;
        }
        next = parent;
    }
    return null;
}

interface CleanBranchProof {
    match: CleanBranchReviewMatch;
    /** Only returned for a fully verified chain from the requested anchor. */
    heads?: ReadonlySet<string>;
}

/** A known clean update can inherit only a fully verified, current-base merge chain. */
async function readCleanBranchProof(
    client: GitHubReader | (() => Promise<GitHubReader>), redis: MarkerReader | null | undefined,
    target: { repository: string; prNumber: number; reviewed: string | null | undefined; head: string; base?: string },
    lookupDispatch: CleanBranchDispatchLookup = wasCleanBranchUpdateDispatched,
): Promise<CleanBranchProof> {
    const { repository, prNumber, reviewed, head, base } = target;
    if (!reviewed || !base || reviewed === head) return { match: 'unrelated' };
    if (!redis) return { match: 'unavailable' };
    const [owner, repo] = repository.split('/');
    const marker = (parent: string) => redis.get(cleanMergeTreeKey(repository, prNumber, parent));
    try {
        const github = typeof client === 'function' ? await client() : client;
        const project = { owner, repo };
        const merged = await readCleanMergeChain({
            head, reviewed, github, project, marker, wasDispatched: parent => lookupDispatch(repository, prNumber, parent),
        });
        if (merged === false) return { match: 'unrelated' };
        return merged && await useCurrentBase(github, project, base, merged.mergedBases)
            ? { match: 'inherited', heads: merged.heads } : { match: 'unavailable' };
    } catch {
        return { match: 'unavailable' };
    }
}

/** Keep the existing status-only public matcher for its other callers. */
export async function matchCleanBranchReview(
    client: GitHubReader | (() => Promise<GitHubReader>), redis: MarkerReader | null | undefined,
    target: { repository: string; prNumber: number; reviewed: string | null | undefined; head: string; base?: string },
    lookupDispatch: CleanBranchDispatchLookup = wasCleanBranchUpdateDispatched,
): Promise<CleanBranchReviewMatch> {
    return (await readCleanBranchProof(client, redis, target, lookupDispatch)).match;
}

export interface ReviewEvidenceHead { head: string; match: CleanBranchReviewMatch; anchor?: string }

/** A direct current-head review takes precedence. For a retained successful
 * UltraFix completion, only its exact completed head may be inherited; the
 * newest score from some other branch/head is not an authorization anchor. */
export async function resolveReviewEvidenceHead(
    sources: { github: GitHubReader | (() => Promise<GitHubReader>); redis: () => MarkerReader | null | undefined; lookupDispatch?: CleanBranchDispatchLookup },
    target: { repository: string; prNumber: number; head: string; base?: string; completedHeadSha?: string | null },
    scores: readonly { head_sha: string | null }[],
): Promise<ReviewEvidenceHead> {
    const { head, base, completedHeadSha } = target;
    const reviewed = completedHeadSha ?? scores.at(-1)?.head_sha;
    if (!base || !reviewed || scores.some(row => row.head_sha === head)
        || (completedHeadSha && !scores.some(row => row.head_sha === completedHeadSha))) {
        return { head, match: 'unrelated' };
    }
    try {
        const proof = await readCleanBranchProof(sources.github, sources.redis(), { ...target, reviewed }, sources.lookupDispatch);
        if (proof.match !== 'inherited' || !proof.heads) return { head, match: proof.match };
        // The chain is inserted from newest to oldest. A reviewed intermediate
        // descendant is more specific evidence than the completed ancestor;
        // even a late score of that older ancestor cannot hide a descendant
        // failure. Ignore scores of unrelated branches entirely.
        const scoredHeads = new Set(scores.map(row => row.head_sha));
        // Legacy unbound review inheritance still uses its latest scored anchor.
        const selected = completedHeadSha ? [...proof.heads].find(candidate => scoredHeads.has(candidate)) ?? reviewed : reviewed;
        return { head: selected, match: 'inherited', anchor: reviewed };
    } catch {
        return { head, match: 'unavailable' };
    }
}

export async function effectiveReviewHead(
    sources: { github: GitHubReader; redis?: MarkerReader | null; db: Knex },
    pr: { repository: string; prNumber: number; head: string; base?: string },
    reviewed: string | null | undefined, waitingForCi?: boolean,
) {
    if (waitingForCi || !reviewed) return reviewed || null;
    const match = await matchCleanBranchReview(sources.github, sources.redis, { ...pr, reviewed },
        (repository, prNumber, parent) => wasCleanBranchUpdateDispatched(repository, prNumber, parent, sources.db));
    return match === 'inherited' ? pr.head : reviewed;
}
