import { getBotUsername, getPrimaryProcessingLabels } from '../daemon/configLoader.js';
import logger from '../utils/logger.js';
import { stripStatusSlot } from '@propr/shared';
import {
    findPlanIssueByRepoAndNumber, findPlanIssueByRepoAndPR, linkPRToPlanIssue,
    updatePlanIssueStatus, updatePlanIssueByPR, type PlanIssue,
} from '../config/planIssueManager.js';
import { determinePRStatusUpdate, PlanIssueStatus } from './statusMachine.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { loadPrLabel } from '../config/configManager.js';
import { checkAndMigrateRepositoryFromWebhook } from './planIssueTrackingHelpers.js';
import { notificationService } from '../services/notificationService.js';
import { journalPullRequestWebhook } from './pullRequestJournalEvents.js';
import type {
    IssuesEvent,
    IssueCommentEvent,
    PullRequestReviewCommentEvent,
    PullRequestEvent
} from '@octokit/webhooks-types';


/** Epic PR titles start with `[Epic]`, after the status slot when the title has one (prTitleStatus). */
export function isEpicPullRequestTitle(title: string | null | undefined): boolean {
    return stripStatusSlot(title ?? '').startsWith('[Epic]');
}

export type CommentEventType = 'issue_comment' | 'pull_request_review_comment';

async function ledgerOwnsPlanTracking(planIssue: PlanIssue): Promise<boolean> {
    if (planIssue.issue_dispatch_id !== null) return Boolean(planIssue.issue_dispatch_id);
    const [{ db }, { readIssueDispatchMode }] = await Promise.all([import('../db/connection.js'), import('../queue/issueDispatchCutover.js')]);
    return await readIssueDispatchMode(db) !== 'legacy';
}

/** Match the exact observed occurrence in SQL, including null association
 * values. A read or rename preceding a webhook is not a write fence. */
function updateObservedPlanIssue(planIssue: PlanIssue, status: PlanIssueStatus) {
    return updatePlanIssueStatus(planIssue.repository, planIssue.issue_number, status, {
        exact: rows => rows.where({
            id: planIssue.id, draft_id: planIssue.draft_id, updated_at: planIssue.updated_at, status: planIssue.status,
            issue_dispatch_id: planIssue.issue_dispatch_id ?? null, task_id: planIssue.task_id, pr_number: planIssue.pr_number,
        }),
    });
}

async function applyDurableIssueClosure(planIssue: PlanIssue, payload: IssuesEvent): Promise<void> {
    // An ordinary label event cannot start an occurrence before its accepted
    // dispatch. Even a close delivery can arrive after a reopen and a new run.
    if (payload.action !== 'closed' || planIssue.issue_dispatch_id || planIssue.status === PlanIssueStatus.MERGED || planIssue.status === PlanIssueStatus.CLOSED) return;
    const [owner, repo] = planIssue.repository.split('/');
    const octokit = await getAuthenticatedOctokit();
    const { data: issue } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
        owner, repo, issue_number: planIssue.issue_number,
    });
    if (issue.state === 'closed' && !issue.pull_request && issue.id === payload.issue.id) {
        await updateObservedPlanIssue(planIssue, PlanIssueStatus.CLOSED);
    }
}

/**
 * Handles plan issue status updates based on issue label events.
 */
export async function handlePlanIssueStatusUpdate(
    payload: IssuesEvent,
    correlationId: string
): Promise<void> {
    const log = logger.withCorrelation(correlationId);
    const repository = payload.repository.full_name;
    const issueNumber = payload.issue.number;

    try {
        // Check for repository rename: if we have this issue under a different repo name, migrate
        await checkAndMigrateRepositoryFromWebhook(repository, issueNumber, log);

        const planIssue = await findPlanIssueByRepoAndNumber(repository, issueNumber);
        if (!planIssue) return;
        if (await ledgerOwnsPlanTracking(planIssue)) return await applyDurableIssueClosure(planIssue, payload);

        const labels = payload.issue.labels?.map(l => typeof l === 'string' ? l : l.name) ?? [];
        let newStatus: PlanIssueStatus | null = null;

        if (payload.action === 'closed') {
            // Don't downgrade from 'merged' to 'closed' - when a PR is merged,
            // GitHub auto-closes the linked issue, but we want to keep 'merged' status
            if (planIssue.status !== PlanIssueStatus.MERGED) {
                newStatus = PlanIssueStatus.CLOSED;
            }
        } else if (payload.action === 'labeled') {
            const processingLabels = getPrimaryProcessingLabels();
            const hasProcessingLabel = labels.some(label => processingLabels.includes(label));
            if (hasProcessingLabel && planIssue.status === PlanIssueStatus.PENDING) {
                newStatus = PlanIssueStatus.PROCESSING;
            }
        }

        if (newStatus && newStatus !== planIssue.status) {
            await updatePlanIssueStatus(repository, issueNumber, newStatus);
            log.info({ repository, issueNumber, oldStatus: planIssue.status, newStatus }, 'Updated plan issue status');
        }
    } catch (error) {
        log.error({ error, repository, issueNumber }, 'Failed to handle plan issue status update');
    }
}

/**
 * Decides whether the PR currently linked to a plan issue is an abandoned
 * attempt that a freshly opened PR may take over. This is the reprocess case:
 * an epic issue's PR was closed without merging and reprocessing the same issue
 * recreated a new PR for it. We only take over links whose PR is closed and
 * unmerged — an active or merged PR keeps its link, which also preserves the
 * protection against an Epic PR stealing an implementation PR's link.
 */
async function isAbandonedPrLink(
    repository: string,
    existingPrNumber: number,
    planStatus: PlanIssueStatus,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<boolean> {
    // Never resurrect a merged issue, regardless of what the API reports later.
    if (planStatus === PlanIssueStatus.MERGED) return false;
    try {
        const [owner, repo] = repository.split('/');
        const octokit = await getAuthenticatedOctokit();
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner,
            repo,
            pull_number: existingPrNumber
        });
        return data.state === 'closed' && !data.merged_at;
    } catch (error) {
        // If GitHub can't confirm the PR state (e.g. it was deleted), fall back to
        // our own tracked status: a CLOSED plan issue means the PR was abandoned.
        log.warn({
            repository,
            existingPrNumber,
            error: (error as Error).message
        }, 'Failed to fetch existing PR state; using plan issue status for takeover decision');
        return planStatus === PlanIssueStatus.CLOSED;
    }
}

async function linkPRToReferencedPlanIssue(
    issueRefs: RegExpMatchArray,
    repository: string,
    prNumber: number,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<Awaited<ReturnType<typeof findPlanIssueByRepoAndNumber>> | null> {
    for (const ref of issueRefs) {
        const match = ref.match(/#(\d+)/);
        if (!match) continue;
        const linkedIssueNumber = parseInt(match[1], 10);
        const linkedPlanIssue = await findPlanIssueByRepoAndNumber(repository, linkedIssueNumber);
        if (!linkedPlanIssue) continue;
        // A PR body is not evidence that the worker for this occurrence
        // published this PR. Only the worker may create a durable association.
        if (await ledgerOwnsPlanTracking(linkedPlanIssue)) continue;

        // A different PR is already linked. Normally we keep it (this
        // prevents Epic PRs from overwriting the implementation PR link).
        // But when the linked PR was abandoned (closed, unmerged) and the
        // issue was reprocessed into a new PR, let the new PR take over so
        // the epic keeps flowing without recreating the whole plan.
        if (linkedPlanIssue.pr_number && linkedPlanIssue.pr_number !== prNumber) {
            const canTakeOver = await isAbandonedPrLink(repository, linkedPlanIssue.pr_number, linkedPlanIssue.status, log);
            if (!canTakeOver) {
                log.debug({
                    repository,
                    prNumber,
                    issueNumber: linkedIssueNumber,
                    existingPrNumber: linkedPlanIssue.pr_number
                }, 'Skipping PR link - plan issue already has an active or merged PR linked');
                continue;
            }
            log.info({
                repository,
                prNumber,
                issueNumber: linkedIssueNumber,
                replacedPrNumber: linkedPlanIssue.pr_number
            }, 'Recreated PR takes over abandoned PR link for reprocessed plan issue');
        }

        await linkPRToPlanIssue(repository, linkedIssueNumber, prNumber);

        // If the issue went terminal (closed) when its previous PR was
        // abandoned, bring it back to under_review so the recreated PR's
        // eventual merge triggers the next issue in the plan.
        let effectiveStatus = linkedPlanIssue.status;
        if (linkedPlanIssue.status === PlanIssueStatus.CLOSED) {
            await updatePlanIssueStatus(repository, linkedIssueNumber, PlanIssueStatus.UNDER_REVIEW);
            effectiveStatus = PlanIssueStatus.UNDER_REVIEW;
            log.info({ repository, prNumber, issueNumber: linkedIssueNumber }, 'Reset plan issue from closed to under_review for reprocessed PR');
        }
        log.info({ repository, prNumber, issueNumber: linkedIssueNumber }, 'Linked PR to plan issue');
        return { ...linkedPlanIssue, pr_number: prNumber, status: effectiveStatus };
    }
    return null;
}

/**
 * Handles Epic PR opened events - adds PR label
 * This allows users to post followup comments on Epic PRs for refinement.
 */
async function handleEpicPROpened(
    payload: PullRequestEvent,
    repository: string,
    prNumber: number,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<void> {
    try {
        const [owner, repo] = repository.split('/');
        const prBody = payload.pull_request.body || '';

        // Find all issue references in the Epic PR body
        const issueRefs = prBody.match(/#(\d+)/g);
        if (!issueRefs || issueRefs.length === 0) {
            log.debug({ repository, prNumber }, 'Epic PR has no issue references, skipping label sync');
            return;
        }

        // Add the PR label to the Epic PR (same label used for regular PRs)
        // This allows followup comments on Epic PRs to trigger refinement
        const prLabel = await loadPrLabel();
        const octokit = await getAuthenticatedOctokit();

        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
            owner,
            repo,
            issue_number: prNumber,
            labels: [prLabel]
        });
        log.info({ repository, prNumber, label: prLabel }, 'Added PR label to Epic PR for followup handling');
    } catch (error) {
        log.warn({
            repository,
            prNumber,
            error: (error as Error).message
        }, 'Failed to handle Epic PR opened event');
    }
}

// Re-export from statusMachine for backwards compatibility
export { determinePRStatusUpdate } from './statusMachine.js';

/**
 * Checks for repository renames by inspecting the PR body for issue references
 * and migrating database records if needed.
 */
async function checkRenamesFromPRBody(
    payload: PullRequestEvent,
    repository: string,
    prNumber: number,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<void> {
    const prBody = payload.pull_request.body || '';
    const issueRefMatch = prBody.match(/(?:fixes|closes|resolves|fix|close|resolve)\s*#(\d+)/i);
    const referencedIssue = issueRefMatch ? parseInt(issueRefMatch[1], 10) : null;

    await checkAndMigrateRepositoryFromWebhook(repository, prNumber, log);
    if (referencedIssue) {
        await checkAndMigrateRepositoryFromWebhook(repository, referencedIssue, log);
    }
}

/**
 * Records merged/closed (and clears it on reopen) beside the PR's merge marker,
 * so review-score analytics can join a PR's final score with its outcome.
 * Best effort: analytics must never block plan issue tracking.
 */
async function recordPullRequestOutcomeForScores(
    payload: PullRequestEvent,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<void> {
    if (payload.action !== 'closed' && payload.action !== 'reopened') return;
    const repository = payload.repository.full_name;
    const prNumber = payload.pull_request.number;
    try {
        await notificationService.recordPullRequestOutcome({
            repository,
            prNumber,
            action: payload.action,
            merged: payload.pull_request.merged === true,
            mergedAt: payload.pull_request.merged_at,
            closedAt: payload.pull_request.closed_at,
        });
    } catch (error) {
        log.warn({ error, repository, prNumber }, 'Failed to record pull request outcome for review scores');
    }
}

/**
 * Handles PR events to track PR associations with plan issues.
 */
export async function handlePlanPRUpdate(
    payload: PullRequestEvent,
    correlationId: string,
    deliveryId?: string,
): Promise<void> {
    const log = logger.withCorrelation(correlationId);
    const repository = payload.repository.full_name;
    const prNumber = payload.pull_request.number;
    const action = payload.action;

    try {
        await journalPullRequestWebhook(payload, { deliveryId });
        if (action === 'closed' && payload.pull_request.merged === true) {
            try {
                await notificationService.markPullRequestMergedAndDismissNotifications(
                    repository,
                    prNumber,
                    payload.pull_request.merged_at ?? undefined
                );
            } catch (error) {
                // Inbox lifecycle is best effort and must not prevent the plan
                // issue or chained-plan merge handling below.
                log.warn({ error, repository, prNumber }, 'Failed to dismiss merged PR notifications');
            }
        } else if (action === 'closed') {
            try {
                // A closed pull request has no remaining follow-up, so its
                // Inbox cards are no longer relevant.
                await notificationService.dismissNotificationsForPullRequest(repository, prNumber);
            } catch (error) {
                log.warn({ error, repository, prNumber }, 'Failed to dismiss closed PR notifications');
            }
        }

        await recordPullRequestOutcomeForScores(payload, log);

        await checkRenamesFromPRBody(payload, repository, prNumber, log);

        if (isEpicPullRequestTitle(payload.pull_request.title)) {
            if (action === 'opened') {
                await handleEpicPROpened(payload, repository, prNumber, log);
            }
            return;
        }

        const planIssue = await findOrLinkPlanIssue(payload, repository, prNumber, log);
        if (!planIssue) return;

        await applyLinkedPullRequestUpdate(payload, planIssue, log);
    } catch (error) {
        log.error({ error, repository, prNumber }, 'Failed to handle plan PR update');
    }
}

async function applyLinkedPullRequestUpdate(
    payload: PullRequestEvent, planIssue: PlanIssue, log: ReturnType<typeof logger.withCorrelation>,
): Promise<void> {
    const repository = payload.repository.full_name;
    const { action, pull_request: { number: prNumber, merged } } = payload;
    const exact = await ledgerOwnsPlanTracking(planIssue);
    if (exact && (planIssue.status === PlanIssueStatus.PENDING || planIssue.status === PlanIssueStatus.PROCESSING)) {
        // A reprocessing occurrence can retain its previous PR number. Until
        // the worker links its actual PR, the prior PR cannot end the new run.
        return;
    }
    const next = determinePRStatusUpdate(action, merged ?? false, planIssue.status)
        ?? await recoverPRClosedPlanIssue(payload, repository, planIssue, log);
    if (!next || (exact && next === planIssue.status)) return;
    if (exact) {
        if (!await updateObservedPlanIssue(planIssue, next)) return;
    } else {
        await updatePlanIssueByPR(repository, prNumber, { status: next });
    }
    log.info({ repository, prNumber, newStatus: next }, 'Updated plan issue status from PR event');
}

/**
 * A closed, unmerged PR records its plan issue as closed while the source issue
 * stays open. Reopening or merging that same PR may recover the issue; a manual
 * source-issue close stays closed. GitHub's current PR state is the evidence, so
 * a delayed reopened event cannot revive a PR that has been closed again.
 */
async function recoverPRClosedPlanIssue(
    payload: PullRequestEvent,
    repository: string,
    planIssue: NonNullable<Awaited<ReturnType<typeof findPlanIssueByRepoAndPR>>>,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<PlanIssueStatus | null> {
    const recoverable = payload.action === 'reopened' || (payload.action === 'closed' && payload.pull_request.merged === true);
    if (!recoverable || planIssue.status !== PlanIssueStatus.CLOSED || planIssue.pr_number !== payload.pull_request.number) return null;
    try {
        const [owner, repo] = repository.split('/');
        const octokit = await getAuthenticatedOctokit();
        const [{ data: pr }, { data: issue }] = await Promise.all([
            octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: planIssue.pr_number }),
            octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: planIssue.issue_number }),
        ]);
        const mergedAt = pr.merged_at ? Date.parse(pr.merged_at) : null;
        if (issue.state === 'closed') {
            if (mergedAt === null || !pr.merge_commit_sha) return null;
            if (!await sourceIssueClosedByMerge(octokit, { owner, repo, issueNumber: planIssue.issue_number, mergeCommitSha: pr.merge_commit_sha })) return null;
        }
        const recovered = mergedAt !== null ? PlanIssueStatus.MERGED : pr.state === 'open' ? PlanIssueStatus.UNDER_REVIEW : null;
        if (recovered) log.info({ repository, prNumber: planIssue.pr_number, issueNumber: planIssue.issue_number, recovered }, 'Recovered plan issue closed by its unmerged PR');
        return recovered;
    } catch (error) {
        log.warn({ repository, prNumber: planIssue.pr_number, error: (error as Error).message }, 'Could not verify closed plan issue recovery');
        return null;
    }
}

/** Verify the cause of the current closure, rather than its ordering relative to a merge. */
async function sourceIssueClosedByMerge(
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
    params: { owner: string; repo: string; issueNumber: number; mergeCommitSha: string }
): Promise<boolean> {
    const { owner, repo, issueNumber, mergeCommitSha } = params;
    // GitHub records the closing commit on the issue's closed event.
    let lastStateEvent: { event: string; commit_id: string | null; created_at: string } | undefined;
    for (let page = 1; ; page++) {
        const { data: events } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/events', {
            owner, repo, issue_number: issueNumber, per_page: 100, page,
        });
        for (const event of events) {
            if (event.event === 'closed' || event.event === 'reopened') lastStateEvent = event;
        }
        if (events.length < 100) break;
    }
    if (lastStateEvent?.event !== 'closed' || lastStateEvent.commit_id !== mergeCommitSha) return false;
    // Re-read after the event lookup: the evidence must still describe the current
    // closure before releasing the merged-only queue obligation.
    const { data: currentIssue } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
        owner, repo, issue_number: issueNumber,
    });
    return currentIssue.state === 'closed' && currentIssue.closed_at === lastStateEvent.created_at;
}

/**
 * Attempts to find or link a plan issue for the given PR.
 * Uses payload.action internally to determine if linking should be attempted.
 */
async function findOrLinkPlanIssue(
    payload: PullRequestEvent,
    repository: string,
    prNumber: number,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<Awaited<ReturnType<typeof findPlanIssueByRepoAndPR>>> {
    let planIssue = await findPlanIssueByRepoAndPR(repository, prNumber);

    if (!planIssue && payload.action === 'opened') {
        const prBody = payload.pull_request.body || '';
        const issueRefs = prBody.match(/(?:fixes|closes|resolves|fix|close|resolve)\s*#(\d+)/gi);
        if (issueRefs) {
            planIssue = await linkPRToReferencedPlanIssue(issueRefs, repository, prNumber, log);
        }
    }

    return planIssue;
}

/**
 * The PR a created, non-bot comment was posted on, or null when the comment
 * cannot be follow-up work for a plan issue.
 */
function followUpCommentPullRequest(
    payload: IssueCommentEvent | PullRequestReviewCommentEvent,
    eventType: CommentEventType
): number | null {
    if (payload.action !== 'created') return null;
    const botUsername = getBotUsername() || 'propr-dev[bot]';
    if (payload.comment.user?.login === botUsername) return null;
    if (eventType === 'pull_request_review_comment') {
        return (payload as PullRequestReviewCommentEvent).pull_request.number;
    }
    const issuePayload = payload as IssueCommentEvent;
    return 'pull_request' in issuePayload.issue && issuePayload.issue.pull_request ? issuePayload.issue.number : null;
}

/**
 * Tracks comment counts on PRs linked to plan issues.
 *
 * Runs before the comment is handled, so it records only the follow-up count.
 * Whether the comment admitted work, and so whether the plan is refining, is
 * decided afterwards by {@link handlePlanPRCommentActivity}.
 */
export async function handlePlanPRCommentTracking(
    payload: IssueCommentEvent | PullRequestReviewCommentEvent,
    eventType: CommentEventType,
    correlationId: string
): Promise<void> {
    const log = logger.withCorrelation(correlationId);
    const repository = payload.repository.full_name;

    try {
        const prNumber = followUpCommentPullRequest(payload, eventType);
        if (!prNumber) return;

        const planIssue = await findPlanIssueByRepoAndPR(repository, prNumber);
        if (!planIssue) return;

        // Don't update a plan issue whose PR is already merged or closed
        if (planIssue.status === PlanIssueStatus.MERGED || planIssue.status === PlanIssueStatus.CLOSED) {
            log.debug({
                repository,
                prNumber,
                currentStatus: planIssue.status
            }, 'Skipping follow-up tracking - plan issue already completed');
            return;
        }

        const newFollowupCount = (planIssue.followup_count || 0) + 1;
        await updatePlanIssueByPR(repository, prNumber, { followup_count: newFollowupCount });
        log.info({ repository, prNumber, followupCount: newFollowupCount }, 'Updated plan issue follow-up count from PR comment');
    } catch (error) {
        log.error({ error, repository }, 'Failed to handle plan PR comment tracking');
    }
}

/**
 * After a PR comment was handled, shows the linked plan issue as refining only
 * while follow-up work for the PR is queued or running. A comment that admitted
 * no work (an ordinary discussion comment, an ignored keyword, a rejected
 * author) leaves or returns the issue to under_review. Other events are ignored.
 */
export async function handlePlanPRCommentActivity(
    payload: unknown,
    eventType: string,
    correlationId: string
): Promise<void> {
    if (eventType !== 'issue_comment' && eventType !== 'pull_request_review_comment') return;
    const comment = payload as IssueCommentEvent | PullRequestReviewCommentEvent;
    const repository = comment?.repository?.full_name;
    try {
        const prNumber = repository ? followUpCommentPullRequest(comment, eventType) : null;
        if (!repository || !prNumber) return;
        const { syncPlanRefinementForPullRequest } = await import('../services/taskPlanning/planRefinementSettlement.js');
        await syncPlanRefinementForPullRequest(repository, prNumber);
    } catch (error) {
        logger.withCorrelation(correlationId).error({ error, repository }, 'Failed to update plan refinement after PR comment');
    }
}
