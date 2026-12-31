/**
 * Opt-in update-only admission for ordinary PRs whose old-head CI is pending.
 * This is not a merge gate: the normal evaluated-head path remains the only
 * path that can merge, and must read CI and every other gate on the new head.
 */
import type logger from '../utils/logger.js';
import { readPrOriginRegistry } from '../intake/prOriginRegistry.js';
import { isEpicBranch } from '../services/taskExecutionService.js';
import { evaluatePullRequestEarlyBranchUpdate } from '../services/autoMergeGate.js';
import { getCiMergeReadiness, getPRAutoMergeInfo, readActiveTasksForPR, type CiMergeReadiness, type PRAutoMergeInfo } from './checkRunHelpers.js';
import { acceptsPolledCandidate, acceptsPolledPolicySnapshot, evaluateAutoMergeEligibility, type PolledAutoMergeLabel } from './autoMergeEvaluation.js';
import { noteCiWaitAfterBranchUpdate, updateBranchBeforeCi } from './autoMergeUpToDate.js';

interface EarlyUpdateContext {
    owner: string;
    repoName: string;
    prNumber: number;
    headSha: string;
    prInfo: PRAutoMergeInfo;
    log: ReturnType<typeof logger.withCorrelation>;
    polledLabel?: PolledAutoMergeLabel;
    ignoreWorkIds?: readonly string[];
}

type UpdateAction = 'update-branch' | 'handle-conflict';

function pendingCi(ci: CiMergeReadiness): boolean {
    return !ci.ready && (ci.reason === 'waiting_for_ci' || (ci.reason === 'checks_not_passing' && ci.pendingWithoutFailure === true));
}

function ordinaryCandidate(pr: PRAutoMergeInfo, action: UpdateAction = 'update-branch'): boolean {
    if (pr.unavailable || pr.state !== 'open' || pr.isDraft || !pr.hasLabel || pr.autoMergeArmed
        || pr.hasUltrafixLabel || pr.hasActiveUltrafixLoop || pr.ultrafixStateUnavailable
        || !pr.baseBranch || !pr.baseSha || !pr.headBranch || isEpicBranch(pr.headBranch) || isEpicBranch(pr.baseBranch)) return false;
    // Pending required checks can make an otherwise mergeable PR blocked or unstable.
    // This allows an update, not a merge. Unknown and conflicting heads do not
    // enter the update turn; an actual 422 can use the existing resolver.
    if (action === 'handle-conflict' && pr.mergeable === false && pr.mergeableState === 'dirty') return true;
    return pr.mergeable === true && ['clean', 'behind', 'blocked', 'unstable'].includes(pr.mergeableState);
}

function sameCandidate(ctx: EarlyUpdateContext, pr: PRAutoMergeInfo, action: UpdateAction): boolean {
    return ordinaryCandidate(pr, action) && pr.headSha === ctx.headSha
        && pr.baseBranch === ctx.prInfo.baseBranch && pr.baseSha === ctx.prInfo.baseSha
        && pr.headBranch === ctx.prInfo.headBranch
        && pr.ultrafixCompletionStatus === ctx.prInfo.ultrafixCompletionStatus
        && pr.ultrafixCompletedHeadSha === ctx.prInfo.ultrafixCompletedHeadSha
        && pr.ultrafixCompletedAt === ctx.prInfo.ultrafixCompletedAt && acceptsPolledCandidate(pr, ctx.prNumber, ctx.polledLabel);
}

async function foreignOrigin(ctx: EarlyUpdateContext, pr: PRAutoMergeInfo): Promise<boolean> {
    if (!pr.originRepository) return false;
    return (await readPrOriginRegistry())?.(pr.originRepository, ctx.prNumber) === 'foreign';
}

async function hasWork(ctx: EarlyUpdateContext): Promise<boolean> {
    try {
        const work = await readActiveTasksForPR(`${ctx.owner}/${ctx.repoName}`, ctx.prNumber);
        const ignored = new Set(ctx.ignoreWorkIds);
        return work.activeTasks.some(task => !ignored.has(task.taskId)) || work.queuedJobs.some(job => !ignored.has(job.jobId));
    } catch (error) {
        ctx.log.warn({ prNumber: ctx.prNumber, error: (error as Error).message }, 'Cannot confirm idle PR for an early branch update');
        return true;
    }
}

/** Recheck the live head, base, label, ownership, work, review and CI before the update or 422 fallback. */
async function confirmEarlyUpdate(ctx: EarlyUpdateContext, action: UpdateAction): Promise<boolean> {
    const { owner, repoName, prNumber, headSha, polledLabel } = ctx;
    if (polledLabel && !polledLabel.mayProceed()) return false;
    const current = await getPRAutoMergeInfo(owner, repoName, prNumber);
    if (!sameCandidate(ctx, current, action) || await foreignOrigin(ctx, current) || await hasWork(ctx)) return false;
    if (await evaluateAutoMergeEligibility({ ...ctx, prInfo: current }) !== 'eligible') return false;
    if (!pendingCi(await getCiMergeReadiness(owner, repoName, headSha, { prNumber }))) return false;
    // The intervening reads may have raced a policy retarget, new native arm,
    // replacement head, removed label or new Ultrafix work. The PUT also carries
    // expected_head_sha, and the serializer renews its ownership and checks the turn.
    const latest = await getPRAutoMergeInfo(owner, repoName, prNumber);
    return sameCandidate(ctx, latest, action) && !await foreignOrigin(ctx, latest)
        && !await hasWork(ctx) && (!polledLabel || polledLabel.mayProceed());
}

export async function maybeUpdateBranchBeforeCi(ctx: EarlyUpdateContext, ci: CiMergeReadiness): Promise<void> {
    const { owner, repoName, prNumber, headSha, prInfo, log, polledLabel } = ctx;
    if (ci.reason === 'unavailable') return;
    if (await noteCiWaitAfterBranchUpdate({ owner, repo: repoName, prNumber, headSha, log })) return;
    if (!pendingCi(ci) || !ordinaryCandidate(prInfo) || !acceptsPolledCandidate(prInfo, prNumber, polledLabel)) return;
    if (await foreignOrigin(ctx, prInfo)) return;
    // No protected-path scan for the default (off) option. An opted-in policy
    // must pass the same base-branch and complete-diff guard as a final merge.
    const evaluated = await evaluatePullRequestEarlyBranchUpdate({ owner, repo: repoName, prNumber, opportunity: 'check_merge' });
    const decision = evaluated?.decision;
    const snapshot = evaluated?.pullRequest;
    if (!decision?.arm || !decision.upToDate?.updateBeforeCi || !snapshot || snapshot.headSha !== headSha
        || !acceptsPolledPolicySnapshot(prInfo, snapshot) || await hasWork(ctx)) return;
    await updateBranchBeforeCi({ owner, repo: repoName, prNumber, headSha, baseRef: snapshot.baseRef, log,
        isForeignBranchUpdate: () => foreignOrigin(ctx, prInfo), retryViaPolling: !!polledLabel,
        preserveBoundReview: Boolean(prInfo.ultrafixCompletedHeadSha),
        confirmPollAdmission: action => confirmEarlyUpdate(ctx, action),
    }, decision.upToDate);
}
