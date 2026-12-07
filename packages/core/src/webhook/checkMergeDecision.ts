import type logger from '../utils/logger.js';
import { recordAutoMergeDecisionEvent, type AutoMergeDecisionEventReason, type PullRequestSnapshot } from '../services/autoMergeGate.js';
import type { AutoMergeDecision, AutoMergePolicyMethod } from '../workflow/autoMergePolicy.js';
import type { AutoMergeEligibility, AutoMergeEligibilityReason } from './autoMergeEvaluation.js';

/**
 * Journal entries for the end of a direct merge evaluation (`check_merge`): the
 * merge, or a refusal by eligibility (a failed Ultrafix loop, a failing review
 * of the head) or by the policy. Recorded once per head and reason, however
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

/** A PR that never requested auto-merge is no auto-merge decision; every other refusal is. */
const NOT_REQUESTED_REASONS: ReadonlySet<AutoMergeEligibilityReason> = new Set(['no_auto_merge_label', 'epic_without_label']);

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

/**
 * Journal an eligibility refusal. Transient refusals wait for a later event, and a
 * PR that never requested auto-merge is no decision; any other refusal is final.
 */
export async function recordEligibilityRefusal(
    ctx: CheckMergeContext, headSha: string, eligibility: AutoMergeEligibility, reason: AutoMergeEligibilityReason,
): Promise<void> {
    if (eligibility !== 'ineligible' || NOT_REQUESTED_REASONS.has(reason)) return;
    await recordCheckMergeDecision({ ...ctx, headSha }, { arm: false, reason }, 'refused');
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
