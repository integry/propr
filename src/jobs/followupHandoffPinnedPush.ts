import { parseClaimedComments, type FollowupHandoffRecord } from './followupHandoffStore.js';
import { matchesAutomaticCiHead } from './prAutomaticCiHeadChanged.js';
import type { PullRequestHead } from './prGitTarget.js';
import { splitHandoffRepository, type ResumeFollowupHandoffParams, type ResumeOutcome } from './followupHandoffResumeTypes.js';

export class PinnedRecoveryHeld extends Error {
    constructor(readonly outcome: ResumeOutcome) { super('Pinned CI publication recovery stopped'); }
}

export async function publishRecoveredFollowup(
    { params, record, commitHash }: { params: ResumeFollowupHandoffParams; record: FollowupHandoffRecord; commitHash: string },
    guard: { checkCancelled: () => Promise<ResumeOutcome | null>; hold: (reason: string) => Promise<ResumeOutcome> },
) {
    const { owner, repo } = splitHandoffRepository(record.target_repository);
    const target = { repoOwner: owner, repoName: repo, branchName: record.branch_name };
    if (!parseClaimedComments(record).some(comment => comment.automaticCiExact)) {
        return params.git.push(record.worktree_path, target);
    }
    const remoteHead = await params.git.remoteBranchHead(record.worktree_path, record.branch_name);
    if (remoteHead === commitHash) return { commitHash };
    if (!record.head_sha || remoteHead !== record.head_sha) {
        throw new PinnedRecoveryHeld(await guard.hold('head_advanced_externally'));
    }
    const pin = { ...target, headSha: record.head_sha, headRef: record.head_ref, baseRef: record.base_ref };
    return params.git.push(record.worktree_path, target, {
        expectedHead: pin.headSha, commitHash,
        beforePush: async () => {
            const { data } = await params.octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
                owner, repo, pull_number: record.pull_request,
            });
            const pr = data as { state?: string; head?: PullRequestHead; base?: { ref?: string } };
            const obsolete = record.target_repository !== record.repository || !matchesAutomaticCiHead(pr, pin);
            const hold = await guard.checkCancelled();
            if (hold) throw new PinnedRecoveryHeld(hold);
            if (obsolete) throw new PinnedRecoveryHeld(await guard.hold('pr_binding_mismatch'));
        },
    });
}
