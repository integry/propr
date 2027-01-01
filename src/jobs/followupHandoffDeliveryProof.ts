import { db } from '@propr/core';
import type { Knex } from 'knex';
import { continuationBranchName } from './prGitTarget.js';
import type { ContinuationRecord } from './prContinuation.js';
import { normalDelivery, type OwedCommentDelivery } from './followupHandoffMessages.js';
import { parseClaimedComments, type FollowupHandoffRecord } from './followupHandoffStore.js';
import { splitHandoffRepository, type IssueComment, type ResumeFollowupHandoffParams } from './followupHandoffResumeTypes.js';
import { assertFollowupBaseIntegrated, requestsBaseIntegration, UnverifiedFollowupBaseError } from './followupBaseIntegration.js';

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
    const discussion = { ...repository, pullNumber: record.pull_request, headRef: record.head_ref, baseRef: record.base_ref };
    const redirected = record.head_ref && record.head_ref !== record.branch_name;
    if (!redirected && record.branch_name !== continuationBranchName(record.pull_request)) return discussion;
    if (record.target_repository !== record.repository) return null;
    const database = params.store.database ?? db as unknown as Knex;
    const continuation = await database<ContinuationRecord>('pr_continuations')
        .where({ repository: record.repository, source_pr: record.pull_request })
        .first('continuation_pr', 'base_branch', 'branch_name');
    if (continuation && (continuation.branch_name !== record.branch_name || !continuation.base_branch)) return null;
    // Keep an unpublished destination distinct from the discussion. The
    // completion gate checks intent first and cannot prove a null PR number.
    return { ...repository, pullNumber: continuation?.continuation_pr ?? null, headRef: record.branch_name, baseRef: continuation?.base_branch };
}

/** Closure is authoritative only when the trusted PR read explicitly reports closed. */
export async function recoveryPullClosed(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord, includeDiscussion = false): Promise<boolean> {
    const binding = await recoveryBinding(params, record);
    if (binding?.pullNumber && await readClosed(params, binding.owner, binding.repo, binding.pullNumber)) return true;
    // Recovery may publish a continuation, but restored requests always go back
    // to the original discussion. Verify that PR too, not the continuation alone.
    if (includeDiscussion && binding?.pullNumber !== record.pull_request) {
        const { owner, repo } = splitHandoffRepository(record.repository);
        return readClosed(params, owner, repo, record.pull_request);
    }
    return false;
}

async function readClosed(params: ResumeFollowupHandoffParams, owner: string, repo: string, pullNumber: number): Promise<boolean> {
    const { data } = await params.octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner, repo, pull_number: pullNumber,
    });
    const state = (data as { state?: string })?.state;
    if (state !== 'open' && state !== 'closed') throw new Error('Current pull request state is unavailable');
    return state === 'closed';
}

/** Before a recovery push validate the actual destination, not the source fork. */
export async function recoveryRefsMatch(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<boolean> {
    const binding = await recoveryBinding(params, record);
    if (!binding) return false;
    // A reservation can precede PR creation. Only ordinary work may use the
    // original discussion's pre-push ref check while that PR is unavailable.
    if (!binding.pullNumber) {
        const comments = parseClaimedComments(record);
        if (requestsBaseIntegration(comments, record.base_ref) || requestsBaseIntegration(comments, binding.baseRef)) return false;
    }
    const { owner, repo } = binding;
    const { pullNumber, headRef, baseRef } = binding.pullNumber ? binding
        : { pullNumber: record.pull_request, headRef: record.head_ref, baseRef: record.base_ref };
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
