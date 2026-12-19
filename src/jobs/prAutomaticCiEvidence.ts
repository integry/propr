import {
    extractLlmFromKeywords, getBotUsername, getFollowupKeywords, parseSlashCommand,
    inspectAutomaticCiReport, proveProprCiAmendment, readAutomaticCiOpenPRHead, resolveAutomaticCiHead,
    type AutomaticCiEvidenceClient, type AutomaticCiReport, type AutomaticCiSpoolComment, type AutomaticCiSpoolScope, type UnprocessedComment,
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

export function createAutomaticCiVerifier(github: AutomaticCiEvidenceClient, expectedHeadSha: string) {
    // All reports in this cohort are for the same PR; one authenticated
    // snapshot rejects every report pinned to an earlier head.
    let checked: ReturnType<typeof readAutomaticCiOpenPRHead> | undefined;
    const liveHead = (scope: AutomaticCiSpoolScope) => checked ??= readAutomaticCiOpenPRHead({
        owner: scope.repoOwner, repo: scope.repoName, prNumber: scope.pullRequestNumber,
    }, github);

    async function verify(
        scope: AutomaticCiSpoolScope, evidence: AutomaticCiReport, isOverlay: boolean,
    ): Promise<VerifiedAutomaticCiOverlay> {
        const snapshot = await liveHead(scope);
        if (!snapshot) return { status: 'unverified' };
        if (snapshot.headRef !== scope.branchName || snapshot.headSha !== expectedHeadSha
            || evidence.origin === 'propr-app' && snapshot.headSha !== evidence.headSha) return { status: 'stale' };
        const bot = getBotUsername();
        const keywords = getFollowupKeywords();
        const live = await inspectAutomaticCiReport(evidence.scope, evidence.commentId, {
            github, configuredAppLogins: new Set(bot ? [bot, 'propr-dev[bot]'] : ['propr-dev[bot]']),
            explicitIntent: body => ({
                hasExplicitCommand: Boolean(parseSlashCommand(body)),
                hasExplicitModel: Boolean(extractLlmFromKeywords(body, keywords)),
            }),
            verifiedPrAccess: true,
        });
        if (live.status !== 'current') return { status: live.status === 'unverified' ? 'unverified' : 'stale' };
        if (live.evidence.authorId !== evidence.authorId) return { status: 'stale' };
        if (live.evidence.revision !== evidence.revision) {
            const amendment = await proveProprCiAmendment(evidence, live, github);
            if (amendment !== 'current') return { status: amendment };
        }
        const head = await resolveAutomaticCiHead(live.evidence, github, { expectedBranch: scope.branchName });
        if (head.status !== 'current') return head;
        if (head.headSha !== snapshot.headSha || head.headSha !== expectedHeadSha) return { status: 'stale' };
        return {
            status: 'current', headSha: head.headSha,
            comment: {
                id: evidence.commentId, author: live.author,
                type: 'issue', ciRequestOrigin: 'automatic', body: live.body, automaticCiReport: live.evidence, automaticCiExact: true,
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

/** Keep verified originals and overlay in one transient execution input set. */
export async function collectAutomaticCiInputs(params: {
    scope: AutomaticCiSpoolScope;
    ordinaryComments: readonly UnprocessedComment[];
    activation: { overlay: UnprocessedComment[]; headSha?: string };
    verifier: Pick<ReturnType<typeof createAutomaticCiVerifier>, 'verifyOriginal'>;
}): Promise<{ comments: UnprocessedComment[]; headSha?: string } | undefined> {
    const { scope, ordinaryComments, activation, verifier } = params;
    let { headSha } = activation;
    const accepted = new Map(activation.overlay.map(comment => [comment.id, comment]));
    for (const original of ordinaryComments) {
        if (accepted.has(original.id)) continue;
        const verified = await verifier.verifyOriginal(scope, original.id, original.automaticCiReport);
        if (verified.status === 'unverified') return;
        if (verified.status === 'stale') continue;
        if (headSha && headSha !== verified.headSha) return;
        headSha = verified.headSha;
        accepted.set(original.id, verified.comment);
    }
    return { comments: [...accepted.values()], headSha };
}
