/** Immutable, authenticated GitHub coordinates for automatic startup only. */
export interface AutoUltrafixOpenIdentity {
    repository: string;
    repositoryId: number;
    pr: number;
    prId: number;
    head: string;
    headRef: string;
    baseRef: string;
    base: string;
}

export type AutoUltrafixOpenReceipt = AutoUltrafixOpenIdentity & (
    { source: 'webhook'; deliveryId: string; actor: string; action: 'opened' | 'ready_for_review' | 'labeled'; triggerLabel?: string }
    | { source: 'publication'; publicationId: string }
);

interface PullIdentity {
    id?: number; number?: number;
    head?: { sha?: string; ref?: string; repo?: { id?: number; full_name?: string } | null };
    base?: { sha?: string; ref?: string; repo?: { id?: number; full_name?: string } | null };
}

const positiveId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const commitSha = (sha: unknown): sha is string => typeof sha === 'string' && /^[a-f0-9]{40}$/i.test(sha);

/** PRs from forks or with incomplete identity are not eligible for autonomous work. */
export function autoUltrafixOpenIdentity(pull: PullIdentity): AutoUltrafixOpenIdentity | undefined {
    const { id, number, head, base } = pull;
    if (!head || !base || !head.repo || !base.repo) return undefined;
    const repository = base.repo.full_name;
    const repositoryId = base.repo.id;
    if (!positiveId(id) || !positiveId(number) || !positiveId(repositoryId) || head.repo.id !== repositoryId
        || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
        || head.repo.full_name?.toLowerCase() !== repository.toLowerCase()
        || !commitSha(head.sha) || !commitSha(base.sha) || !head.ref || !base.ref) return undefined;
    return { repository, repositoryId, pr: number, prId: id, head: head.sha, headRef: head.ref, baseRef: base.ref, base: base.sha };
}

export function sameAutoUltrafixOpenIdentity(a: AutoUltrafixOpenIdentity, b: AutoUltrafixOpenIdentity): boolean {
    return a.repository === b.repository && a.repositoryId === b.repositoryId && a.pr === b.pr && a.prId === b.prId
        && a.head === b.head && a.headRef === b.headRef && a.base === b.base && a.baseRef === b.baseRef;
}
