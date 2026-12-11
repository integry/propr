/**
 * The one status of a ProPR pull request: whether it is being worked on,
 * needs a human, or is ready to merge. Every surface (the PR body block, the
 * MCP pull request tools, the work overview) reads this computation; do not
 * add a second derivation.
 *
 * `computePullRequestStatus` is pure: it decides from facts gathered by
 * `loadPullRequestStatusFacts`, so each rule can be tested without GitHub,
 * Redis or a database.
 */

import { ultrafixActiveCycle } from '@propr/shared';
import type { EpicMergeProgress } from '../../webhook/epicMergeProgress.js';

export type PullRequestStatusState = 'working' | 'needs_attention' | 'ready' | 'none';

/** What is happening on the pull request right now. */
export type PullRequestActivity =
    | 'implementing'
    | 'follow_up'
    | 'review'
    | 'resolving_conflicts'
    | 'ultrafix'
    | 'waiting_for_ci'
    | 'queued'
    /** GitHub is still computing whether the pull request conflicts with its base. */
    | 'checking_mergeability';

/** Why a pull request needs a human. */
export type PullRequestAttentionReason =
    | 'last_run_failed'
    | 'conflict_resolution_failed'
    | 'ultrafix_stopped'
    | 'check_failed'
    | 'merge_conflict'
    | 'review_below_goal'
    /** The latest review round reached the goal, but one of its reviewers reported a blocker. */
    | 'review_blockers'
    | 'checks_unavailable'
    /** Epic: a sub-PR needs a person. */
    | 'epic_child_needs_attention'
    /** Epic: a sub-PR is ready and waits to be merged into the epic branch. */
    | 'epic_child_ready'
    /** Epic: an issue's run stopped on a blocker the agent reported, and waits on a person. */
    | 'epic_issue_blocked'
    /**
     * Epic: no sub-PR or issue read is working, but sub-PRs left unread by the
     * read budget could be, so whether the epic waits on a person is unknown.
     * The status sync does not publish it (isUndeterminedPullRequestStatus).
     */
    | 'epic_children_unread'
    /** Epic: the plan's execution queue is paused. */
    | 'epic_queue_paused'
    /** Epic: issues are left, but nothing runs or is queued to start. */
    | 'epic_idle';

/** A ProPR task recorded for the pull request. */
export interface PullRequestStatusTask {
    /** `issue`, `pr-comment`, `review`, `merge_conflict`, … */
    type: string;
    /** For `pr-comment` tasks: whether the run is a `/review` or a follow-up. */
    mode: 'review' | 'follow_up' | null;
    /** Latest task state (`pending`, `processing`, …, `completed`, `failed`, `cancelled`). */
    state: string;
    createdAt: string;
}

export interface PullRequestStatusUltrafix {
    pinnedRoles?: { reviewer: string; fixer: string };
    active: boolean;
    /** Completed fix cycles. */
    cycleCount: number;
    maxCycles: number;
    goal: number;
    /** `failed` means the loop ended without reaching its goal. */
    completionStatus: 'succeeded' | 'failed' | null;
    completionReason: string | null;
    finalScore: number | null;
    /** Cycle the loop stopped in (ultrafixStepCycle); null for state written before it was recorded. */
    finalCycle?: number | null;
    completedAt: string | null;
    /** The loop holds its next step back until checks on the head settle. */
    waitingForCi: boolean;
}

export interface PullRequestStatusChecks {
    /** False when GitHub could not be read completely, so a pass cannot be asserted. */
    complete: boolean;
    /**
     * A GitHub check read rejected (transport, rate limit): a transient gap the
     * reconciliation retries. Checks left unread by the page budget are
     * incomplete without it, a limit no retry lifts.
     */
    readFailed?: boolean;
    /**
     * GitHub listed at least one check run or commit status for the head,
     * non-blocking ones included; absent when not known. None listed is either
     * a head whose checks have not started yet or a repository without CI
     * (PullRequestStatusFacts.checksAwaitedForMs tells them apart).
     */
    reported?: boolean;
    passed: number;
    failed: number;
    pending: number;
    /** Blocking check runs that concluded skipped: neither passed nor failed. Absent: none. */
    skipped?: number;
    /**
     * Blocking check runs that were cancelled and not run again: no verdict,
     * so neither passed nor failed, but they keep the PR from being ready as a
     * failure does. Absent: none.
     */
    cancelled?: number;
    failedNames: string[];
    /** Names of the `cancelled` check runs. */
    cancelledNames?: string[];
}

/** An open sub-PR of an epic: a pull request into the epic branch. */
export interface EpicChildStatus {
    prNumber: number;
    /** The plan issue the sub-PR implements, when known. */
    issueNumber: number | null;
    title: string | null;
    /** The sub-PR's own status, from this computation; null when it is not a ProPR pull request, or was not read. */
    status: PullRequestStatus | null;
    /** The status was not read in this update nor kept from an earlier one (the read budget): null `status` then says nothing about the sub-PR. */
    statusUnread?: boolean;
}

/** A plan issue of an epic, without a sub-PR. */
export interface EpicIssueRef {
    issueNumber: number;
    title: string | null;
    /** A run is implementing the issue now. */
    working?: boolean;
    /** The issue's run stopped on a blocker the agent reported (the queue's recorded reason): nothing runs until a person acts. */
    blocked?: boolean;
}

/**
 * What an epic pull request's status is computed from. The counts come from
 * the epic merge progress computation (computeEpicMergeProgress).
 */
export interface EpicStatusFacts {
    merged: number;
    total: number;
    /** Open sub-PRs into the epic branch. */
    children?: EpicChildStatus[];
    /** Plan issues that started and have no sub-PR yet. */
    startedIssues?: EpicIssueRef[];
    /** Plan issues that have not started, in queue order. */
    upNext?: EpicIssueRef[];
    /**
     * The plan's queue starts an issue now: one its dispatcher claimed, or one whose prerequisites are
     * satisfied with a slot free. Not while an issue the queue waits for sits in a sub-PR that is not merged.
     */
    nextIssueQueued?: boolean;
    /** The issue the queue starts now, when `nextIssueQueued` (one of `upNext`); none: the first of `upNext`. */
    nextIssue?: number;
    queuePaused?: boolean;
    /** The full merge progress, for the epic progress comment. */
    progress?: EpicMergeProgress;
    planName?: string | null;
    /** The epic branch, for the epic progress lease. */
    epicBranch?: string;
    /** Sub-PRs were left unread (the read budget): another update should read them (pullRequestStatusEpicChildReads). */
    continueChildReads?: boolean;
}

/** What the status block says an epic is doing or waits on. */
export interface EpicStatusFocus {
    prNumber: number | null;
    issueNumber: number | null;
    /** The sub-PR's status when the focus is a sub-PR. */
    status: PullRequestStatus | null;
}

export interface EpicStatusDetail {
    merged: number;
    total: number;
    focus?: EpicStatusFocus | null;
    /** Open sub-PRs whose status was not read (the read budget), for `epic_children_unread`. */
    unreadChildren?: number;
}

export interface PullRequestStatusFacts {
    pullRequest: {
        state: string;
        merged: boolean;
        headSha: string;
        /** GitHub's mergeability; null while GitHub is still computing it. */
        mergeable: boolean | null;
    };
    /** ProPR created the pull request (task, plan issue, goal or epic). */
    isProprPullRequest: boolean;
    /** ProPR tasks for the pull request, newest first. */
    tasks: PullRequestStatusTask[];
    /** BullMQ jobs for the pull request that have not started yet. */
    queuedJobs: number;
    ultrafix: PullRequestStatusUltrafix | null;
    checks: PullRequestStatusChecks;
    /**
     * The head lists no check yet, and checks may still appear for it (a push
     * moments ago, in a repository that reports checks): the status waits this
     * many more milliseconds for them, as it waits for pending ones. Null or
     * absent: it does not wait (pullRequestStatusCheckWait).
     */
    checksAwaitedForMs?: number | null;
    /**
     * The latest review round's score, null when the PR was never reviewed. A
     * round with several reviewers (one `/review` asking several models) gives
     * its lowest score, whatever order they posted in (latestReviewRound).
     */
    latestReviewScore: number | null;
    /** Blockers every reviewer of the latest round reported together; null or absent when unknown. */
    latestReviewBlockers?: number | null;
    /** The head the latest review score was given for; null or absent when not recorded. */
    latestReviewHeadSha?: string | null;
    /** Instance Ultrafix rating goal. */
    ratingGoal: number;
    /** Present for an epic pull request ProPR recorded for its plan. */
    epic: EpicStatusFacts | null;
    /**
     * ProPR suspended the validation of the current head for a follow-up
     * implementation (the worker's pr_ci_suspensions record): every CI run on
     * it, a manual re-run included, is cancelled until the follow-up finishes.
     * `cancelledRuns`: runs the suspension cancelled and has not brought back.
     * Null or absent: not suspended.
     */
    ciSuspension?: PullRequestCiSuspension | null;
    /**
     * Failed checks of the current head that look like a runner or network
     * problem, for which ProPR starts no code follow-up and a person re-runs
     * the failed jobs; derived from the head's checks on each read. Null or
     * absent: none.
     */
    ciRunnerProblem?: PullRequestCiRunnerProblem | null;
}

export interface PullRequestCiSuspension { cancelledRuns: number }
/** `jobs`: the failed check (job) names, in check order; never empty. */
export interface PullRequestCiRunnerProblem { jobs: string[] }

/** The counts the status line shows; skipped and cancelled checks are counted apart from passed ones, and only when there are any. */
export interface PullRequestStatusCheckCounts { passed: number; failed: number; pending: number; skipped?: number; cancelled?: number }

function checkCounts(checks: PullRequestStatusChecks): PullRequestStatusCheckCounts {
    const { passed, failed, pending, skipped, cancelled } = checks;
    return { passed, failed, pending, ...(skipped ? { skipped } : {}), ...(cancelled ? { cancelled } : {}) };
}

function cancelledChecks(checks: PullRequestStatusChecks): Pick<PullRequestStatusDetail, 'cancelledChecks'> {
    return checks.cancelledNames?.length ? { cancelledChecks: [...checks.cancelledNames] } : {};
}

export interface PullRequestStatusDetail {
    activity: PullRequestActivity | null;
    /** Present while an Ultrafix loop is active. */
    ultrafix: { cycle: number; maxCycles: number; pinnedRoles?: PullRequestStatusUltrafix['pinnedRoles'] } | null;
    /** Present when an Ultrafix loop stopped without reaching its goal. */
    ultrafixStopped: { cycles: number; finalScore: number | null; reason: string | null } | null;
    reviewScore: number | null;
    ratingGoal: number;
    checks: PullRequestStatusCheckCounts | null;
    reason: PullRequestAttentionReason | null;
    /** Failed blocking check names, for `check_failed`. */
    failedChecks: string[];
    /** Cancelled blocking check names, for `check_failed` (PullRequestStatusChecks.cancelled); absent: none. */
    cancelledChecks?: string[];
    epic: EpicStatusDetail | null;
    /** The head's validation is suspended for a follow-up (PullRequestStatusFacts.ciSuspension); absent: not suspended. */
    ciSuspension?: PullRequestCiSuspension;
    /** Runner-problem failures of the head, until the pull request is ready (PullRequestStatusFacts.ciRunnerProblem); absent: none. */
    ciRunnerProblem?: PullRequestCiRunnerProblem;
}

export interface PullRequestStatus {
    state: PullRequestStatusState;
    detail: PullRequestStatusDetail;
}

/** Task states after which a task no longer runs; every other state is active. */
export const TERMINAL_TASK_STATES: readonly string[] = ['completed', 'failed', 'cancelled'];
const TERMINAL_STATES = new Set(TERMINAL_TASK_STATES);

export function isActiveTaskState(state: string): boolean {
    return !TERMINAL_STATES.has(state);
}

function taskActivity(task: PullRequestStatusTask): PullRequestActivity {
    if (task.type === 'merge_conflict') return 'resolving_conflicts';
    if (task.type === 'review' || task.mode === 'review') return 'review';
    if (task.type === 'pr-comment') return 'follow_up';
    return 'implementing';
}

/**
 * ProPR work on the pull request: a task running, an active Ultrafix loop or a
 * queued job. Checks still pending are not ProPR work: they hold the status at
 * working only when no confirmed problem needs a person (computePullRequestStatus).
 */
function activeProprWork(facts: PullRequestStatusFacts): PullRequestActivity | null {
    const active = facts.tasks.find(task => isActiveTaskState(task.state));
    if (active) return taskActivity(active);
    if (facts.ultrafix?.active) return facts.ultrafix.waitingForCi || checksOutstanding(facts) ? 'waiting_for_ci' : 'ultrafix';
    if (facts.queuedJobs > 0) return 'queued';
    return null;
}

/** The loop ended short of its goal, and no ProPR run started on the PR since. */
function stoppedUltrafix(facts: PullRequestStatusFacts): PullRequestStatusUltrafix | null {
    const loop = facts.ultrafix;
    if (!loop || loop.active || loop.completionStatus !== 'failed') return null;
    const completedAt = Date.parse(loop.completedAt ?? '');
    const newestTask = Date.parse(facts.tasks[0]?.createdAt ?? '');
    if (Number.isFinite(completedAt) && Number.isFinite(newestTask) && newestTask > completedAt) return null;
    return loop;
}

/** Checks on the head have not concluded: some are pending, or none has appeared yet on a head that should have some. */
function checksOutstanding(facts: PullRequestStatusFacts): boolean {
    return facts.checks.pending > 0 || (facts.checksAwaitedForMs ?? 0) > 0;
}

function reviewBelowGoal(facts: PullRequestStatusFacts): boolean {
    return facts.latestReviewScore !== null && facts.latestReviewScore < facts.ratingGoal;
}

/** A reviewer of the latest round reported a blocker; the round's score cannot outweigh it. */
function reviewHasBlockers(facts: PullRequestStatusFacts): boolean {
    return facts.latestReviewScore !== null && (facts.latestReviewBlockers ?? 0) > 0;
}

/** The latest review score was given for an older head than the current one (a fix was pushed since). */
function reviewForOlderHead(facts: PullRequestStatusFacts): boolean {
    return !!facts.latestReviewHeadSha && facts.latestReviewHeadSha !== facts.pullRequest.headSha;
}

/**
 * A problem that is established whatever the checks still pending conclude:
 * no pending check can undo a failed run or check, a stopped loop, a conflict
 * or a review score of the current head. A score given for an older head is
 * not established for the new one while its checks are outstanding: a fix was
 * pushed, and the PR waits for its CI (computeSinglePullRequestStatus).
 */
function confirmedAttentionReason(facts: PullRequestStatusFacts): PullRequestAttentionReason | null {
    const latest = facts.tasks[0];
    if (latest?.state === 'failed') return latest.type === 'merge_conflict' ? 'conflict_resolution_failed' : 'last_run_failed';
    if (stoppedUltrafix(facts)) return 'ultrafix_stopped';
    if (facts.checks.failed > 0 || (facts.checks.cancelled ?? 0) > 0) return 'check_failed';
    if (facts.pullRequest.mergeable === false) return 'merge_conflict';
    const reviewEstablished = !(reviewForOlderHead(facts) && checksOutstanding(facts));
    if (reviewBelowGoal(facts) && reviewEstablished) return 'review_below_goal';
    if (reviewHasBlockers(facts) && reviewEstablished) return 'review_blockers';
    return null;
}

function emptyDetail(facts: PullRequestStatusFacts): PullRequestStatusDetail {
    return {
        activity: null, ultrafix: null, ultrafixStopped: null, reviewScore: facts.latestReviewScore, ratingGoal: facts.ratingGoal,
        checks: null, reason: null, failedChecks: [], epic: facts.epic ? { merged: facts.epic.merged, total: facts.epic.total, focus: null } : null,
    };
}

/**
 * Computes the status of a pull request from its facts. `ready` is only ever
 * reported once nothing is running, every blocking check on the current head
 * completed and passed, and GitHub has determined that the PR does not
 * conflict with its base; a review score alone never makes a PR ready. A
 * head that lists no check yet is waited on like pending checks while its
 * checks may still appear (PullRequestStatusFacts.checksAwaitedForMs).
 */
export function computePullRequestStatus(facts: PullRequestStatusFacts): PullRequestStatus {
    const base = emptyDetail(facts);
    if (facts.pullRequest.state !== 'open' || facts.pullRequest.merged || !facts.isProprPullRequest) {
        return { state: 'none', detail: base };
    }
    // Every recorded epic, including one whose remaining issues were all closed
    // without a merge (total 0): its review score is never shown or held against it.
    if (facts.epic) return computeEpicStatus(facts, facts.epic);
    return computeSinglePullRequestStatus(facts, base);
}

/**
 * What CI cannot say for itself: a suspension that cancels every run on the
 * head, and failed checks that look like a runner problem, which a person re-runs.
 * A runner problem says nothing more once the pull request is ready.
 */
function withCiNotes(status: PullRequestStatus, facts: PullRequestStatusFacts): PullRequestStatus {
    const suspension = facts.ciSuspension ?? null;
    const runner = status.state === 'ready' ? null : facts.ciRunnerProblem ?? null;
    if (!suspension && !runner) return status;
    return {
        ...status,
        detail: {
            ...status.detail,
            ...(suspension ? { ciSuspension: { ...suspension } } : {}),
            ...(runner ? { ciRunnerProblem: { jobs: [...runner.jobs] } } : {}),
        },
    };
}

function computeSinglePullRequestStatus(facts: PullRequestStatusFacts, base: PullRequestStatusDetail): PullRequestStatus {
    return withCiNotes(computeSingleStatusState(facts, base), facts);
}

function computeSingleStatusState(facts: PullRequestStatusFacts, base: PullRequestStatusDetail): PullRequestStatus {
    const detail: PullRequestStatusDetail = { ...base, checks: checkCounts(facts.checks), failedChecks: [...facts.checks.failedNames], ...cancelledChecks(facts.checks) };
    const loop = facts.ultrafix;
    if (loop?.active) detail.ultrafix = { cycle: ultrafixActiveCycle(loop.cycleCount, loop.maxCycles), maxCycles: loop.maxCycles, ...(loop.pinnedRoles && { pinnedRoles: loop.pinnedRoles }) };

    const activity = activeProprWork(facts);
    if (activity) return { state: 'working', detail: { ...detail, activity } };

    const reason = confirmedAttentionReason(facts);
    if (reason) {
        const stopped = reason === 'ultrafix_stopped' && loop
            ? { cycles: loop.finalCycle ?? loop.cycleCount, finalScore: loop.finalScore, reason: loop.completionReason }
            : null;
        return { state: 'needs_attention', detail: { ...detail, reason, ultrafixStopped: stopped } };
    }
    // Nothing ProPR runs is left and nothing is known to be wrong: the checks
    // still pending, or not yet started on a new head, decide, so the PR is
    // neither ready nor needs a person yet.
    if (checksOutstanding(facts)) return { state: 'working', detail: { ...detail, activity: 'waiting_for_ci' } };
    if (!facts.checks.complete) return { state: 'needs_attention', detail: { ...detail, reason: 'checks_unavailable' } };
    // Unknown mergeability has not established that the PR is free of conflicts.
    if (facts.pullRequest.mergeable === null) return { state: 'working', detail: { ...detail, activity: 'checking_mergeability' } };
    return { state: 'ready', detail };
}

function childFocus(child: EpicChildStatus): EpicStatusFocus {
    return { prNumber: child.prNumber, issueNumber: child.issueNumber, status: child.status };
}

function issueFocus(issue: EpicIssueRef | undefined): EpicStatusFocus | null {
    return issue ? { prNumber: null, issueNumber: issue.issueNumber, status: null } : null;
}

/**
 * The status of an epic pull request, whose own branch only receives merges:
 * until every issue is merged it follows its sub-PRs and the plan's queue;
 * once they are, it is ready like any pull request, from its own checks and
 * mergeability. An epic shows no review score. An epic with no issue left to
 * count (every remaining issue closed without a merge) is ready the same way,
 * and shows no progress count.
 */
function computeEpicStatus(facts: PullRequestStatusFacts, epic: EpicStatusFacts): PullRequestStatus {
    const own: PullRequestStatusFacts = { ...facts, latestReviewScore: null, latestReviewBlockers: null };
    const base: PullRequestStatusDetail = { ...emptyDetail(own), epic: { merged: epic.merged, total: epic.total, focus: null } };
    if (epic.merged >= epic.total) return computeSinglePullRequestStatus(own, base);
    // The epic branch's own CI notes hold while its issues are still merging, too.
    return withCiNotes(computeUnfinishedEpicStatus(facts, own, epic, base), facts);
}

function computeUnfinishedEpicStatus(
    facts: PullRequestStatusFacts, own: PullRequestStatusFacts, epic: EpicStatusFacts, base: PullRequestStatusDetail,
): PullRequestStatus {

    const detail: PullRequestStatusDetail = { ...base, checks: checkCounts(facts.checks), failedChecks: [...facts.checks.failedNames], ...cancelledChecks(facts.checks) };
    const children = (epic.children ?? []).filter(child => child.status !== null && child.status.state !== 'none');
    const withFocus = (state: PullRequestStatusState, focus: EpicStatusFocus | null, extra: Partial<PullRequestStatusDetail>): PullRequestStatus =>
        ({ state, detail: { ...detail, ...extra, epic: { merged: epic.merged, total: epic.total, focus } } });

    const workingChild = children.find(child => child.status?.state === 'working');
    if (workingChild) return withFocus('working', childFocus(workingChild), { activity: workingChild.status!.detail.activity });
    // A blocked issue's run has stopped, whatever its persisted status says.
    const workingIssue = (epic.startedIssues ?? []).find(issue => issue.working && !issue.blocked);
    if (workingIssue) return withFocus('working', issueFocus(workingIssue), { activity: 'implementing' });
    const ownWork = activeProprWork(own);
    if (ownWork) return withFocus('working', null, { activity: ownWork });
    if (epic.nextIssueQueued && !epic.queuePaused) {
        const next = epic.upNext?.find(issue => issue.issueNumber === epic.nextIssue) ?? epic.upNext?.[0];
        return withFocus('working', issueFocus(next), { activity: 'queued' });
    }

    // Nothing read is working; a sub-PR whose status was not read may be, so no attention state is established.
    const unreadChildren = (epic.children ?? []).filter(child => child.statusUnread).length;
    if (unreadChildren > 0) {
        return { state: 'needs_attention', detail: { ...detail, reason: 'epic_children_unread', epic: { merged: epic.merged, total: epic.total, focus: null, unreadChildren } } };
    }
    const attention = children.find(child => child.status?.state === 'needs_attention');
    if (attention) return withFocus('needs_attention', childFocus(attention), { reason: 'epic_child_needs_attention' });
    const blockedIssue = (epic.startedIssues ?? []).find(issue => issue.blocked);
    if (blockedIssue) return withFocus('needs_attention', issueFocus(blockedIssue), { reason: 'epic_issue_blocked' });
    const ready = children.find(child => child.status?.state === 'ready');
    if (ready) return withFocus('needs_attention', childFocus(ready), { reason: 'epic_child_ready' });
    if (epic.queuePaused) return withFocus('needs_attention', null, { reason: 'epic_queue_paused' });
    if (facts.pullRequest.mergeable === false) return withFocus('needs_attention', null, { reason: 'merge_conflict' });
    return withFocus('needs_attention', null, { reason: 'epic_idle' });
}

/**
 * The status could not be determined from the facts read (an epic whose
 * unread sub-PRs may be working): surfaces that keep a published status leave
 * it as it is rather than replace it with this one.
 */
export function isUndeterminedPullRequestStatus(status: PullRequestStatus | null): boolean {
    return status?.detail.reason === 'epic_children_unread';
}
