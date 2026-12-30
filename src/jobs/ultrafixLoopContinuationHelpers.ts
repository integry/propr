import { reviewedHeadStillCurrent, REVIEWED_HEAD_CHANGED, ReviewedHeadChangedError } from './ultrafixReviewedHead.js';
import { createHash } from 'node:crypto';
import { ultrafixInstructionText, type UltrafixOutcome } from '@propr/shared';
import {
    generateCorrelationId,
    parentScopeFromIssueBody,
    getIssueQueue,
    getPendingPrCommentsKey,
    withUltrafixLabelTransition,
} from '@propr/core';
import {
    checkReadiness,
    areChecksReadyForUltrafix,
    clearDeferredContinuationIfCurrent,
    clearUltrafixStateIfCurrent,
    completeLoop,
    getUltrafixStateKey,
    hasReviewReachedGoal,
    getUltrafixAutomaticWorkEpoch,
    hasFollowUpJobsForPR,
    hasPendingBatchedComments,
    isUltrafixAutomaticWorkCurrent,
    loadState,
    type UltrafixCiObservation,
    type UltrafixLoopState,
    type StaleTerminalExpectation,
    type UltrafixReadinessResult,
} from './ultrafixOrchestrationService.js';
import type { UltrafixAction } from './ultrafixOrchestrationService.js';
import { requiresPassingChecks } from './ultrafixReadinessPolicy.js';
import type { ReviewOutputStatus } from './reviewCommentGatherer.js';
import type {
    ContinuationResult,
    UltrafixContinuationParams,
    ChecksPassingFn,
    GetPRHeadFn,
    GetCheckRunsStatusFn,
} from './ultrafixLoopContinuation.js';
import { maybeEnableAutoMerge, postPrComment, removeUltrafixLabel } from './ultrafixLoopGithub.js';
import { finalizeEpicPullRequest } from './epicPrFinalization.js';
import { publishUltrafixLoopEndStatus } from './proprReviewStatus.js';
import { buildUltrafixStopNoticeHeader, stopNoticeExplanation } from './ultrafixStopNotice.js';
import { LIVE_QUEUE_JOB_STATES, recordUltrafixStepEnqueue } from './ultrafixStepEnqueueMarker.js';
import { ULTRAFIX_EPIC_INCOMPLETE_REASON } from './ultrafixJournal.js';
import { loadSecretRedaction, mustImplementFindings, type UltrafixDisputedFinding } from './ultrafixFindingDisputes.js';

export {
    getUltrafixLabelState,
    hasUltrafixLabel,
    maybeEnableAutoMerge,
    postPrComment,
    removeUltrafixLabel,
    updatePrComment,
    type UltrafixLabelState,
} from './ultrafixLoopGithub.js';

/** The merged and total counts of the partial epic review the loop state retained; null for any other scope. */
export function retainedPartialEpic(state: Pick<UltrafixLoopState, 'originalScopeIsEpic' | 'originalScopeEpicReview'>): { mergedCount: number; totalCount: number } | null {
    const progress = state.originalScopeIsEpic === true ? state.originalScopeEpicReview?.epicProgress : undefined;
    return progress?.partial ? { mergedCount: progress.mergedCount, totalCount: progress.totalCount } : null;
}

/** Finish a loop without allowing an older automatic job to clean up newer work. */
export async function finishUltrafixLoop(input: {
    params: UltrafixContinuationParams;
    state: UltrafixLoopState;
    latestScore: number | null;
    reviewStatus: ReviewOutputStatus;
    isPartial: boolean;
    decisionReason: string;
    unresolvedReviewComments?: number[];
    staleTerminalExpectation?: StaleTerminalExpectation;
    /** The step stopped on a reported blocker. */
    blocked?: boolean;
    /** The review left only stylistic blockers, so no fix was scheduled. */
    styleFindingsOnly?: boolean;
    /** Findings raised a third time after a decline: the loop ends with `findings_disputed`. */
    disputedFindings?: readonly UltrafixDisputedFinding[];
    /** The review score stopped improving for the stall limit: the loop ends with `stalled`. */
    stalled?: boolean;
    /** Plain-words reason for the stop notice when none of the cases above applies. */
    stopExplanation?: string;
}): Promise<ContinuationResult> {
    const { params, state, latestScore, reviewStatus, isPartial, decisionReason, blocked, styleFindingsOnly } = input;
    const disputed = input.disputedFindings?.length ? input.disputedFindings : null;
    const { owner, repo, pullRequestNumber, completedAction, redisClient, correlatedLogger } = params;
    const workEpoch = params.ultrafixMeta?.workEpoch ?? 0;
    const identity = { owner, repo, pr: pullRequestNumber };

    const goalMet = completedAction === 'review'
        && hasReviewReachedGoal(reviewStatus, latestScore, state.goal, isPartial);
    // A partial epic review judged only the merged plan issues: meeting the goal
    // ends the run, but it is not the epic's final review, so it is no success.
    // The loop state keeps the progress of the last epic review, so a caller that
    // finishes from a recorded score (recovery, re-arm) is held to it too.
    const epicIncomplete = goalMet ? params.epicIncomplete ?? retainedPartialEpic(state) : null;
    const goalReached = goalMet && !epicIncomplete;
    let finalScore = latestScore;
    let finalCycle = state.cycleCount;
    const outcome: UltrafixOutcome = goalReached ? 'goal_reached' : epicIncomplete ? 'epic_incomplete' : blocked ? 'stopped'
        : disputed ? 'findings_disputed' : input.stalled ? 'stalled'
        : styleFindingsOnly ? 'style_findings_only' : state.escalation?.exhausted ? 'failed' : 'cycles_exhausted';
    const completionReason = epicIncomplete
        ? `${ULTRAFIX_EPIC_INCOMPLETE_REASON}: ${epicIncomplete.mergedCount} of ${epicIncomplete.totalCount} plan issues merged (${decisionReason})`
        : decisionReason;
    const epicFinalization = {
        owner, repo, pullRequestNumber, correlationId: params.correlationId, currentJobId: params.currentJobId,
        outcome, goal: state.goal, workEpoch,
        ...(params.reviewedHead && { expectedHeadSha: params.reviewedHead }),
    };
    let headChanged = false;
    const finishResult = await withUltrafixLabelTransition(redisClient, identity, async () => {
        if (!await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)) return false;
        if (!await reviewedHeadStillCurrent(params)) { headChanged = true; return false; }
        // The network read above must not relax the existing epoch fence.
        if (!await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)) return false;
        const completedState = await completeLoop(redisClient, {
            ...identity,
            completionStatus: goalReached ? 'succeeded' : 'failed',
            completionReason,
            finalScore: latestScore,
            workEpoch,
            outcome,
            staleTerminalExpectation: input.staleTerminalExpectation,
            ...(params.reviewedHead && { reviewGuard: { headSha: params.reviewedHead,
                confirm: () => reviewedHeadStillCurrent(params), onMoved: () => { headChanged = true; } } }),
            // A blocked fix never completed, so the loop stopped in that fix's cycle.
            ...(blocked ? { endedOn: { action: 'fix' as const, completed: false } } : {}),
        });
        if (!completedState) return false;
        if ((params.reviewedHead || input.staleTerminalExpectation)
            && (!await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)
                || await redisClient.get(getUltrafixStateKey(owner, repo, pullRequestNumber)) !== JSON.stringify(completedState))) return false;
        finalScore = completedState.finalScore;
        finalCycle = completedState.finalCycle ?? finalCycle;
        if (!goalReached) {
            const redact = disputed ? await loadSecretRedaction() : (text: string) => text;
            const manualReason = stopNoticeExplanation({
                ...input, completedAction, epicIncomplete, disputed, redact,
                // The saved state holds the history including the review that stalled.
                stalled: input.stalled ? completedState : null,
            });
            const remaining = input.unresolvedReviewComments?.map(id =>
                `[review #${id}](https://github.com/${owner}/${repo}/pull/${pullRequestNumber}#issuecomment-${id})`);
            await postPrComment({
                owner,
                repo,
                pullRequestNumber,
                body: buildUltrafixStopNoticeHeader({
                    goal: state.goal, lastScore: completedState.finalScore,
                    cycle: completedState.finalCycle, maxCycles: completedState.maxCycles,
                }) + manualReason + (remaining?.length ? `\n\nUnresolved findings in ${remaining.join(', ')}.` : ''),
                correlatedLogger,
            });
            // The loop is over: the label must not keep advertising it as in progress.
            await removeUltrafixLabel(owner, repo, pullRequestNumber, correlatedLogger);
            // A completed epic's PR: nothing is merged; the plan's policy sends a "needs attention" notification.
            await finalizeEpicPullRequest({ ...epicFinalization, score: completedState.finalScore }, correlatedLogger);
            return true;
        }

        // Keep the bound successful receipt across label removal and future
        // epochs. A newer head must earn its own passing review.
        const stateSettled = params.reviewedHead
            ? (await isUltrafixAutomaticWorkCurrent(redisClient, identity, workEpoch)
                && await redisClient.get(getUltrafixStateKey(owner, repo, pullRequestNumber)) === JSON.stringify(completedState))
            : await clearUltrafixStateIfCurrent(redisClient, identity, workEpoch);
        if (!stateSettled) return false;
        await clearDeferredContinuationIfCurrent(redisClient, identity, workEpoch);
        await removeUltrafixLabel(owner, repo, pullRequestNumber, correlatedLogger);
        await maybeEnableAutoMerge(
            { owner, repo, pullRequestNumber, correlationId: params.correlationId, currentJobId: params.currentJobId, expectedHeadSha: params.reviewedHead },
            correlatedLogger,
        );
        // A completed epic's PR: policy `merge` hands it to auto-merge, `review` notifies it is ready.
        await finalizeEpicPullRequest({ ...epicFinalization, score: completedState.finalScore }, correlatedLogger);
        return true;
    });
    if (!finishResult) return { continued: false, reason: headChanged ? REVIEWED_HEAD_CHANGED : 'ultrafix_superseded' };
    // The loop is over: the last reviewed head's `ProPR review` status shows the final review.
    await publishUltrafixLoopEndStatus({ owner, repo, pullRequestNumber, goalReached, expectedHeadSha: params.reviewedHead, redis: redisClient }, { logger: correlatedLogger });

    correlatedLogger.info(
        { pullRequestNumber, reason: completionReason, cycleCount: state.cycleCount, finalCycle, goalReached, outcome },
        'Ultrafix loop: loop finished',
    );
    return {
        continued: false,
        reason: completionReason,
        score: finalScore,
        cycleCount: state.cycleCount,
        outcome,
        goal: state.goal,
        maxCycles: state.maxCycles,
    };
}

/**
 * Deterministic queue identity for one Ultrafix step. The epoch scopes it to the
 * owning automatic work and the step number separates later cycles in that epoch,
 * so concurrent resume triggers for the same step collapse into one job.
 *
 * The readable prefix is joined with `-`, which owner and repository names may
 * also contain (`acme-tools/web` vs `acme/tools-web`), so the suffix hashes the
 * structured tuple to keep one PR's step from matching another repository's.
 */
export function getUltrafixStepJobId(
    owner: string,
    repo: string,
    pullRequestNumber: number,
    step: { action: UltrafixAction; workEpoch: number; stepNumber: number },
): string {
    const identity = createHash('sha256')
        .update(JSON.stringify([owner, repo, pullRequestNumber, step.action, step.workEpoch, step.stepNumber]))
        .digest('hex')
        .slice(0, 32);
    return `pr-comments-batch-${owner}-${repo}-${pullRequestNumber}-ultrafix-${step.action}-${step.workEpoch}-${step.stepNumber}-${identity}`;
}

function isDuplicateJobError(err: unknown): boolean {
    const error = err as { name?: string; message?: string } | null;
    return error?.name === 'JobAlreadyExistsError' || /already exists/i.test(error?.message ?? '');
}

/** Validate the durable original command, including for recovered synthetic steps. */
function ultrafixAdmissionParent(params: UltrafixContinuationParams): string | undefined {
    const { owner, repo, pullRequestNumber, ultrafixMeta } = params;
    if (!ultrafixMeta?.sourceCommentId) return undefined;
    return parentScopeFromIssueBody(ultrafixMeta.instructions, {
        repoOwner: owner, repoName: repo, number: pullRequestNumber,
        commentId: ultrafixMeta.sourceCommentId, commentType: ultrafixMeta.sourceCommentType,
    });
}

/**
 * Job data of a fix step: the loop's open findings raised again after a decline.
 * A failed state read is thrown, never treated as "none": a fix queued without
 * these findings could decline them again, so no job is queued and the step fails.
 * A validation step receives them too, to leave them out: it may not decline them.
 */
async function mustImplementJobData(
    params: UltrafixContinuationParams,
    nextAction: UltrafixAction,
): Promise<{ ultrafixInstructionFix?: true; ultrafixMustImplementFindings?: Array<{ sourceCommentId: number; id: string }> }> {
    if (nextAction !== 'fix' && nextAction !== 'validate') return {};
    const state = await loadState(params.redisClient, params.owner, params.repo, params.pullRequestNumber);
    const required = mustImplementFindings(state?.findingLifecycle);
    const instructionFix = nextAction === 'fix' && state?.pendingInstructionFix && state.workEpoch === (params.ultrafixMeta?.workEpoch ?? 0);
    return { ...(required.length > 0 && { ultrafixMustImplementFindings: required }), ...(instructionFix && { ultrafixInstructionFix: true }) };
}

/**
 * Enqueue the next Ultrafix step. `stepNumber` is the ordinal of the step
 * being enqueued for its action (completed count + 1).
 *
 * Returns false when the same step is already queued or running.
 */
export async function enqueueNextStep(
    params: UltrafixContinuationParams,
    nextAction: UltrafixAction,
    delayMs: number,
    stepNumber: number,
    confirmClaim?: () => Promise<boolean>,
): Promise<boolean> {
    const { owner, repo, pullRequestNumber, ultrafixMeta, correlatedLogger } = params;
    const nextCorrelationId = generateCorrelationId();
    const jobId = getUltrafixStepJobId(owner, repo, pullRequestNumber, {
        action: nextAction,
        workEpoch: ultrafixMeta?.workEpoch ?? 0,
        stepNumber,
    });
    const commandMode = nextAction;
    const requestedModels = nextAction === 'review' && ultrafixMeta?.reviewModel
        ? [ultrafixMeta.reviewModel]
        : undefined;

    // Findings raised again after a decline: this fix may not decline them a second time.
    const mustImplement = await mustImplementJobData(params, nextAction);

    const issueQueue = await getIssueQueue();
    // BullMQ silently ignores an add whose ID is retained in any state. A
    // finished attempt of this step never recorded its action, so it must not
    // block the retry; a pending one is the duplicate we want to skip.
    const existing = await issueQueue.getJob(jobId);
    if (existing) {
        const existingState = await existing.getState();
        if (existingState === 'completed' || existingState === 'failed') {
            await existing.remove();
        } else if (existingState !== 'unknown') {
            correlatedLogger.info(
                { pullRequestNumber, nextAction, jobId, existingState },
                'Ultrafix loop: next step already queued, skipping duplicate',
            );
            return false;
        }
        // 'unknown': the job vanished after getJob, so nothing holds the ID.
    }

    if (params.reviewedHead) {
        if (!await reviewedHeadStillCurrent(params)) throw new ReviewedHeadChangedError();
        if (!await isUltrafixAutomaticWorkCurrent(params.redisClient, { owner, repo, pr: pullRequestNumber }, ultrafixMeta?.workEpoch ?? 0)) return false;
    }
    if (confirmClaim && !await confirmClaim()) return false;
    try {
        await issueQueue.add('processPullRequestComment', {
            ...(params.userId ? { userId: params.userId } : {}),
            pullRequestNumber,
            agentAdmissionParent: ultrafixAdmissionParent(params),
            repoOwner: owner,
            repoName: repo,
            correlationId: nextCorrelationId,
            commandMode,
            commandInstructions: ultrafixInstructionText(ultrafixMeta?.instructions),
            ultrafixMeta,
            ...(nextAction !== 'review' && params.reviewedHead && { ultrafixReviewedHead: params.reviewedHead }),
            comments: [{
                id: 0,
                body: `/${nextAction}\nTriggered automatically by the ultrafix loop.`,
                author: 'propr-ultrafix',
                type: 'issue' as const,
                commandMode,
                ultrafixMeta,
            }],
            ...(requestedModels && { requestedModels }),
            ...mustImplement,
        }, {
            jobId,
            delay: delayMs,
        });
    } catch (err) {
        if (!isDuplicateJobError(err)) throw err;
        correlatedLogger.info(
            { pullRequestNumber, nextAction, jobId },
            'Ultrafix loop: next step already queued, skipping duplicate',
        );
        return false;
    }

    // Lets the stranded-loop sweep see this step while it is delayed, waits for capacity or runs.
    await recordUltrafixStepEnqueue(params.redisClient, { owner, repo, pr: pullRequestNumber }, {
        jobId, workEpoch: ultrafixMeta?.workEpoch ?? 0, delayMs,
    });
    correlatedLogger.info(
        { pullRequestNumber, nextAction, jobId, delayMs, nextCorrelationId },
        `Ultrafix loop: enqueued next ${nextAction} step`,
    );
    return true;
}

export interface UltrafixCIEvaluation {
    passing: boolean;
    /** Present when an exact-head check status was read and blocking checks are not passing. */
    ci?: UltrafixCiObservation;
}

export async function evaluateCIChecks(
    params: Pick<UltrafixContinuationParams, 'owner' | 'repo' | 'pullRequestNumber' | 'completedAction' | 'correlatedLogger'> & {
        nextAction: UltrafixAction;
    },
    deps: {
        areAllChecksPassing: ChecksPassingFn | null;
        getCurrentPRHead: GetPRHeadFn | null;
        getCheckRunsStatus: GetCheckRunsStatusFn | null;
    },
): Promise<UltrafixCIEvaluation> {
    const { owner, repo, pullRequestNumber, completedAction, nextAction, correlatedLogger } = params;
    if (!requiresPassingChecks(nextAction)) {
        correlatedLogger.debug(
            { pullRequestNumber, completedAction, nextAction },
            'Ultrafix readiness: allowing fix transition without passing CI checks',
        );
        return { passing: true };
    }
    if (!deps.getCurrentPRHead) {
        correlatedLogger.warn({ pullRequestNumber }, 'Ultrafix readiness: check_run deps not wired, assuming checks NOT passing');
        return { passing: false };
    }

    try {
        const headSha = await deps.getCurrentPRHead(owner, repo, pullRequestNumber);
        if (!headSha) return { passing: false };
        if (deps.getCheckRunsStatus) {
            // Wired to getCheckRunsStatusForRepo: nonBlockingChecks never gate the loop.
            const status = await deps.getCheckRunsStatus(owner, repo, headSha);
            correlatedLogger.debug({ pullRequestNumber, ...status, completedAction }, 'Ultrafix readiness: check runs status');
            const passing = areChecksReadyForUltrafix(status);
            return passing ? { passing } : { passing, ci: { headSha, status } };
        }
        return { passing: deps.areAllChecksPassing ? await deps.areAllChecksPassing(owner, repo, headSha) : false };
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message, pullRequestNumber }, 'Ultrafix readiness: failed to check CI status, assuming NOT passing (fail-closed)');
        return { passing: false };
    }
}

export async function evaluateCIChecksPassing(
    params: Parameters<typeof evaluateCIChecks>[0],
    deps: Parameters<typeof evaluateCIChecks>[1],
): Promise<boolean> {
    return (await evaluateCIChecks(params, deps)).passing;
}

/** Outstanding-work reason for a queued or running non-Ultrafix job on the PR. */
export const PR_JOBS_ACTIVE_REASON = 'pr_jobs_active';

/**
 * Ultrafix work for the PR that is still queued, running, or batched. Unlike
 * readiness this fails closed: when the queue or pending comments cannot be
 * read, the work is reported as unknown so no terminal decision is made blind.
 *
 * Any other queued or running job for the same PR (e.g. a manual `/fix` that
 * fenced the loop, or a CI-failure follow-up) is outstanding too: it has not
 * pushed yet, so a review re-armed now would review the wrong head.
 *
 * `currentStepsOnly` is set when the only outstanding work is Ultrafix steps of
 * the current epoch: their own continuation owns the loop. Steps of a fenced
 * epoch do not count, since their continuation will stop as superseded.
 */
export async function findOutstandingUltrafixWork(
    owner: string,
    repo: string,
    pullRequestNumber: number,
    redisClient: UltrafixContinuationParams['redisClient'],
): Promise<{ reasons: string[]; currentStepsOnly: boolean }> {
    const outstanding: string[] = [];
    let currentSteps = false;
    try {
        const issueQueue = await getIssueQueue();
        const jobs = await issueQueue.getJobs([...LIVE_QUEUE_JOB_STATES]) as Array<{ data: { repoOwner?: string; repoName?: string; pullRequestNumber?: number; ultrafixMeta?: { workEpoch?: number } } }>;
        const prJobs = jobs.filter(job => job.data.repoOwner === owner
            && job.data.repoName === repo
            && job.data.pullRequestNumber === pullRequestNumber);
        const steps = prJobs.filter(job => job.data.ultrafixMeta != null);
        if (prJobs.length > steps.length) outstanding.push(PR_JOBS_ACTIVE_REASON);
        if (steps.length > 0) {
            outstanding.push('follow_up_jobs_active');
            // Read after the scan: a step at this epoch was current once the scan saw it.
            const currentEpoch = await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pullRequestNumber)
                .catch(() => null);
            currentSteps = currentEpoch !== null
                && steps.every(job => (job.data.ultrafixMeta?.workEpoch ?? 0) === currentEpoch);
        }
    } catch {
        outstanding.push('follow_up_jobs_unknown');
    }
    try {
        if (await hasPendingBatchedComments(redisClient, getPendingPrCommentsKey(owner, repo, pullRequestNumber))) {
            outstanding.push('pending_comments_exist');
        }
    } catch {
        outstanding.push('pending_comments_unknown');
    }
    return { reasons: outstanding, currentStepsOnly: currentSteps && outstanding.length === 1 };
}

export async function evaluateReadiness(
    params: UltrafixContinuationParams,
    nextAction: UltrafixAction,
    deps: {
        areAllChecksPassing: ChecksPassingFn | null;
        getCurrentPRHead: GetPRHeadFn | null;
        getCheckRunsStatus: GetCheckRunsStatusFn | null;
    },
): Promise<UltrafixReadinessResult> {
    const { owner, repo, pullRequestNumber, redisClient, correlatedLogger, currentJobId, completedAction } = params;
    const ciEvaluation = await evaluateCIChecks(
        { owner, repo, pullRequestNumber, completedAction, nextAction, correlatedLogger },
        deps,
    );

    let followUpJobsExist = false;
    try {
        followUpJobsExist = await hasFollowUpJobsForPR(owner, repo, pullRequestNumber, async () => {
            const issueQueue = await getIssueQueue();
            const jobs = await issueQueue.getJobs(['waiting', 'active', 'delayed']);
            const filtered = currentJobId ? jobs.filter((job) => job.id !== currentJobId) : jobs;
            return filtered as Array<{ data: { repoOwner?: string; repoName?: string; pullRequestNumber?: number; ultrafixMeta?: unknown } }>;
        });
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message, pullRequestNumber }, 'Ultrafix readiness: failed to inspect queue, assuming no conflicts');
    }

    let pendingComments = false;
    try {
        pendingComments = await hasPendingBatchedComments(redisClient, getPendingPrCommentsKey(owner, repo, pullRequestNumber));
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message, pullRequestNumber }, 'Ultrafix readiness: failed to check pending comments, assuming none');
    }

    const readiness = checkReadiness({
        allChecksPassing: ciEvaluation.passing,
        hasFollowUpJobs: followUpJobsExist,
        hasPendingComments: pendingComments,
    });
    return ciEvaluation.ci ? { ...readiness, ci: ciEvaluation.ci } : readiness;
}
