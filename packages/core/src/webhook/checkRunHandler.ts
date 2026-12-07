import { epicSquashCommitFields, mergeCommitTitleFields } from '@propr/shared';
import logger from '../utils/logger.js';
import { findPlanIssueByRepoAndPR, updatePlanIssueByPR, PlanIssueStatus } from '../config/planIssueManager.js';
import { isEpicBranch } from '../services/taskExecutionService.js';
import {
    mergePR,
    deleteBranch,
    getFirstCommitMessage,
    getCurrentPRHead,
    getCiMergeReadiness,
    getPRAutoMergeInfo,
    hasActiveTasksForPR,
    findPRsForCommitCached,
    type MergePROptions,
    type MergePRResult,
    type PRAutoMergeInfo
} from './checkRunHelpers.js';
import {
    extractCheckRunFailure,
    extractStatusFailure,
    postCiFailureFollowups,
    type CiFailureEvidence,
} from './ciFailureFollowup.js';
import type { CheckRunEvent, CheckSuiteEvent } from '@octokit/webhooks-types';
import { isActedCheckRunAction, isActedCheckSuiteAction, isFailingCheckSuiteConclusion, isPassingCheckSuiteConclusion, STATUS_SUCCESS_STATE } from './webhookEventGates.js';
import { getNonBlockingChecksForRepository } from '../daemon/configLoader.js';
import { readCheckSuiteFailures } from './checkSuiteFailure.js';
import { isNonBlockingCheck } from './nonBlockingChecks.js';
import { isProprApp, isProprReviewCheckRun, isProprReviewStatusContext } from './proprReviewCheck.js';
import {
    evaluatePullRequestAutoMerge, recordAutoMergeDecisionEvent, resolveDirectMergeMethod, withdrawNativeAutoMergeForUpToDate,
    withdrawNativeAutoMergeIfUpToDateRequired, type AutoMergeDecisionEventReason,
} from '../services/autoMergeGate.js';
import type { AutoMergeDecision, AutoMergePolicyMethod } from '../workflow/autoMergePolicy.js';
import { mergeWhenUpToDate, noteCiWaitAfterBranchUpdate, type MergeOwnershipCheck } from './autoMergeUpToDate.js';
import {
    eligibilityRefusalOutcome, evaluateAutoMergeEligibility, evaluateAutoMergeEligibilityWithReason, policyRefusalOutcome,
    type AutoMergeEligibilityReason, type AutoMergeEvaluationOutcome,
} from './autoMergeEvaluation.js';

export interface StatusEventPayload {
    sha: string;
    state: string;
    repository: { full_name: string };
    context?: string;
    description?: string | null;
    target_url?: string | null;
    [key: string]: unknown;
}

export { mergePR, type MergePROptions, type MergePRResult };

// Export types and internal functions for testing
export type { PRMergeContext };

// --- Ultrafix check_run hook ---

type UltrafixCheckRunHook = (owner: string, repo: string, prNumber: number, headSha: string) => Promise<void>;

let _ultrafixCheckRunHook: UltrafixCheckRunHook | null = null;

/**
 * Register a callback that fires when a check_run completes successfully.
 * Used by the ultrafix system to wake deferred continuations.
 */
export function setUltrafixCheckRunHook(hook: UltrafixCheckRunHook): void {
    _ultrafixCheckRunHook = hook;
}

/**
 * Fires the registered Ultrafix hook for a PR whose checks turned green, so a
 * deferred (or stranded) loop continuation can resume. Shared by webhook
 * intake (check_run, check_suite, status) and the polling reconciler.
 * Returns whether a hook was registered and completed without throwing.
 * A failure is logged through `log`, so callers keep their correlation ID.
 */
export async function triggerUltrafixCheckRunHook(
    target: { owner: string; repo: string; prNumber: number; headSha: string },
    log: Pick<typeof logger, 'warn'> = logger,
): Promise<boolean> {
    if (!_ultrafixCheckRunHook) return false;
    const { owner, repo, prNumber, headSha } = target;
    try {
        await _ultrafixCheckRunHook(owner, repo, prNumber, headSha);
        return true;
    } catch (error) {
        log.warn({ owner, repo, prNumber, headSha, error: (error as Error).message }, 'Ultrafix check hook failed');
        return false;
    }
}

interface PRContext {
    owner: string;
    repoName: string;
    prNumber: number;
    log: ReturnType<typeof logger.withCorrelation>;
}

interface PRMergeContext extends PRContext {
    headSha: string;
    prInfo: PRAutoMergeInfo;
}

/**
 * Determines if a PR should be auto-merged based on labels.
 */
export async function shouldAutoMergePR(ctx: PRMergeContext): Promise<boolean> {
    return await evaluateAutoMergeEligibility(ctx) === 'eligible';
}

/** A PR that never requested auto-merge is no auto-merge decision; every other refusal is. */
const NOT_REQUESTED_REASONS: ReadonlySet<AutoMergeEligibilityReason> = new Set(['no_auto_merge_label', 'epic_without_label']);

/**
 * Journal the end of a direct merge evaluation (`check_merge`): the merge, or a
 * refusal by eligibility (a failed Ultrafix loop, a failing review of the head)
 * or by the policy. Recorded once per head and reason, however often check
 * events re-evaluate the PR. Never throws.
 */
async function recordCheckMergeDecision(
    ctx: PRContext & { headSha: string },
    decision: { arm: boolean; reason: AutoMergeDecisionEventReason; detail?: string; matchedPaths?: string[]; method?: AutoMergePolicyMethod },
    action: 'merged' | 'refused' | undefined,
    baseRef?: string,
): Promise<void> {
    const { owner, repoName, prNumber, headSha, log } = ctx;
    await recordAutoMergeDecisionEvent({
        repository: `${owner}/${repoName}`, prNumber, opportunity: 'check_merge', headSha,
        decision: { ...decision, opportunity: 'check_merge' }, ...(action ? { action } : {}), ...(baseRef ? { baseRef } : {}),
        oncePerHead: true,
    }, {}, log).catch(() => false);
}

/**
 * Performs the actual merge of a PR and post-merge actions. `stillOwned` (`require_up_to_date`) is checked right
 * before the merge request: an attempt that lost the merge ownership must not merge on a stale comparison.
 */
async function performMergeAndPostActions(ctx: PRMergeContext, mergeMethod: AutoMergePolicyMethod = 'squash', expectedHeadSha?: string, stillOwned?: MergeOwnershipCheck): Promise<boolean> {
    const { owner, repoName, prNumber, prInfo, log } = ctx;
    let commitTitle: string | undefined;
    let commitMessage: string | undefined;

    if (isEpicBranch(prInfo.baseBranch) && mergeMethod === 'squash') {
        // The squash subject comes from the sub-PR title; the first commit's message (the run summary) is the body.
        const firstCommit = await getFirstCommitMessage(owner, repoName, prNumber);
        const firstMessage = firstCommit ? [firstCommit.title, firstCommit.message].filter(Boolean).join('\n\n') : null;
        if (typeof prInfo.title === 'string' || firstMessage) {
            const fields = epicSquashCommitFields({ number: prNumber, title: prInfo.title }, firstMessage);
            commitTitle = fields.commit_title;
            commitMessage = fields.commit_message;
            log.debug({ owner, repoName, prNumber, commitTitle }, 'Using the sub-PR title for the epic branch squash subject');
        }
    }

    if (!commitTitle && typeof prInfo.title === 'string') {
        // An explicit title keeps the title's status slot (prTitleStatus) out of the merge commit.
        const fields = mergeCommitTitleFields({ number: prNumber, title: prInfo.title, headLabel: prInfo.headLabel }, mergeMethod);
        commitTitle = fields.commit_title;
        commitMessage = fields.commit_message;
    }

    if (stillOwned && !await stillOwned()) {
        log.info({ owner, repoName, prNumber }, 'Auto-merge ownership was lost before the merge request, not merging');
        return false;
    }
    const mergeResult = await mergePR({ owner, repoName, prNumber, mergeMethod, commitTitle, commitMessage, sha: expectedHeadSha });

    if (mergeResult.success && mergeResult.merged) {
        log.info({ owner, repoName, prNumber, sha: mergeResult.sha }, 'PR auto-merged successfully');
        await deleteBranch(owner, repoName, prNumber, log);

        const repository = `${owner}/${repoName}`;
        const planIssue = await findPlanIssueByRepoAndPR(repository, prNumber);
        if (planIssue) {
            await updatePlanIssueByPR(repository, prNumber, { status: PlanIssueStatus.MERGED });
            log.info({ repository, prNumber }, 'Updated plan issue status to merged');
        }
        return true;
    }
    log.warn({ owner, repoName, prNumber, error: mergeResult.error }, 'Failed to auto-merge PR');
    return false;
}

/**
 * GitHub reports a PR `unstable` when a status that is not required failed or
 * is pending. ProPR's own `ProPR review` status is such a status and never
 * gates ProPR's merge, so with every check ProPR counts passing (the CI
 * readiness read before this gate) `unstable` merges like `clean` when ProPR's
 * status is on the head and not passing.
 */
function isMergeableDespiteOwnReviewStatus(mergeableState: string, ownReviewNotPassing: boolean): boolean {
    return ownReviewNotPassing && mergeableState === 'unstable';
}

/**
 * GitHub's PR mergeability result accounts for required checks that may not
 * have registered a check run yet, branch protection, and merge conflicts.
 * Requiring the authoritative clean state prevents an unrelated fast check
 * from opening a premature merge window for an App that can bypass rules.
 * `behind` (branch protection requires an up-to-date branch) passes this gate
 * only so `require_up_to_date` can update the branch; it never merges.
 */
function passesMergeabilityGate(ctx: PRContext, prInfo: PRAutoMergeInfo, ownReviewNotPassing = false): boolean {
    const { mergeable, mergeableState } = prInfo;
    if (mergeable === true && (mergeableState === 'clean' || mergeableState === 'behind')) return true;
    if (mergeable === true && isMergeableDespiteOwnReviewStatus(mergeableState, ownReviewNotPassing)) return true;
    ctx.log.debug({ owner: ctx.owner, repoName: ctx.repoName, prNumber: ctx.prNumber, mergeable, mergeableState },
        'GitHub does not report the PR as cleanly mergeable yet, skipping merge');
    return false;
}

/**
 * Merge an evaluated head. With `require_up_to_date`, the head must contain the
 * latest base commit; otherwise ProPR updates the branch and the updated head
 * merges only after its own CI passes. The comparison and the merge run under
 * the repository's merge ownership, so a second candidate compares against the
 * base this merge produced; the ownership is confirmed right before the merge
 * request. A head GitHub still reports as behind never merges. Only a merge
 * resolves the evaluation: an updated, waiting, refused or failed merge leaves it inconclusive.
 */
async function mergeEvaluatedHead(
    ctx: PRMergeContext, decision: AutoMergeDecision, baseRef: string, ci: { reason: string; proprReviewNotPassing?: boolean },
): Promise<AutoMergeEvaluationOutcome> {
    const { owner, repoName, prNumber, headSha, prInfo, log } = ctx;
    const ciReason = ci.reason;
    let merged = false;
    const merge = async (stillOwned?: MergeOwnershipCheck): Promise<void> => {
        if (prInfo.mergeableState !== 'clean' && !isMergeableDespiteOwnReviewStatus(prInfo.mergeableState, ci.proprReviewNotPassing === true)) {
            log.debug({ owner, repoName, prNumber, mergeableState: prInfo.mergeableState }, 'GitHub reports the PR as behind its base, skipping merge');
            return;
        }
        // A policy without a method merges like the arming gate would arm: squash,
        // unless the repository disallows it.
        const mergeMethod = await resolveDirectMergeMethod({ owner, repo: repoName, method: decision.method });
        log.info({ owner, repoName, prNumber, headSha, ci: ciReason, mergeMethod }, 'CI allows merging the auto-merge PR, attempting to merge');
        // GitHub refuses the merge if the head moved after the evaluation.
        merged = await performMergeAndPostActions(ctx, mergeMethod, headSha, stillOwned);
    };
    if (decision.upToDate) await mergeWhenUpToDate({ owner, repo: repoName, prNumber, headSha, baseRef, log }, decision.upToDate, merge);
    else await merge();
    if (merged) await recordCheckMergeDecision(ctx, { arm: true, reason: decision.reason, ...(decision.method ? { method: decision.method } : {}) }, 'merged', baseRef);
    return merged ? 'resolved' : 'inconclusive';
}

/**
 * Processes a single PR for potential auto-merge. The outcome tells the sweep
 * whether a `require_up_to_date` retry is resolved ({@link AutoMergeEvaluationOutcome}).
 */
async function processPRAutoMerge(ctx: PRContext, headSha: string, options: { ignoreWorkIds?: readonly string[] } = {}): Promise<AutoMergeEvaluationOutcome> {
    const { owner, repoName, prNumber, log } = ctx;
    const prInfo = await getPRAutoMergeInfo(owner, repoName, prNumber);

    if (prInfo.unavailable) {
        log.debug({ owner, repoName, prNumber }, 'PR could not be read, skipping auto-merge for now');
        return 'inconclusive';
    }

    if (prInfo.state !== undefined && prInfo.state !== 'open') {
        log.debug({ owner, repoName, prNumber, state: prInfo.state }, 'PR is not open, skipping auto-merge');
        return 'resolved';
    }

    if (prInfo.isDraft) {
        log.debug({ owner, repoName, prNumber }, 'PR is a draft, skipping auto-merge');
        return 'resolved';
    }

    // `require_up_to_date`: GitHub's own auto-merge would merge a behind head once
    // CI passes, so ProPR's native request is withdrawn before any gate below can
    // return (pending CI, mergeability, Ultrafix state, active work).
    if (prInfo.autoMergeArmed) {
        await withdrawNativeAutoMergeIfUpToDateRequired({ owner, repo: repoName, prNumber, opportunity: 'check_merge', log });
    }

    const mergeCtx: PRMergeContext = { ...ctx, headSha, prInfo };

    const { eligibility, reason: eligibilityReason } = await evaluateAutoMergeEligibilityWithReason(mergeCtx);
    if (eligibility !== 'eligible') {
        // Transient refusals wait for a later event; a final one is a decision worth journaling.
        if (eligibility === 'ineligible' && !NOT_REQUESTED_REASONS.has(eligibilityReason)) {
            await recordCheckMergeDecision({ ...ctx, headSha: prInfo.headSha ?? headSha }, { arm: false, reason: eligibilityReason }, 'refused');
        }
        return eligibilityRefusalOutcome(eligibility);
    }

    const currentPrHead = await getCurrentPRHead(owner, repoName, prNumber);
    if (currentPrHead !== headSha) {
        log.debug({ owner, repoName, prNumber, checkRunSha: headSha, currentPrHead }, 'Check run SHA does not match current PR head, skipping');
        return 'inconclusive';
    }

    // Passing CI, or no CI at all for this head, lets the merge proceed.
    const ci = await getCiMergeReadiness(owner, repoName, headSha, { prNumber });
    if (!ci.ready) {
        log.debug({ owner, repoName, prNumber, reason: ci.reason }, 'CI does not allow merging yet, skipping merge');
        // A head ProPR produced by updating the branch records that it waits for CI.
        if (ci.reason !== 'unavailable') await noteCiWaitAfterBranchUpdate({ owner, repo: repoName, prNumber, headSha, log });
        // Running or failed: the green event a re-run or new head produces may meet a transient refusal no event follows.
        return 'inconclusive';
    }

    // Unknown, conflicting or blocked: what changes it (a recomputation, a new head, a review) may re-drive no merge.
    if (!passesMergeabilityGate(ctx, prInfo, ci.proprReviewNotPassing === true)) return 'inconclusive';

    // Check for active tasks (e.g., followup processing) before merging
    const repository = `${owner}/${repoName}`;
    const { hasActive, activeTasks, queuedJobs } = await hasActiveTasksForPR(repository, prNumber, options.ignoreWorkIds);
    if (hasActive) {
        log.info({
            owner,
            repoName,
            prNumber,
            activeTasks,
            queuedJobs,
        }, 'Skipping auto-merge - active or queued work in progress for this PR');
        return 'inconclusive';
    }

    // The repository's auto-merge policy (read from the base branch) gates this
    // merge exactly like arming GitHub auto-merge; any uncertainty keeps a human in the loop.
    const { decision, pullRequest } = await evaluatePullRequestAutoMerge({ owner, repo: repoName, prNumber, opportunity: 'check_merge' });
    if (!decision.arm) {
        log.info({ owner, repoName, prNumber, reason: decision.reason, matchedPaths: decision.matchedPaths },
            'Auto-merge policy does not allow merging this PR; leaving it for a human');
        await recordCheckMergeDecision({ ...ctx, headSha: pullRequest?.headSha ?? headSha }, {
            arm: false, reason: decision.reason,
            ...(decision.detail ? { detail: decision.detail } : {}), ...(decision.matchedPaths?.length ? { matchedPaths: decision.matchedPaths } : {}),
        }, undefined, pullRequest?.baseRef);
        return policyRefusalOutcome(decision);
    }
    // The decision covers only the head it evaluated, which must be the head whose checks passed.
    if (pullRequest?.headSha !== headSha) {
        log.info({ owner, repoName, prNumber, checkedHeadSha: headSha, evaluatedHeadSha: pullRequest?.headSha },
            'PR head changed while evaluating the auto-merge policy, skipping merge');
        return 'inconclusive';
    }

    // `require_up_to_date` keeps GitHub's own auto-merge off: it would merge a
    // behind head without the comparison below. Withdraw ProPR's own request if
    // it was armed after the early withdrawal above read the PR.
    if (decision.upToDate && pullRequest.autoMergeArmed) {
        await withdrawNativeAutoMergeForUpToDate({ owner, repo: repoName, prNumber, pullRequest, opportunity: 'check_merge', log });
    }

    return mergeEvaluatedHead(mergeCtx, decision, pullRequest.baseRef || prInfo.baseBranch, ci);
}

export interface AutoMergeReevaluationOptions {
    correlationId: string;
    /** Task/job IDs of the caller's own still-running work, which must not block its merge. */
    ignoreWorkIds?: readonly string[];
}

/** Re-evaluate the PR's current head; the outcome tells the sweep whether a retry is resolved. */
export async function reevaluatePRAutoMerge(
    owner: string,
    repoName: string,
    prNumber: number,
    options: AutoMergeReevaluationOptions,
): Promise<AutoMergeEvaluationOutcome> {
    const log = logger.withCorrelation(options.correlationId);
    const headSha = await getCurrentPRHead(owner, repoName, prNumber);
    if (!headSha) {
        log.debug({ owner, repoName, prNumber }, 'Auto-merge re-evaluation skipped: PR head SHA unavailable');
        return 'inconclusive';
    }

    const ctx: PRContext = { owner, repoName, prNumber, log };
    return processPRAutoMerge(ctx, headSha, options);
}

/**
 * A failure from a check the repository marked non-blocking starts no
 * follow-up; GitHub still shows it, and the check keeps its own history.
 */
async function unlessNonBlocking(failure: CiFailureEvidence | null, owner: string, repoName: string): Promise<CiFailureEvidence | null> {
    if (!failure) return null;
    if (!isNonBlockingCheck(failure.name, await getNonBlockingChecksForRepository(owner, repoName))) return failure;
    logger.info({ owner, repoName, check: failure.name }, 'Failed check is non-blocking for this repository; no follow-up');
    return null;
}

/** Reports failures on a PR whose current head they belong to; a failed report is only logged. */
async function followUpOnFailures(ctx: PRContext, failures: CiFailureEvidence[], correlationId: string): Promise<void> {
    const { owner, repoName, prNumber, log } = ctx;
    const { sha } = failures[0];
    try {
        const currentPrHead = await getCurrentPRHead(owner, repoName, prNumber);
        if (currentPrHead !== sha) {
            log.debug({ owner, repoName, prNumber, failedCiSha: sha, currentPrHead }, 'Failed CI SHA does not match current PR head, skipping follow-up');
            return;
        }
        await postCiFailureFollowups({ owner, repo: repoName, prNumber }, failures, correlationId);
    } catch (error) {
        log.warn({ owner, repoName, prNumber, error: (error as Error).message }, 'Failed to post automatic failed-CI follow-up');
    }
}

/**
 * Handles check_run webhook events, which only Apps subscribed to them send;
 * check_suite leads to the same work. Successful check runs drive
 * auto-merge/Ultrafix. Failed check runs can post an automatic follow-up
 * comment when that repository has opted in.
 */
export async function handleCheckRunEvent(
    payload: CheckRunEvent,
    correlationId: string
): Promise<void> {
    const log = logger.withCorrelation(correlationId);
    const [owner, repoName] = payload.repository.full_name.split('/');

    log.debug({
        owner,
        repoName,
        action: payload.action,
        conclusion: payload.check_run.conclusion,
        checkRunName: payload.check_run.name,
        prCount: payload.check_run.pull_requests?.length ?? 0,
    }, 'check_run event received');

    if (!isActedCheckRunAction(payload.action)) return;
    // ProPR's own review status is not CI: no follow-up, no auto-merge or Ultrafix wake-up.
    if (isProprReviewCheckRun(payload.check_run)) {
        log.debug({ owner, repoName, checkRunName: payload.check_run.name }, 'check_run skipped: ProPR review status');
        return;
    }

    // Check runs dispatched on branch pushes often arrive with an empty
    // pull_requests array even though the branch backs an open PR.
    const targetPRs = await resolveTargetPRs(owner, repoName, {
        pullRequests: payload.check_run.pull_requests,
        headSha: payload.check_run.head_sha,
    });
    if (targetPRs.length === 0) {
        log.debug({ owner, repoName, sha: payload.check_run.head_sha }, 'check_run skipped: no associated PRs');
        return;
    }

    const conclusion = payload.check_run.conclusion;
    const failure = await unlessNonBlocking(extractCheckRunFailure(payload), owner, repoName);
    if (failure) {
        for (const pr of targetPRs) {
            await followUpOnFailures({ owner, repoName, prNumber: pr.number, log }, [failure], correlationId);
        }
        return;
    }

    if (conclusion !== 'success' && conclusion !== 'skipped') {
        log.debug({ owner, repoName, conclusion }, 'check_run skipped: not success/skipped');
        return;
    }

    for (const pr of targetPRs) {
        log.debug({
            owner,
            repoName,
            prNumber: pr.number,
            checkRunName: payload.check_run.name,
            conclusion
        }, 'Processing check run completion for PR');

        await processGreenCheckForPR({ owner, repoName, prNumber: pr.number, log }, payload.check_run.head_sha);
    }
}

/**
 * PRs a check run/suite applies to. When the payload lists none, open PRs are
 * looked up by commit. The branch name cannot rule that lookup out: a PR may
 * use the default branch as its head (`main` into `release`), and a fork PR's
 * head branch may share the base repository's default-branch name. Every job
 * of a default-branch push lists no PRs, so the lookup is cached per commit.
 */
async function resolveTargetPRs(
    owner: string,
    repoName: string,
    source: { pullRequests?: Array<{ number: number }> | null; headSha: string },
): Promise<Array<{ number: number }>> {
    if (source.pullRequests && source.pullRequests.length > 0) {
        return source.pullRequests.map(pr => ({ number: pr.number }));
    }
    return findPRsForCommitCached(owner, repoName, source.headSha);
}

/**
 * Runs auto-merge evaluation, then wakes any deferred Ultrafix continuation.
 * Idempotency is handled by the Redis GETDEL claim in claimDeferredContinuation.
 */
async function processGreenCheckForPR(ctx: PRContext, headSha: string): Promise<void> {
    const { owner, repoName, prNumber, log } = ctx;
    try {
        await processPRAutoMerge(ctx, headSha);
    } catch (error) {
        log.error({ owner, repoName, prNumber, error: (error as Error).message }, 'Error processing auto-merge for PR');
    }
    await triggerUltrafixCheckRunHook({ owner, repo: repoName, prNumber, headSha }, log);
}

/**
 * Handles check_suite webhook events. A completed, green suite drives the same
 * auto-merge evaluation and Ultrafix wake-up as a successful check run, and so
 * does a suite only non-blocking checks failed. A failing suite posts one
 * follow-up listing its failed check runs, deduplicated with check_run events.
 */
export async function handleCheckSuiteEvent(
    payload: CheckSuiteEvent,
    correlationId: string
): Promise<void> {
    const log = logger.withCorrelation(correlationId);
    const [owner, repoName] = payload.repository.full_name.split('/');
    const suite = payload.check_suite;

    log.debug({
        owner,
        repoName,
        action: payload.action,
        conclusion: suite.conclusion,
        prCount: suite.pull_requests?.length ?? 0,
    }, 'check_suite event received');

    if (!isActedCheckSuiteAction(payload.action)) return;
    // The suite of ProPR's own App holds only its review status, which is not CI.
    if (isProprApp((suite as { app?: { id?: number | null } | null }).app)) {
        log.debug({ owner, repoName, appId: (suite as { app?: { id?: number } }).app?.id }, 'check_suite skipped: created by ProPR');
        return;
    }

    let failures: CiFailureEvidence[] = [];
    if (isFailingCheckSuiteConclusion(suite.conclusion)) {
        const read = await readCheckSuiteFailures(owner, repoName, suite);
        failures = read.failures;
        if (failures.length === 0 && !read.onlyNonBlocking) {
            log.debug({ owner, repoName, conclusion: suite.conclusion }, 'check_suite skipped: no failed check run to follow up on');
            return;
        }
    } else if (!isPassingCheckSuiteConclusion(suite.conclusion)) {
        log.debug({ owner, repoName, conclusion: suite.conclusion }, 'check_suite skipped: neither passing nor failing');
        return;
    }

    const targetPRs = await resolveTargetPRs(owner, repoName, {
        pullRequests: suite.pull_requests,
        headSha: suite.head_sha,
    });
    if (targetPRs.length === 0) {
        log.debug({ owner, repoName, sha: suite.head_sha }, 'check_suite skipped: no associated PRs');
        return;
    }

    for (const pr of targetPRs) {
        if (failures.length > 0) {
            await followUpOnFailures({ owner, repoName, prNumber: pr.number, log }, failures, correlationId);
            continue;
        }
        log.debug({ owner, repoName, prNumber: pr.number, conclusion: suite.conclusion }, 'Processing check suite completion for PR');
        await processGreenCheckForPR({ owner, repoName, prNumber: pr.number, log }, suite.head_sha);
    }
}

/**
 * Handles legacy commit `status` webhook events.
 * Failed/error statuses can post an opted-in automatic follow-up. Successful
 * statuses fire the Ultrafix hook so deferred continuations can resume.
 */
export async function handleStatusEvent(
    payload: StatusEventPayload,
    correlationId: string
): Promise<void> {
    const log = logger.withCorrelation(correlationId);
    const [owner, repoName] = payload.repository.full_name.split('/');

    log.debug({ owner, repoName, state: payload.state, sha: payload.sha, context: payload.context }, 'status event received');
    // ProPR's own review status is not CI: no follow-up and no Ultrafix wake-up.
    if (isProprReviewStatusContext(payload)) {
        log.debug({ owner, repoName, context: payload.context }, 'status event skipped: ProPR review status');
        return;
    }

    const failure = await unlessNonBlocking(extractStatusFailure(payload), owner, repoName);
    if (!failure && payload.state !== STATUS_SUCCESS_STATE) return;
    if (!failure && !_ultrafixCheckRunHook) return;

    const prs = await findPRsForCommitCached(owner, repoName, payload.sha);
    if (prs.length === 0) {
        log.debug({ owner, repoName, sha: payload.sha }, 'status event: no open PRs for commit');
        return;
    }

    for (const pr of prs) {
        if (failure) {
            await followUpOnFailures({ owner, repoName, prNumber: pr.number, log }, [failure], correlationId);
            continue;
        }

        await triggerUltrafixCheckRunHook({ owner, repo: repoName, prNumber: pr.number, headSha: payload.sha }, log);
    }
}
