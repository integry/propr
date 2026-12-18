import {
    extractLlmFromKeywords, getBotUsername, getFollowupKeywords, parseSlashCommand,
    rereadAutomaticCiReport, resolveAutomaticCiHead,
    type AutomaticCiEvidenceClient, type AutomaticCiReport, type AutomaticCiSpoolComment, type AutomaticCiSpoolScope,
} from '@propr/core';
import type { VerifiedAutomaticCiOverlay } from './prAutomaticCiBatch.js';

type StoredCiReport = { evidence: AutomaticCiReport; headSha: string };

export function parseStoredAutomaticCiReport(scope: AutomaticCiSpoolScope, row: AutomaticCiSpoolComment): StoredCiReport | undefined {
    try {
        const value = JSON.parse(row.payload) as Partial<StoredCiReport>;
        const evidence = value.evidence;
        if (!evidence || evidence.commentId !== row.id || evidence.updatedAt !== row.revision
            || evidence.scope?.prNumber !== scope.pullRequestNumber
            || evidence.scope.owner.toLowerCase() !== scope.repoOwner.toLowerCase()
            || evidence.scope.repo.toLowerCase() !== scope.repoName.toLowerCase()
            || typeof value.headSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.headSha)) return;
        return { evidence, headSha: value.headSha };
    } catch {
        return undefined;
    }
}

type LiveHead = { headSha: string; branch: string };

export function createAutomaticCiVerifier(github: AutomaticCiEvidenceClient, expectedHeadSha: string) {
    // All reports in this cohort are for one known PR. Do not fetch a PR
    // snapshot for each row merely to reject reports pinned to its old head.
    let checked: Promise<LiveHead | undefined> | undefined;
    const liveHead = (scope: AutomaticCiSpoolScope) => checked ??= (async () => {
        const { data } = await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner: scope.repoOwner, repo: scope.repoName, pull_number: scope.pullRequestNumber,
        });
        const pr = data as { number?: number; state?: string; base?: { repo?: { full_name?: string } }; head?: { sha?: string; ref?: string } } | undefined;
        if (pr?.state !== 'open' || pr.number !== scope.pullRequestNumber
            || pr.base?.repo?.full_name?.toLowerCase() !== `${scope.repoOwner}/${scope.repoName}`.toLowerCase()
            || !pr.head?.ref || !pr.head.sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pr.head.sha)) return;
        return { headSha: pr.head.sha, branch: pr.head.ref };
    })().catch(() => undefined);

    async function verify(
        scope: AutomaticCiSpoolScope, evidence: AutomaticCiReport, isOverlay: boolean,
    ): Promise<VerifiedAutomaticCiOverlay> {
        const snapshot = await liveHead(scope);
        if (!snapshot) return { status: 'unverified' };
        if (snapshot.branch !== scope.branchName || snapshot.headSha !== expectedHeadSha
            || evidence.origin === 'propr-app' && snapshot.headSha !== evidence.headSha) return { status: 'stale' };
        const bot = getBotUsername();
        const keywords = getFollowupKeywords();
        const live = await rereadAutomaticCiReport(evidence.scope, evidence.commentId, github, new Set(bot ? [bot] : []),
            body => ({ hasExplicitCommand: Boolean(parseSlashCommand(body)), hasExplicitModel: Boolean(extractLlmFromKeywords(body, keywords)) }));
        if (!live) return { status: 'unverified' };
        if (live.evidence.revision !== evidence.revision || live.evidence.authorId !== evidence.authorId) return { status: 'stale' };
        const head = await resolveAutomaticCiHead(live.evidence, github);
        if (head.status !== 'current') return head;
        if (head.headSha !== snapshot.headSha || head.headSha !== expectedHeadSha) return { status: 'stale' };
        return {
            status: 'current', headSha: head.headSha,
            comment: {
                id: evidence.commentId, author: live.evidence.origin === 'github-actions' ? 'github-actions[bot]' : bot!,
                type: 'issue', body: live.body, automaticCiReport: live.evidence,
                ...(isOverlay ? { automaticCiOverlay: true as const } : {}),
            },
        };
    }

    return {
        async verifyOverlay(scope: AutomaticCiSpoolScope, row: AutomaticCiSpoolComment): Promise<VerifiedAutomaticCiOverlay> {
            const ref = parseStoredAutomaticCiReport(scope, row);
            return ref?.headSha === expectedHeadSha ? verify(scope, ref.evidence, true) : { status: 'unverified' };
        },
        async verifyOriginal(scope: AutomaticCiSpoolScope, id: number, ref?: AutomaticCiReport): Promise<VerifiedAutomaticCiOverlay> {
            // Validate resource/path before any network call, even for an
            // independently classified original from a restored job.
            if (!ref || ref.commentId !== id || ref.scope.prNumber !== scope.pullRequestNumber
                || ref.scope.owner.toLowerCase() !== scope.repoOwner.toLowerCase()
                || ref.scope.repo.toLowerCase() !== scope.repoName.toLowerCase()) return { status: 'unverified' };
            return verify(scope, ref, false);
        },
    };
}
