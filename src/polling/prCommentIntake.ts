import {
    parentScopeFromIssueBody,
    type AutomaticCiReport, type CollectAutomaticCiReport, type UnprocessedComment,
} from '@propr/core';
import { parseReasoningLevelFromLabels } from '@propr/shared';

type PrRoute = { number: number; head: { ref: string }; labels: Array<{ name: string }> };
type AcceptedComment = {
    ci?: { stripCiFailureFollowupMarker: (body: string) => string };
    collect?: CollectAutomaticCiReport;
    pr: PrRoute;
    comment: PRComment;
    owner: string;
    repo: string;
    labelLlm: string | null;
    commentType: 'review' | 'issue';
    explicitModels: Array<string | null>;
    triggerKeywords: string[];
};

export interface PRComment {
    id: number;
    body: string | null;
    user: { id: number; login: string; type?: string };
    created_at: string;
    updated_at?: string;
    issue_url?: string;
    pull_request_review_id?: number;
    path?: string;
    line?: number;
    diff_hunk?: string;
}

/** Keep ordinary issue and review behavior when verified automatic intake does not claim it. */
export async function preparePolledOrdinaryComment(input: AcceptedComment): Promise<UnprocessedComment | undefined> {
    const { pr, comment, owner, repo, commentType, explicitModels, triggerKeywords } = input;
    const admission = commentAdmissionProof(comment, { owner, repo }, pr.number);
    const automatic = input.ci ? await considerPolledAutomaticCiFollowup(input, admission.agentAdmissionParent, explicitModels.some(Boolean)) : {};
    if (automatic.collected) return;
    const enhanced = buildEnhancedCommentBody(comment, triggerKeywords);
    return {
        id: comment.id,
        body: input.ci ? input.ci.stripCiFailureFollowupMarker(enhanced) : enhanced,
        ...(input.ci ? { ciRequestOrigin: 'automatic' as const } : {}),
        ...(automatic.evidence ? { automaticCiReport: automatic.evidence } : admission),
        author: comment.user.login,
        type: commentType,
        hasCodeContext: Boolean(comment.pull_request_review_id && comment.diff_hunk),
    };
}

/** Retain the original resource proof before follow-up keywords are stripped. */
function commentAdmissionProof(comment: PRComment, context: { owner: string; repo: string }, number: number): Pick<UnprocessedComment, 'agentAdmissionParentProof' | 'agentAdmissionParent'> {
    return {
        agentAdmissionParentProof: comment.body ?? undefined,
        agentAdmissionParent: parentScopeFromIssueBody(comment.body, {
            repoOwner: context.owner, repoName: context.repo, number, commentId: comment.id,
            commentType: comment.pull_request_review_id ? 'review' : 'issue',
        }),
    };
}

async function considerPolledAutomaticCiFollowup(params: AcceptedComment, parent: string | undefined, explicitModel: boolean): Promise<{ evidence?: AutomaticCiReport; collected?: true }> {
    const { collect, pr, comment, owner, repo, labelLlm, commentType } = params;
    if (!collect || parent || commentType !== 'issue') return {};
    const { classifyAutomaticCiReport, getSystemBotUsernames, parseSlashCommand } = await import('@propr/core');
    const evidence = classifyAutomaticCiReport({ owner, repo, prNumber: pr.number }, comment, {
        eventType: 'issue_comment', hasExplicitCommand: Boolean(parseSlashCommand(comment.body ?? '')), hasExplicitModel: explicitModel,
    }, getSystemBotUsernames());
    if (!evidence) return {};
    if (!await collect({ evidence, route: {
        repoOwner: owner, repoName: repo, pullRequestNumber: pr.number, branchName: pr.head.ref,
        llm: labelLlm, reasoningLevel: parseReasoningLevelFromLabels(pr.labels),
    } })) return { evidence };
    return { evidence, collected: true };
}

function buildEnhancedCommentBody(comment: PRComment, triggerKeywords: string[]): string {
    let enhancedCommentBody = comment.body ?? '';
    if (triggerKeywords.length > 0) {
        for (const keyword of triggerKeywords) {
            const escapedKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            enhancedCommentBody = enhancedCommentBody.replace(new RegExp(`${escapedKeyword}(:\\w+)?`, 'g'), '');
        }
    }
    enhancedCommentBody = enhancedCommentBody.trim();

    if (comment.pull_request_review_id) {
        const codeContext: string[] = [];
        if (comment.path) codeContext.push(`File: ${comment.path}`);
        if (comment.line) codeContext.push(`Line: ${comment.line}`);
        if (comment.diff_hunk) {
            codeContext.push('Code context:');
            codeContext.push('```diff');
            codeContext.push(comment.diff_hunk);
            codeContext.push('```');
        }

        if (codeContext.length > 0) {
            enhancedCommentBody = `${comment.body}\n\n--- Review Comment Context ---\n${codeContext.join('\n')}`;
        }
    }
    return enhancedCommentBody;
}
