import { parseClaimedComments, type FollowupHandoffRecord } from './followupHandoffStore.js';
import { recoveryRefsMatch } from './followupHandoffDeliveryProof.js';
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
    return params.git.push(record.worktree_path, target, {
        expectedHead: record.head_sha, commitHash,
        beforePush: async () => {
            if (!await recoveryRefsMatch(params, record)) {
                const hold = await guard.checkCancelled();
                if (hold) throw new PinnedRecoveryHeld(hold);
                throw new PinnedRecoveryHeld(await guard.hold('pr_binding_mismatch'));
            }
            const hold = await guard.checkCancelled();
            if (hold) throw new PinnedRecoveryHeld(hold);
        },
    });
}
