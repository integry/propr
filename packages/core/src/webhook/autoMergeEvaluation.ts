/**
 * Outcomes of one auto-merge evaluation, so the auto-merge sweep can tell an
 * evaluation that resolved a `require_up_to_date` retry from one that could not
 * decide. A deferred candidate may get no further event, so the sweep keeps its
 * retry entry unless the evaluation resolved it.
 */
import type { PrOriginLookup } from '../intake/prOriginRegistry.js';
import { resolveReviewEvidenceHead } from './cleanBranchReview.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import type logger from '../utils/logger.js';
import { isEpicBranch } from '../services/taskExecutionService.js';
import { readEpicPlanCompletion, type EpicPlanCompletion } from '../services/epicReviewContext.js';
import type { AutoMergeDecision } from '../workflow/autoMergePolicy.js';
import { db } from '../db/connection.js';
import { loadPullRequestScoreHistory } from '../services/reviewScoreStore.js';
import { getPRAutoMergeInfo, getUltrafixStateRedis, readLinkedIssueAutoMergeLabel, type PRAutoMergeInfo } from './checkRunHelpers.js';
import { manualRecoveryHeads, reviewVerdictForEvidence, type HeadReview, type ReviewScoreFact } from './pullRequestReadinessGates.js';

/**
 * `resolved`: the PR merged, is no longer open, is a draft, is no longer an
 * auto-merge candidate (label removed, Ultrafix failed, the review of its head
 * did not reach the goal), or the policy left it
 * to a human. `inconclusive`: anything else held the merge back, so the PR
 * stays in the sweep's retry set. That includes every CI and mergeability
 * refusal, not only transient ones (a read that failed, CI not yet registered or
 * still running, unknown mergeability, active work, a refused or failed merge, a
 * deferral). Failed checks, conflicts or a blocked merge wait on a re-run, a new
 * head or a review, and the event that produces (if any) may meet a transient
 * refusal that no further event follows; only the retry entry then recovers the PR.
 */
export type AutoMergeEvaluationOutcome = 'resolved' | 'inconclusive';

/**
 * `transient`: the labels, Ultrafix state or review of the head could not be read,
 * or Ultrafix is still working on the PR.
 */
export type AutoMergeEligibility = 'eligible' | 'ineligible' | 'transient';

export interface PolledAutoMergeLabel {
    origin?: PrOriginLookup;
    /** Current monitoring/cooldown state, not the snapshot at listing time. */
    mayProceed: () => boolean;
}

/** The polling list is only a discovery hint: recheck its label, native request and ownership on the live PR. */
export function acceptsPolledCandidate(pr: PRAutoMergeInfo, number: number, poll?: PolledAutoMergeLabel): boolean {
    return !poll || (poll.mayProceed() && pr.hasLabel && !pr.hasUltrafixLabel && !pr.autoMergeArmed && poll.origin?.(pr.originRepository, number) !== 'foreign');
}

/** A polling evaluation cannot take over a native request or use policy from a different base. */
export function acceptsPolledPolicySnapshot(prInfo: PRAutoMergeInfo, snapshot: { baseRef: string; autoMergeArmed: boolean }): boolean {
    return !snapshot.autoMergeArmed && !!snapshot.baseRef && snapshot.baseRef === prInfo.baseBranch;
}

/** The shared policy gate reads files from GitHub and may return an earlier PR snapshot.
 * Check poll-specific admission again immediately before sending a mutation. */
export async function confirmPolledCandidate(ctx: {
    owner: string; repoName: string; prNumber: number; headSha: string; prInfo: PRAutoMergeInfo; polledLabel?: PolledAutoMergeLabel;
}, action: 'merge' | 'update-branch' | 'handle-conflict'): Promise<boolean> {
    const { owner, repoName, prNumber, headSha, prInfo, polledLabel } = ctx;
    if (!polledLabel) return true;
    if (!polledLabel.mayProceed()) return false;
    const current = await getPRAutoMergeInfo(owner, repoName, prNumber);
    return !current.unavailable && current.state === 'open' && !current.isDraft
        && current.headSha === headSha && current.baseBranch === prInfo.baseBranch
        // A 422 conflict is a reason to run the resolver's own mergeability check, never to merge or update.
        && (action === 'handle-conflict' || (current.mergeable === true && current.mergeableState === prInfo.mergeableState))
        && !current.hasActiveUltrafixLoop && !current.ultrafixStateUnavailable
        && current.ultrafixCompletionStatus === prInfo.ultrafixCompletionStatus
        && acceptsPolledCandidate(current, prNumber, polledLabel);
}

export interface AutoMergeEligibilityContext {
    owner: string;
    repoName: string;
    prNumber: number;
    prInfo: PRAutoMergeInfo;
    log: ReturnType<typeof logger.withCorrelation>;
    /** Linked-issue label reader; defaults to {@link readLinkedIssueAutoMergeLabel} with the App identity. */
    readLinkedIssueLabel?: (owner: string, repoName: string, prNumber: number) => Promise<boolean | null>;
    /**
     * Whether an epic PR's plan is complete (every plan issue merged or
     * skipped), read from its plan issues and epic queue, never from review
     * history. Defaults to {@link readEpicPlanCompletion} on the database.
     */
    readEpicCompletion?: (repository: string, prNumber: number, headBranch: string) => Promise<EpicPlanCompletion>;
    /**
     * The verdict of the newest ProPR review of the PR's current head
     * (`prInfo.headSha`), from the stored review scores, never from GitHub
     * statuses. Defaults to {@link readHeadReviewFromScores} on the database.
     */
    readHeadReview?: (repository: string, prNumber: number, headSha: string) => Promise<HeadReview | null>;
}

/** The newest stored review of the head, judged against its own goal or the instance `ultrafix_rating_goal`. */
export async function readHeadReviewFromScores(repository: string, prNumber: number, headSha: string,
    { baseSha, completedHeadSha, completedAt }: { baseSha?: string; completedHeadSha?: string | null; completedAt?: string | null } = {}): Promise<HeadReview | null> {
    const scores = await loadPullRequestScoreHistory(db, repository, prNumber) as unknown as ReviewScoreFact[];
    const evidence = await resolveReviewEvidenceHead({ github: getAuthenticatedOctokit, redis: getUltrafixStateRedis }, {
        repository, prNumber, head: headSha, base: baseSha, completedHeadSha,
        manualRecoveryHeads: completedHeadSha ? manualRecoveryHeads(scores, completedAt) : undefined,
    }, scores);
    if (evidence.match === 'unavailable') throw new Error('Clean branch review provenance is unavailable');
    if (!scores.some(row => row.head_sha === evidence.head)) return null;
    // Loaded on demand: the settings module pulls in the queue, which most callers never need here.
    const { loadUltrafixRatingGoal } = await import('../config/configManagerUltrafix.js');
    return reviewVerdictForEvidence(scores, evidence, await loadUltrafixRatingGoal());
}

async function readEpicCompletionFromPlan(repository: string, prNumber: number, headBranch: string): Promise<EpicPlanCompletion> {
    return readEpicPlanCompletion(repository, { number: prNumber, headBranch });
}

/**
 * Why {@link evaluateAutoMergeEligibilityWithReason} decided as it did.
 * Eligible: `pr_label` (the PR, epic or not, carries `auto-merge`) or
 * `linked_issue_label`. Ineligible: `ultrafix_failed` (a finished loop failed,
 * and no review of the current head has reached the goal since),
 * `ultrafix_not_succeeded` (the `ultrafix` label remains without a successful
 * completion), `review_failed` (the newest ProPR review of the current head
 * did not reach its goal: a score below it, a blocker or a partial review),
 * `epic_without_label` (checked before the plan is read), `epic_incomplete` (a
 * labelled epic PR whose plan still has issues neither merged nor skipped) or
 * `no_auto_merge_label`. Transient: `ultrafix_active`, `ultrafix_state_unavailable`,
 * `review_unavailable` (the stored review of a labelled PR's current head could not
 * be read, so whether it failed is unknown), `epic_progress_unavailable` (a labelled
 * epic PR's plan progress could not be read, or several plans match its branch) or
 * `linked_issue_unavailable`.
 */
export type AutoMergeEligibilityReason =
    | 'pr_label'
    | 'linked_issue_label'
    | 'ultrafix_active'
    | 'ultrafix_failed'
    | 'ultrafix_state_unavailable'
    | 'ultrafix_not_succeeded'
    | 'review_failed'
    | 'review_unavailable'
    | 'epic_incomplete'
    | 'epic_progress_unavailable'
    | 'epic_without_label'
    | 'linked_issue_unavailable'
    | 'no_auto_merge_label';

export interface AutoMergeEligibilityResult {
    coverage?: 'sub_pr_reviews';
    eligibility: AutoMergeEligibility;
    reason: AutoMergeEligibilityReason;
}

/**
 * Whether the PR's labels and Ultrafix state make it an auto-merge candidate.
 */
export async function evaluateAutoMergeEligibility(ctx: AutoMergeEligibilityContext): Promise<AutoMergeEligibility> {
    return (await evaluateAutoMergeEligibilityWithReason(ctx)).eligibility;
}

/**
 * A manual `/review` of the current head, recorded after the loop ended, that reached the goal.
 * Without both times the order is unknown, so the failure keeps blocking.
 */
function reachedByManualReviewAfter(review: HeadReview | null | 'unavailable', completedAt: string | null | undefined, allowInheritedRecovery = false): boolean {
    if (review === null || review === 'unavailable' || !review.goalReached || review.ultrafix) return false;
    if (review.inheritedFrom && (!allowInheritedRecovery || !review.inheritedManualRecovery || review.cleanChainAnchor !== review.inheritedFrom)) return false;
    const reviewed = review.reviewedAt ? Date.parse(review.reviewedAt) : NaN;
    const completed = completedAt ? Date.parse(completedAt) : NaN;
    return Number.isFinite(reviewed) && Number.isFinite(completed) && reviewed > completed;
}

async function boundCompletionRefusal(prInfo: PRAutoMergeInfo, readHeadReview: () => Promise<HeadReview | null | 'unavailable'>): Promise<AutoMergeEligibilityResult | null> {
    const completed = prInfo.ultrafixCompletedHeadSha;
    if (prInfo.ultrafixCompletionStatus !== 'succeeded' || !completed) return null;
    const review = await readHeadReview();
    if (review === 'unavailable') return { eligibility: 'transient', reason: 'review_unavailable' };
    const moved = prInfo.headSha !== completed;
    if (moved && (!review || ((!review.inheritedFrom || review.cleanChainAnchor !== completed) && !reachedByManualReviewAfter(review, prInfo.ultrafixCompletedAt, true)))) {
        return { eligibility: 'ineligible', reason: 'ultrafix_not_succeeded' };
    }
    if (!review) return { eligibility: 'transient', reason: 'review_unavailable' };
    if (!review.goalReached) return { eligibility: 'ineligible', reason: 'review_failed' };
    return null;
}

/** {@link evaluateAutoMergeEligibility} together with the reason code of its decision. */
export async function evaluateAutoMergeEligibilityWithReason(ctx: AutoMergeEligibilityContext): Promise<AutoMergeEligibilityResult> {
    const { owner, repoName, prNumber, prInfo, log } = ctx;
    const result = (eligibility: AutoMergeEligibility, reason: AutoMergeEligibilityReason): AutoMergeEligibilityResult => ({ eligibility, reason });
    // Read at most once. A history that cannot be read keeps a failed loop blocked, and holds a
    // labelled PR back for now: an unknown verdict may be a failing one.
    let headReview: Promise<HeadReview | null | 'unavailable'> | undefined;
    const readHeadReview = () => headReview ??= (async () => {
        if (!prInfo.headSha) return 'unavailable' as const;
        try {
            if (ctx.readHeadReview) return await ctx.readHeadReview(`${owner}/${repoName}`, prNumber, prInfo.headSha);
            return await readHeadReviewFromScores(`${owner}/${repoName}`, prNumber, prInfo.headSha,
                { baseSha: prInfo.ultrafixCompletionStatus === 'failed' ? undefined : prInfo.baseSha, completedHeadSha: prInfo.ultrafixCompletedHeadSha,
                    completedAt: prInfo.ultrafixCompletionStatus === 'succeeded' ? prInfo.ultrafixCompletedAt : undefined });
        } catch (error) {
            log.warn({ owner, repoName, prNumber, error: (error as Error).message }, 'Review scores of the PR head are unavailable');
            return 'unavailable' as const;
        }
    })();
    // A labelled PR is eligible only when the review of its current head was read and did not fail.
    const unlessReviewFailed = async (eligible: AutoMergeEligibilityResult): Promise<AutoMergeEligibilityResult> => {
        const review = await readHeadReview();
        if (review === 'unavailable') {
            log.warn({ owner, repoName, prNumber, headSha: prInfo.headSha }, 'The review of the PR head could not be read, skipping auto-merge for now');
            return result('transient', 'review_unavailable');
        }
        if (review === null || review.goalReached) return review?.coverage ? { ...eligible, coverage: review.coverage } : eligible;
        log.info({ owner, repoName, prNumber, headSha: prInfo.headSha }, 'The review of the PR head did not reach its goal, keeping auto-merge blocked');
        return result('ineligible', 'review_failed');
    };

    if (prInfo.hasActiveUltrafixLoop) {
        log.info({ owner, repoName, prNumber }, 'PR has an active ultrafix loop, skipping auto-merge');
        return result('transient', 'ultrafix_active');
    }

    const boundRefusal = await boundCompletionRefusal(prInfo, readHeadReview);
    if (boundRefusal) return boundRefusal;

    // A failed loop needs a human: only a later successful loop (which replaces the result) or a
    // complete manual review of the current head that reaches the goal lifts the block.
    if (prInfo.ultrafixCompletionStatus === 'failed' && !reachedByManualReviewAfter(await readHeadReview(), prInfo.ultrafixCompletedAt)) {
        log.info({ owner, repoName, prNumber }, 'PR has a failed ultrafix loop, keeping auto-merge blocked');
        return result('ineligible', 'ultrafix_failed');
    }

    if (prInfo.ultrafixStateUnavailable) {
        log.warn(
            { owner, repoName, prNumber },
            'Ultrafix state is unavailable; a retained completion may fence this head, keeping auto-merge blocked'
        );
        return result('transient', 'ultrafix_state_unavailable');
    }

    if (prInfo.hasUltrafixLabel && prInfo.ultrafixCompletionStatus !== 'succeeded') {
        log.info(
            { owner, repoName, prNumber, ultrafixCompletionStatus: prInfo.ultrafixCompletionStatus },
            'Ultrafix label remains without a successful completion state, keeping auto-merge blocked'
        );
        return result('ineligible', 'ultrafix_not_succeeded');
    }

    if (isEpicBranch(prInfo.headBranch)) {
        // An epic PR that never requested auto-merge can never be eligible: no plan read.
        if (!prInfo.hasLabel) {
            log.debug({ owner, repoName, prNumber, headBranch: prInfo.headBranch }, 'Epic PR does not have auto-merge label, skipping merge');
            return result('ineligible', 'epic_without_label');
        }
        // A review of an incomplete epic judged only its progress so far, so the
        // epic merges only once its plan is done. Only a plan that does not exist keeps the
        // label rule; a plan whose progress cannot be read or decided (several plans match the
        // branch) is inconclusive, never eligible.
        const completion = await (ctx.readEpicCompletion ?? readEpicCompletionFromPlan)(`${owner}/${repoName}`, prNumber, prInfo.headBranch);
        if (completion === 'unavailable') {
            log.warn({ owner, repoName, prNumber, headBranch: prInfo.headBranch }, 'Epic PR plan progress is unavailable, skipping auto-merge for now');
            return result('transient', 'epic_progress_unavailable');
        }
        if (completion === 'incomplete') {
            log.info({ owner, repoName, prNumber, headBranch: prInfo.headBranch }, 'Epic PR plan has issues that are not merged, skipping auto-merge');
            return result('ineligible', 'epic_incomplete');
        }
        return unlessReviewFailed(result('eligible', 'pr_label'));
    }

    if (prInfo.hasLabel) return unlessReviewFailed(result('eligible', 'pr_label'));
    const issueHasLabel = await (ctx.readLinkedIssueLabel ?? readLinkedIssueAutoMergeLabel)(owner, repoName, prNumber);
    if (issueHasLabel === true) return unlessReviewFailed(result('eligible', 'linked_issue_label'));
    if (issueHasLabel === null) {
        log.debug({ owner, repoName, prNumber }, 'Linked issue labels are unavailable, skipping auto-merge for now');
        return result('transient', 'linked_issue_unavailable');
    }
    log.debug({ owner, repoName, prNumber }, 'PR does not have auto-merge label, skipping');
    return result('ineligible', 'no_auto_merge_label');
}

/** Ultrafix still working, or labels/state that could not be read, are inconclusive; a missing label or failed Ultrafix is not. */
export function eligibilityRefusalOutcome(eligibility: Exclude<AutoMergeEligibility, 'eligible'>): AutoMergeEvaluationOutcome {
    return eligibility === 'transient' ? 'inconclusive' : 'resolved';
}

/**
 * A policy refusal that may stem from an unreadable policy file, PR or diff is
 * inconclusive; a refusal the policy itself decided leaves the PR for a human.
 */
export function policyRefusalOutcome(decision: Pick<AutoMergeDecision, 'reason'>): AutoMergeEvaluationOutcome {
    return decision.reason === 'skipped_diff_unavailable' || decision.reason === 'skipped_policy_invalid' ? 'inconclusive' : 'resolved';
}
