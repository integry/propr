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

export async function recoveredBaseIntegrationVerified(params: ResumeFollowupHandoffParams, record: FollowupHandoffRecord): Promise<boolean> {
    try {
        await assertFollowupBaseIntegrated(params.octokit, parseClaimedComments(record), {
            ...splitHandoffRepository(record.repository), pullNumber: record.pull_request, baseRef: record.base_ref, expectedHead: record.commit_hash ?? record.head_sha,
        });
        return true;
    } catch (error) {
        if (!(error instanceof UnverifiedFollowupBaseError)) throw error; // transient GitHub error: retry recovery, never a success
        return false;
    }
}
