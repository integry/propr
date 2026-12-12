import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import {
    findPlanIssueByRepoAndNumber,
    getEpicExecutionQueue,
    updatePlanIssueStatus,
    PlanIssueStatus,
    type IssueJobData,
} from '@propr/core';
import { completeIssueLabels, releasedTriggerLabels } from './issueJobCompletionLabels.js';
import {
    isCurrentNoChangeRequest,
    noChangeCompletionStillApplies,
    noChangeRequestId,
    replaceNoChangeCompletion,
    retainNoChangeCompletion,
    type NoChangeCompletion,
    type NoChangeCompletionStore,
    type RetainedNoChangeCompletion,
} from './noChangeCompletionObligation.js';

type Octokit = Parameters<typeof completeIssueLabels>[0]['octokit'];

/** What a status finalization established: nothing owed (written, or yielded to a linked pull request), a write still owed, or ownership lost to renewed work. */
type StatusOutcome = 'settled' | 'owed' | 'superseded';

/**
 * Records a no-change auto-merge completion. The status write notifies the plan's
 * execution queue, which alone selects and starts any successor. Ownership is
 * rechecked after the plan and queue lookups, and again inside the writer after
 * its own lookup, immediately before the update, so renewed work admitted
 * meanwhile is never marked merged by this older result.
 *
 * A pull request linked to the issue and still awaiting merge, such as one a
 * sibling model of the same request published after this result, owns the
 * status: its merge or close records the outcome and releases the successor.
 * The update itself yields to it, so this write, owed or replayed, is then
 * obsolete and settled without marking anything merged.
 */
async function markNoChangePlanIssueMerged(
    issueRef: IssueJobData, labels: string[], stillApplies: () => Promise<boolean>, log: Logger,
): Promise<StatusOutcome> {
    try {
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
        // A failed lookup must not read as "outside every plan", which would release the obligation.
        const planIssue = await findPlanIssueByRepoAndNumber(repository, issueRef.number, { throwOnError: true });
        if (!planIssue || !planIssue.draft_id) {
            log.debug({ issueNumber: issueRef.number }, 'Issue is not part of a plan, skipping plan status update');
            return 'settled';
        }

        const queue = await getEpicExecutionQueue(planIssue.draft_id);
        const queued = queue?.status === 'active' && queue.items.some(item => item.issueNumber === issueRef.number);
        if (!labels.includes('auto-merge') && !queued) {
            log.debug({ issueNumber: issueRef.number }, 'Issue does not have auto-merge label, skipping plan status update');
            return 'settled';
        }

        if (!await stillApplies()) return 'superseded';
        // The writer awaits its own lookup before updating, so it rechecks ownership
        // immediately before the update; a lost check abandons the update and notification.
        let superseded = false;
        let linkedReview = false;
        const ownsIssue = async () => { superseded = !await stillApplies(); return !superseded; };
        // The writer logs and swallows its own failures; only its result says the status persisted.
        const persisted = await updatePlanIssueStatus(repository, issueRef.number, PlanIssueStatus.MERGED, {
            stillApplies: ownsIssue, onLinkedReview: () => { linkedReview = true; },
        });
        if (superseded) return 'superseded';
        if (linkedReview) {
            log.info({ repository, issueNumber: issueRef.number },
                'A linked pull request awaiting merge owns the plan issue status; the no-change status write is obsolete');
            return 'settled';
        }
        if (!persisted) {
            log.warn({ issueNumber: issueRef.number }, 'The no-change plan-status write did not persist; it stays owed');
            return 'owed';
        }
        log.info({ repository, issueNumber: issueRef.number }, 'Marked plan issue as merged (no changes needed)');
        return 'settled';
    } catch (error) {
        log.warn({ issueNumber: issueRef.number, error: (error as Error).message }, 'Failed to mark no-change plan issue as merged');
        return 'owed';
    }
}

/** How long a settler may hold the comment before another may take it over. */
export const NO_CHANGE_COMMENT_CLAIM_MS = 5 * 60 * 1000;

interface SettleOptions { log: Logger; store?: NoChangeCompletionStore; now?: () => number }

/** Ties a posted comment to one completion, so an uncertain post is found instead of repeated. */
export const noChangeCommentMarker = (record: NoChangeCompletion) => `<!-- propr-no-change-completion:${record.id} -->`;

/** Whether a comment carrying this completion's marker is already on the issue. */
async function commentAlreadyPosted(octokit: Octokit, issueRef: IssueJobData, record: NoChangeCompletion): Promise<boolean> {
    const marker = noChangeCommentMarker(record);
    // Comments posted for this completion cannot predate its retention (minus clock skew).
    const since = new Date(Math.max(0, (record.retainedAt ?? 0) - 60 * 60 * 1000)).toISOString();
    for (let page = 1; ; page += 1) {
        const { data } = await octokit.request<{ data: Array<{ body?: string | null }> }>(
            'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
            { owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number, since, per_page: 100, page },
        );
        if (data.some(comment => comment.body?.includes(marker))) return true;
        if (data.length < 100) return false;
    }
}

/**
 * Delivers the held completion's comment under an expiring claim. The comment
 * stays in the record until delivery is established, so a failed or
 * interrupted post leaves it owed, and a live claim keeps other settlers from
 * finalizing the record meanwhile.
 * @returns the record with the comment delivered; `null` when another settler owns the remaining steps.
 */
async function deliverNoChangeComment(
    octokit: Octokit, issueRef: IssueJobData, held: RetainedNoChangeCompletion, { store, now = Date.now }: SettleOptions,
): Promise<RetainedNoChangeCompletion | null> {
    const { record } = held;
    if (record.commentClaim && record.commentClaim.expiresAt > now()) return null;
    // An earlier claimant may have posted before failing or dying: reconcile before posting again.
    const uncertain = record.commentAttempted === true || record.commentClaim !== undefined;
    const claimed = await replaceNoChangeCompletion(held, {
        ...record, commentClaim: { token: randomUUID(), expiresAt: now() + NO_CHANGE_COMMENT_CLAIM_MS }, commentAttempted: true,
    }, store);
    if (!claimed) return null;
    try {
        if (!uncertain || !await commentAlreadyPosted(octokit, issueRef, record)) {
            if (record.durableDispatchId !== undefined && !await noChangeCompletionStillApplies(issueRef, claimed, store)) {
                await replaceNoChangeCompletion(claimed, null, store);
                return null;
            }
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number,
                body: `${record.comment}\n\n${noChangeCommentMarker(record)}`,
            });
        }
    } catch (error) {
        // Release the claim so a later replay retries promptly; if this fails the claim expires instead.
        await replaceNoChangeCompletion(claimed, { ...claimed.record, commentClaim: undefined }, store).catch(() => null);
        throw error;
    }
    // A claimant whose lease lapsed loses this step; its successor finds the marker and finishes.
    return replaceNoChangeCompletion(claimed, { ...claimed.record, comment: undefined, commentClaim: undefined }, store);
}

/** Drops a completion whose request was superseded by renewed work; @returns whether it was. */
async function dropIfSuperseded(issueRef: IssueJobData, held: RetainedNoChangeCompletion, { log, store }: SettleOptions): Promise<boolean> {
    if (await isCurrentNoChangeRequest(issueRef, held.record, store)) return false;
    log.info({ issueNumber: issueRef.number, requestId: held.record.requestId },
        'Dropping a no-change completion superseded by a newer request for the issue');
    await replaceNoChangeCompletion(held, null, store);
    return true;
}

/**
 * Performs every step the held completion still owes, releasing it only once nothing is.
 * @returns whether the completion still applied, so its trigger labels were released.
 */
async function settleNoChangeCompletion(
    octokit: Octokit, issueRef: IssueJobData, held: RetainedNoChangeCompletion, options: SettleOptions,
): Promise<boolean> {
    const { log, store } = options;
    const { record } = held;
    // Each mutation re-checks that this completion still answers the issue's newest request.
    if (await dropIfSuperseded(issueRef, held, options)) return false;
    const labels = await completeIssueLabels({
        octokit, issueRef: { ...issueRef, triggeringLabel: record.triggeringLabel },
        AI_PROCESSING_TAG: record.processingTag, AI_DONE_TAG: record.doneTag, correlatedLogger: log,
        stillApplies: () => noChangeCompletionStillApplies(issueRef, held, store),
    });
    if (labels.superseded) {
        log.info({ issueNumber: issueRef.number, requestId: record.requestId },
            'Abandoning a no-change completion superseded while its labels were being settled');
        await dropIfSuperseded(issueRef, held, options);
        return false;
    }
    let current: RetainedNoChangeCompletion | null = held;
    if (record.comment !== undefined) {
        current = await deliverNoChangeComment(octokit, issueRef, held, options);
        // Another settler holds the comment (or won it), and it finalizes the record;
        // a record admission dropped for a newer request is no longer this settlement's.
        if (!current) return isCurrentNoChangeRequest(issueRef, record, store);
    }
    if (await dropIfSuperseded(issueRef, current, options)) return true;
    const finalizing = current;
    // A replay's issueRef can be the next job for this issue or bare coordinates.
    // It is the stored record, not that replay context, that owns the plan effect.
    const outcome = record.durableDispatchId !== undefined ? 'settled' : await markNoChangePlanIssueMerged(
        issueRef, record.labels, () => noChangeCompletionStillApplies(issueRef, finalizing, store), log,
    );
    if (outcome === 'superseded') {
        log.info({ issueNumber: issueRef.number, requestId: record.requestId },
            'Abandoning a no-change status write that stopped applying before the update');
        await dropIfSuperseded(issueRef, finalizing, options);
    } else if (outcome === 'settled') {
        await replaceNoChangeCompletion(finalizing, null, store);
    }
    // A status write still owed stays retained; the next job for this issue, or recovery, replays it.
    return true;
}

export async function completeNoChangeIssue(options: {
    octokit: Octokit;
    issueRef: IssueJobData;
    labels: string[];
    comment: string;
    AI_PROCESSING_TAG: string;
    AI_DONE_TAG: string;
    correlatedLogger: Logger;
}): Promise<void> {
    const { octokit, issueRef, labels, comment, AI_PROCESSING_TAG, AI_DONE_TAG, correlatedLogger } = options;
    const completion: Omit<NoChangeCompletion, 'id'> = {
        ...(issueRef.triggeringLabel ? { triggeringLabel: issueRef.triggeringLabel } : {}),
        ...(noChangeRequestId(issueRef) ? { requestId: noChangeRequestId(issueRef) } : {}),
        ...(issueRef.durableDispatchId !== undefined ? { durableDispatchId: issueRef.durableDispatchId } : {}),
        processingTag: AI_PROCESSING_TAG, doneTag: AI_DONE_TAG, labels, comment,
    };
    // Retained before the done marker exists, so no moment has the marker without the record.
    const held = await retainNoChangeCompletion(issueRef, completion);
    try {
        await settleNoChangeCompletion(octokit, issueRef, held, { log: correlatedLogger });
    } catch (error) {
        if (issueRef.durableDispatchId === undefined) throw error;
        // The outcome is known and the external writes are now durably owed.
        // Do not turn a delivery error into a generic run result that loses the plan intent.
        correlatedLogger.warn({ issueNumber: issueRef.number, error: (error as Error).message }, 'Retained no-change publication for retry');
    }
}

/**
 * Finishes a no-change completion whose done marker was published but whose
 * later steps failed, without rerunning the implementation. A record whose
 * marker is absent never published completion, so it is left for its own run.
 * @returns the labels the issue has after the replay.
 */
export async function replayNoChangeCompletion(options: {
    octokit: Octokit;
    issueRef: IssueJobData;
    currentLabels: string[];
    held: RetainedNoChangeCompletion;
    correlatedLogger: Logger;
    store?: NoChangeCompletionStore;
    now?: () => number;
}): Promise<string[]> {
    const { octokit, issueRef, currentLabels, held, correlatedLogger, store, now } = options;
    if (held.record.durableDispatchId === undefined && !currentLabels.includes(held.record.doneTag)) return currentLabels;
    correlatedLogger.info({ issueNumber: issueRef.number }, 'Finishing an interrupted no-change completion');
    if (!await settleNoChangeCompletion(octokit, issueRef, held, { log: correlatedLogger, store, now })) return currentLabels;
    const released = releasedTriggerLabels(held.record.triggeringLabel, held.record.processingTag);
    return [...new Set([...currentLabels, held.record.doneTag])].filter(label => !released.includes(label));
}
