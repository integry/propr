import { db } from '@propr/core';
import type { Knex } from 'knex';
import type { ContinuationRecord } from './prContinuation.js';
import { normalDelivery, type OwedCommentDelivery } from './followupHandoffMessages.js';
import { parseClaimedComments, type FollowupHandoffRecord } from './followupHandoffStore.js';
import { splitHandoffRepository, type IssueComment, type ResumeFollowupHandoffParams } from './followupHandoffResumeTypes.js';
import { assertFollowupBaseIntegrated, UnverifiedFollowupBaseError } from './followupBaseIntegration.js';

/** Reconcile previous delivery before checking a moving base: an already published result belongs to that earlier instant. */
export function previousHandoffDelivery(comments: IssueComment[], marker: string, supersedeFailure: boolean): { existing?: IssueComment; receipt?: OwedCommentDelivery } {
    const existing = comments.find(comment => comment.body?.includes(marker));
    const delivery = existing && normalDelivery(existing.body);
    if (!existing || (supersedeFailure && delivery === 'normal_failure')) return { existing };
    return { existing, receipt: { url: existing.html_url ?? null, delivery: delivery ?? 'recovery' } };
}

/**
 * A handoff is keyed by the discussion PR, but branch_name is the worktree
 * destination. For a continuation, recover its PR ID and pinned base from the
 * same durable reservation that routed the worktree. Never fall back to proving
 * the contributor's PR when the destination has not been published.
 */
async function recoveryBinding(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord) {
    const repository = splitHandoffRepository(record.repository);
    const redirected = record.head_ref && record.head_ref !== record.branch_name;
    if (!redirected && record.branch_name !== `propr/continuation-pr-${record.pull_request}`) {
        return { ...repository, pullNumber: record.pull_request, headRef: record.head_ref, baseRef: record.base_ref };
    }
    const database = params.store.database ?? db as unknown as Knex;
    const continuation = await database<ContinuationRecord>('pr_continuations')
        .where({ repository: record.repository, source_pr: record.pull_request, branch_name: record.branch_name })
        .first('continuation_pr', 'base_branch');
    if (!continuation?.continuation_pr || !continuation.base_branch || record.target_repository !== record.repository) return null;
    return { ...repository, pullNumber: continuation.continuation_pr, headRef: record.branch_name, baseRef: continuation.base_branch };
}

/** Before a recovery push validate the actual destination, not the source fork. */
export async function recoveryRefsMatch(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<boolean> {
    const binding = await recoveryBinding(params, record);
    if (!binding) return false;
    const { owner, repo, pullNumber, headRef, baseRef } = binding;
    if (!headRef && !baseRef) return true;
    const { data } = await params.octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner, repo, pull_number: pullNumber,
    });
    const pr = data as { head?: { ref?: string }; base?: { ref?: string } };
    return (!headRef || pr.head?.ref === headRef) && (!baseRef || pr.base?.ref === baseRef);
}

export async function recoveredBaseIntegrationVerified(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<boolean> {
    try {
        const binding = await recoveryBinding(params, record);
        if (!binding) return false;
        await assertFollowupBaseIntegrated(params.octokit, parseClaimedComments(record), {
            ...binding, discussionBaseRef: record.base_ref, expectedHead: record.commit_hash ?? record.head_sha,
        });
        return true;
    } catch (error) {
        if (!(error instanceof UnverifiedFollowupBaseError)) throw error; // transient GitHub error: retry recovery, never a success
        return false;
    }
}
