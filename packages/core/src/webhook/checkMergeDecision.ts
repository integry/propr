import type logger from '../utils/logger.js';
import {
    recordAutoMergeDecisionEvent, type AutoMergeDecisionEventReason, type CheckMergeRefusalReason, type PullRequestSnapshot,
} from '../services/autoMergeGate.js';
import { isEpicBranch } from '../services/taskExecutionService.js';
import { readLinkedIssueAutoMergeLabel, type PRAutoMergeInfo } from './checkRunHelpers.js';
import type { AutoMergeDecision, AutoMergePolicyMethod } from '../workflow/autoMergePolicy.js';
import {
    eligibilityRefusalOutcome, type AutoMergeEligibility, type AutoMergeEligibilityReason, type AutoMergeEvaluationOutcome,
} from './autoMergeEvaluation.js';

/**
 * Journal entries for the end of a direct merge evaluation (`check_merge`): the
 * merge, or a refusal by eligibility (a failed or active Ultrafix loop, a
 * failing or unreadable review of the head), by the PR being a draft, by active
 * ProPR work, or by the policy. Recorded once per head and reason, however
 * often check events re-evaluate the PR. Never throws.
 */

interface CheckMergeContext {
    owner: string;
    repoName: string;
    prNumber: number;
    log: ReturnType<typeof logger.withCorrelation>;
}

type CheckMergeDecision = {
    arm: boolean; reason: AutoMergeDecisionEventReason; detail?: string; matchedPaths?: string[]; method?: AutoMergePolicyMethod;
};

/** Journal one `check_merge` decision for `headSha`. Never throws. */
export async function recordCheckMergeDecision(
    ctx: CheckMergeContext & { headSha: string },
    decision: CheckMergeDecision,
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

/** The head GitHub reported, else the evaluated head (which alone can merge): the eligibility reads its review. */
export function withEvaluatedHead(prInfo: PRAutoMergeInfo, headSha: string): PRAutoMergeInfo & { headSha: string } {
    return { ...prInfo, headSha: prInfo.headSha || headSha };
}

/** A PR that never requested auto-merge is no auto-merge decision. */
const NOT_REQUESTED_REASONS: ReadonlySet<AutoMergeEligibilityReason> = new Set(['no_auto_merge_label', 'epic_without_label']);

/**
 * Reasons decided before the evaluation read the PR's labels, so the refusal is
 * an auto-merge decision unless neither the PR nor its readable linked issue requests auto-merge.
 * Every other eligibility refusal comes after a label was found, except
 * `linked_issue_unavailable`, which journals the unreadable lookup itself.
 */
const DECIDED_BEFORE_LABELS: ReadonlySet<AutoMergeEligibilityReason> = new Set([
    'ultrafix_active', 'ultrafix_failed', 'ultrafix_state_unavailable', 'ultrafix_not_succeeded',
]);

/** What tells whether the PR requests auto-merge: its own label, else its linked issue's (non-epic PRs only). */
export interface AutoMergeRequestFacts {
    hasLabel: boolean;
    headBranch: string;
}

/**
 * Whether the PR or (for a non-epic PR) its linked issue carries `auto-merge`: `null` when the
 * linked issue's labels cannot be read, so the request is unknown rather than absent.
 */
async function autoMergeRequested(ctx: CheckMergeContext, pr: AutoMergeRequestFacts): Promise<boolean | null> {
    if (pr.hasLabel) return true;
    if (isEpicBranch(pr.headBranch)) return false;
    return await readLinkedIssueAutoMergeLabel(ctx.owner, ctx.repoName, ctx.prNumber);
}

/** Detail on a refusal journaled while the request is unknown, so the event says why it was recorded. */
const REQUEST_UNKNOWN_DETAIL = 'linked issue labels could not be read; auto-merge may be requested';

/**
 * Journal a refusal decided before the labels were read unless the PR explicitly does not
 * request auto-merge. An unknown request (unreadable linked issue) is journaled with the
 * selected reason: the evaluation refused a merge the PR may have asked for.
 */
async function recordUnlessNotRequested(
    ctx: CheckMergeContext, pr: AutoMergeRequestFacts, headSha: string, reason: AutoMergeDecisionEventReason,
): Promise<void> {
    const requested = await autoMergeRequested(ctx, pr);
    if (requested === false) return;
    await recordCheckMergeDecision({ ...ctx, headSha }, {
        arm: false, reason, ...(requested === null ? { detail: REQUEST_UNKNOWN_DETAIL } : {}),
    }, 'refused');
}

/**
 * Journal an eligibility refusal, transient ones included (Ultrafix still active, a state,
 * plan or review that could not be read), and return its outcome. A PR that never requested
 * auto-merge is no decision. A linked issue whose labels cannot be read (`linked_issue_unavailable`)
 * is journaled with that reason: the evaluation declined to merge without knowing whether
 * auto-merge was requested, and the event records why. A reason decided before the labels
 * (a failed or active loop) is journaled likewise when the linked issue cannot be read.
 */
export async function refuseForEligibility(
    ctx: CheckMergeContext, pr: AutoMergeRequestFacts & { headSha: string },
    { eligibility, reason }: { eligibility: Exclude<AutoMergeEligibility, 'eligible'>; reason: AutoMergeEligibilityReason },
): Promise<AutoMergeEvaluationOutcome> {
    if (NOT_REQUESTED_REASONS.has(reason)) return eligibilityRefusalOutcome(eligibility);
    if (DECIDED_BEFORE_LABELS.has(reason)) await recordUnlessNotRequested(ctx, pr, pr.headSha, reason);
    else await recordCheckMergeDecision({ ...ctx, headSha: pr.headSha }, { arm: false, reason }, 'refused');
    return eligibilityRefusalOutcome(eligibility);
}

/**
 * Journal a refusal decided outside eligibility: a draft PR that requests auto-merge (or whose
 * linked issue cannot be read), or ProPR work still active on an eligible PR (`requested` already known).
 */
export async function recordCheckMergeRefusal(
    ctx: CheckMergeContext, headSha: string, reason: CheckMergeRefusalReason, pr: AutoMergeRequestFacts | { requested: true },
): Promise<void> {
    if ('requested' in pr) await recordCheckMergeDecision({ ...ctx, headSha }, { arm: false, reason }, 'refused');
    else await recordUnlessNotRequested(ctx, pr, headSha, reason);
}

/** Journal the repository policy refusing the merge of the evaluated head. */
export async function recordPolicyRefusal(
    ctx: CheckMergeContext, headSha: string, decision: AutoMergeDecision, pullRequest: PullRequestSnapshot | null,
): Promise<void> {
    await recordCheckMergeDecision({ ...ctx, headSha: pullRequest?.headSha ?? headSha }, {
        arm: false, reason: decision.reason,
        ...(decision.detail ? { detail: decision.detail } : {}), ...(decision.matchedPaths?.length ? { matchedPaths: decision.matchedPaths } : {}),
    }, undefined, pullRequest?.baseRef);
}
