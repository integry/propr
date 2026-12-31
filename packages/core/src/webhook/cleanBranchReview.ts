import type { Knex } from 'knex';
import { wasCleanBranchUpdateDispatched, wasExactCleanBranchUpdateDispatched, type CleanBranchDispatchAttempt } from './cleanBranchDispatchStore.js';

interface GitHubReader {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
}
interface MarkerReader { get(key: string): Promise<string | null> }
interface ExpectedMerge { base: string; tree: string; attemptId?: string }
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
export type ExactCleanBranchDispatchLookup = (attempt: CleanBranchDispatchAttempt) => Promise<boolean>;

function readExpectedMerge(raw: string | null): ExpectedMerge | null {
    if (!raw) return null;
    const parsed: Partial<ExpectedMerge> | null = JSON.parse(raw);
    return typeof parsed?.base === 'string' && parsed.base && typeof parsed.tree === 'string' && parsed.tree
        ? { base: parsed.base, tree: parsed.tree, ...(typeof parsed.attemptId === 'string' && { attemptId: parsed.attemptId }) } : null;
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
    reviewedHeads: ReadonlySet<string>;
    github: GitHubReader;
    project: { owner: string; repo: string };
    marker: (head: string) => Promise<string | null>;
    wasDispatched: (parent: string) => Promise<boolean>;
};

function verifyMerge(commit: GitHubCommit, base: string, expected: ExpectedMerge | null) {
    return expected?.base === base && commit.committer?.login === 'web-flow'
        && commit.commit.verification?.verified === true && expected.tree === commit.commit.tree.sha;
}

async function readCleanMergeChain({ head, reviewedHeads, github, project, marker, wasDispatched }: ReviewProvenance) {
    const mergedBases = new Set<string>();
    const heads = new Set([head]);
    const hops: { parent: string; expected: ExpectedMerge | null }[] = [];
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
        hops.push({ parent, expected });
        if (reviewedHeads.has(parent)) {
            if (completeProof) return { mergedBases, heads, hops, reviewed: parent };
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
    reviewed?: string;
    hops?: readonly { parent: string; expected: ExpectedMerge | null }[];
}

/** A known clean update can inherit only a fully verified, current-base merge chain. */
async function readCleanBranchProof(
    client: GitHubReader | (() => Promise<GitHubReader>), redis: MarkerReader | null | undefined,
    target: { repository: string; prNumber: number; reviewed: string | null | undefined; reviewedHeads?: readonly string[]; head: string; base?: string },
    lookupDispatch: CleanBranchDispatchLookup = wasCleanBranchUpdateDispatched,
): Promise<CleanBranchProof> {
    const { repository, prNumber, reviewed, head, base } = target;
    const reviewedHeads = new Set((target.reviewedHeads ?? (reviewed ? [reviewed] : [])).filter(candidate => candidate !== head));
    if (!reviewedHeads.size || !base) return { match: 'unrelated' };
    if (!redis) return { match: 'unavailable' };
    const [owner, repo] = repository.split('/');
    const marker = (parent: string) => redis.get(cleanMergeTreeKey(repository, prNumber, parent));
    try {
        const github = typeof client === 'function' ? await client() : client;
        const project = { owner, repo };
        const merged = await readCleanMergeChain({
            head, reviewedHeads, github, project, marker, wasDispatched: parent => lookupDispatch(repository, prNumber, parent),
        });
        if (merged === false) return { match: 'unrelated' };
        return merged && await useCurrentBase(github, project, base, merged.mergedBases)
            ? { match: 'inherited', heads: merged.heads, reviewed: merged.reviewed, hops: merged.hops } : { match: 'unavailable' };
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

export interface ReviewEvidenceHead {
    head: string;
    match: CleanBranchReviewMatch;
    anchor?: string;
    /** A later exact manual recovery reached through a witnessed bound update. */
    manualRecovery?: true;
}

type EvidenceSources = {
    github: GitHubReader | (() => Promise<GitHubReader>);
    redis: () => MarkerReader | null | undefined;
    lookupDispatch?: CleanBranchDispatchLookup;
    lookupExactDispatch?: ExactCleanBranchDispatchLookup;
};
type EvidenceTarget = {
    repository: string; prNumber: number; head: string; base?: string; completedHeadSha?: string | null;
    manualRecoveryHeads?: ReadonlySet<string>;
};

/**
 * Only the nearest actual scored ancestor can recover a moved bound review.
 * Its last hop must be an authentic bound-update attempt: a generic clean
 * sweep can update an unrelated scored head without the bound merge gate.
 * Every subsequent hop also needs its exact durable dispatch receipt.
 */
async function readManualRecovery(sources: EvidenceSources, target: EvidenceTarget, scoredHeads: readonly string[]): Promise<ReviewEvidenceHead | null> {
    const proof = await readCleanBranchProof(sources.github, sources.redis(), { ...target, reviewed: null, reviewedHeads: scoredHeads }, sources.lookupDispatch);
    if (proof.match === 'unavailable') return { head: target.head, match: 'unavailable' };
    const source = proof.reviewed;
    if (proof.match !== 'inherited' || !source || source === target.completedHeadSha || !target.manualRecoveryHeads?.has(source) || !proof.hops) return null;
    const sourceAttempt = proof.hops.at(-1)?.expected?.attemptId;
    if (!sourceAttempt || !/^bound-clean:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sourceAttempt)) return null;
    const exact = sources.lookupExactDispatch ?? wasExactCleanBranchUpdateDispatched;
    for (const { parent, expected } of proof.hops) {
        if (!expected?.attemptId || !await exact({
            repository: target.repository, prNumber: target.prNumber, parent, base: expected.base, attemptId: expected.attemptId,
        })) return { head: target.head, match: 'unavailable' };
    }
    return { head: source, match: 'inherited', anchor: source, manualRecovery: true };
}

/** A direct current-head review takes precedence. Preserve the original
 * retained-completion chain and nearest intermediate score. If it cannot
 * cover the current head, only a qualifying later manual source with exact
 * bound-dispatch provenance may recover the completion. */
export async function resolveReviewEvidenceHead(
    sources: EvidenceSources, target: EvidenceTarget, scores: readonly { head_sha: string | null }[],
): Promise<ReviewEvidenceHead> {
    const { head, base, completedHeadSha } = target;
    const reviewed = completedHeadSha ?? scores.at(-1)?.head_sha;
    if (!base || !reviewed || scores.some(row => row.head_sha === head)) return { head, match: 'unrelated' };
    const scoredHeads = new Set(scores.flatMap(row => row.head_sha ? [row.head_sha] : []));
    try {
        const proof = scoredHeads.has(reviewed)
            ? await readCleanBranchProof(sources.github, sources.redis(), { ...target, reviewed }, sources.lookupDispatch)
            : { match: 'unrelated' as const };
        if (proof.match === 'inherited' && proof.heads) {
            // The chain is inserted from newest to oldest. A reviewed intermediate
            // descendant is more specific evidence than the completed ancestor.
            const selected = completedHeadSha ? [...proof.heads].find(candidate => scoredHeads.has(candidate)) ?? reviewed : reviewed;
            return { head: selected, match: 'inherited', anchor: reviewed };
        }
        if (completedHeadSha && target.manualRecoveryHeads?.size) {
            const recovery = await readManualRecovery(sources, target, [...scoredHeads]);
            if (recovery) return recovery;
        }
        return { head, match: proof.match };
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
