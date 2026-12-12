import logger from '../utils/logger.js';
import { tryReserveDurableEpicIssue, type EpicDispatchFence } from '../services/taskPlanning/durableEpicIssueStart.js';
import {
    getPlanIssuesByDraft,
    updatePlanIssueStatus,
    type PlanIssue
} from '../config/planIssueManager.js';
import {
    isInProgressStatus,
    PlanIssueStatus
} from './statusMachine.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { getPrimaryProcessingLabels } from '../daemon/configLoader.js';
import { db } from '../db/connection.js';
import { epicOnCompleteMarksReady } from '@propr/shared';
import { markPullRequestReadyForReview, type ReadyForReviewPullRequest } from '../services/epicPRReady.js';
import { epicPRUltrafixStillOwed, getEpicPRUltrafixTrigger, resolveEpicPRUltrafixSettings } from '../services/epicPRUltrafix.js';

interface LatestTaskHistoryRow {
    state: string;
    metadata?: string | Record<string, unknown> | null;
}

function parseHistoryMetadata(metadata: LatestTaskHistoryRow['metadata']): Record<string, unknown> {
    if (!metadata) return {};
    if (typeof metadata === 'object') return metadata;
    try {
        const parsed = JSON.parse(metadata);
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

function isTerminalNoPrTask(row: LatestTaskHistoryRow | undefined): boolean {
    if (!row) return false;
    if (row.state === 'failed' || row.state === 'cancelled') return true;
    if (row.state !== 'completed') return false;

    const metadata = parseHistoryMetadata(row.metadata);
    const prResult = metadata.prResult && typeof metadata.prResult === 'object'
        ? metadata.prResult as Record<string, unknown>
        : {};
    // A run that stopped on a reported blocker (`on_blocker: report`) waits for a
    // person to resolve it and request processing again; it is not abandoned work.
    if (metadata.terminalReason === 'blocked' || prResult.terminalReason === 'blocked') return false;

    return metadata.pr === null || prResult.prCreated === false || prResult.prNumber === null;
}

async function latestTaskHistory(taskId: string): Promise<LatestTaskHistoryRow | undefined> {
    return db('task_history')
        .where({ task_id: taskId })
        .select('state', 'metadata')
        .orderBy('timestamp', 'desc')
        .orderBy('history_id', 'desc')
        .first<LatestTaskHistoryRow>();
}

export async function reconcileTerminalInProgressIssues(
    repository: string,
    planIssues: PlanIssue[],
    log: ReturnType<typeof logger.withCorrelation>
): Promise<PlanIssue[]> {
    const reconciledIssues = [...planIssues];

    await Promise.all(reconciledIssues.map(async (issue, index) => {
        // A terminal task may be only the first sibling or the predecessor of
        // a retry. The durable ledger owns the result of the whole matrix.
        if (issue.issue_dispatch_id || !isInProgressStatus(issue.status) || !issue.task_id || issue.pr_number) return;

        const latestHistory = await latestTaskHistory(issue.task_id);
        if (!isTerminalNoPrTask(latestHistory)) return;

        const closed = await updatePlanIssueStatus(repository, issue.issue_number, PlanIssueStatus.CLOSED, {
            // Reserve or relink can race between the history read and this write.
            exact: rows => rows.where({
                id: issue.id, draft_id: issue.draft_id, task_id: issue.task_id, status: issue.status,
            }).whereNull('pr_number').whereNull('issue_dispatch_id').whereNotExists(
                db('issue_dispatch_jobs').where({ task_key: issue.task_id }).select('id'),
            ),
        });
        if (!closed) return;
        reconciledIssues[index] = { ...issue, status: PlanIssueStatus.CLOSED };
        log.warn({
            repository,
            issueNumber: issue.issue_number,
            taskId: issue.task_id,
            taskState: latestHistory?.state
        }, 'Reconciled stale in-progress plan issue from terminal task without PR');
    }));

    return reconciledIssues;
}

/** A finalization step that failed without stopping the rest of finalization. */
export interface EpicFinalizationFailure {
    step: 'mark_ready' | 'start_ultrafix';
    prNumber: number;
    error: string;
}

interface EpicCompletionOptions {
    /** The plan's `epicOnComplete` policy; `review` and `merge` mark the epic PR ready for review. */
    epicOnComplete?: unknown;
    /** Records a failed step (the epic queue journals it); finalization still completes. */
    onFailure?: (failure: EpicFinalizationFailure) => Promise<void>;
    /** The plan being finalized and its saved settings, which carry the Ultrafix bounds for the epic PR. */
    draftId?: string;
    contextConfig?: unknown;
}

async function reportFailure(
    log: ReturnType<typeof logger.withCorrelation>,
    repository: string,
    onFailure: EpicCompletionOptions['onFailure'],
    failure: EpicFinalizationFailure
): Promise<void> {
    try {
        await onFailure?.(failure);
    } catch (recordError) {
        log.warn({ repository, prNumber: failure.prNumber, step: failure.step, error: (recordError as Error).message },
            'Failed to record the Epic PR finalization failure');
    }
}

/**
 * Starts Ultrafix on the epic PR once it is ready for review. The registered trigger posts the
 * system `/ultrafix` command at most once per epic PR and does nothing while a loop is active.
 * Authority is rechecked first, and again by the trigger after its comment lookup and after posting
 * the command (before starting the loop from it), so a finalizer
 * that lost its lease (or a plan paused meanwhile, including by its spend ceiling) starts nothing
 * and returns false: the start stays owed, and a later finalization (after resuming) starts it.
 * A start claimed by another attempt that has not confirmed a dispatch also returns false. A failure is logged and reported, never thrown.
 */
async function startEpicPRUltrafix(
    { epicPR, repository, log, canFinalize }: {
        epicPR: ReadyForReviewPullRequest;
        repository: string;
        log: ReturnType<typeof logger.withCorrelation>;
        canFinalize: () => Promise<boolean>;
    },
    { onFailure, draftId, contextConfig }: EpicCompletionOptions
): Promise<boolean> {
    const trigger = getEpicPRUltrafixTrigger();
    if (!trigger || !draftId) return true;
    try {
        if (!await canFinalize()) {
            log.info({ repository, prNumber: epicPR.number },
                'Epic finalization lost authority; Ultrafix start deferred until finalization runs again');
            return false;
        }
        const [owner, repo] = repository.split('/');
        // The trigger rechecks authority after its comment lookup, before posting or dispatching,
        // and again after posting, before starting the loop from the posted command.
        const outcome = await trigger({ owner, repo, prNumber: epicPR.number, draftId,
            ...resolveEpicPRUltrafixSettings(contextConfig), canStart: canFinalize });
        if (epicPRUltrafixStillOwed(outcome)) {
            // Another start holds the claim without a confirmed dispatch, or authority was lost
            // during the lookup or the post: nothing started yet, so finalization stays owed.
            log.info({ repository, prNumber: epicPR.number, outcome },
                'Ultrafix start on the Epic PR is not confirmed; finalization stays owed');
            return false;
        }
        log.info({ repository, prNumber: epicPR.number, outcome }, outcome === 'started'
            ? 'Started Ultrafix on the Epic PR' : 'Ultrafix was already started on the Epic PR');
    } catch (error) {
        const message = (error as Error).message;
        log.warn({ repository, prNumber: epicPR.number, error: message },
            'Failed to start Ultrafix on the Epic PR; finalization continues');
        await reportFailure(log, repository, onFailure, { step: 'start_ultrafix', prNumber: epicPR.number, error: message });
    }
    return true;
}

/**
 * Applies the plan's finalization policy to the completed epic's PR. Safe to repeat: a PR that is
 * already not a draft is left alone. A failure is logged and reported, never thrown. Returns false
 * when a step was deferred because finalization lost authority, so finalization stays owed.
 */
async function applyEpicOnComplete(
    { octokit, epicPR, repository, log, canFinalize }: {
        octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
        epicPR: ReadyForReviewPullRequest;
        repository: string;
        log: ReturnType<typeof logger.withCorrelation>;
        canFinalize: () => Promise<boolean>;
    },
    completion: EpicCompletionOptions
): Promise<boolean> {
    const { epicOnComplete, onFailure } = completion;
    if (!epicOnCompleteMarksReady(epicOnComplete)) return true;
    try {
        const outcome = await markPullRequestReadyForReview(octokit, epicPR);
        log.info({ repository, prNumber: epicPR.number, epicOnComplete, outcome },
            outcome === 'marked_ready' ? 'Marked Epic PR ready for review' : 'Epic PR is already ready for review');
    } catch (error) {
        const message = (error as Error).message;
        log.warn({ repository, prNumber: epicPR.number, epicOnComplete, error: message },
            'Failed to mark Epic PR ready for review; finalization continues');
        await reportFailure(log, repository, onFailure, { step: 'mark_ready', prNumber: epicPR.number, error: message });
        return true;
    }
    // The whole-epic integration review runs once the epic PR is ready for review.
    return await startEpicPRUltrafix({ epicPR, repository, log, canFinalize }, completion);
}

/**
 * Adds the processing label to the Epic PR when all child issues are done.
 * This allows the Epic PR to react to CI checks and followup comments.
 */
async function addProcessingLabelToEpicPR(
    repository: string,
    epicLabel: string,
    log: ReturnType<typeof logger.withCorrelation>,
    { canFinalize, ...completion }: EpicCompletionOptions & { canFinalize: () => Promise<boolean> }
): Promise<boolean> {
    try {
        // Extract the Epic branch name from the label (format: base-{branchName})
        if (!epicLabel.startsWith('base-')) {
            log.debug({ epicLabel }, 'Invalid epic label format, skipping');
            return true;
        }
        const epicBranchName = epicLabel.slice(5); // Remove 'base-' prefix

        const [owner, repo] = repository.split('/');
        const octokit = await getAuthenticatedOctokit();

        // Find the Epic PR
        const epicPRs = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
            owner,
            repo,
            head: `${owner}:${epicBranchName}`,
            state: 'open'
        });

        if (!await canFinalize()) return false;

        if (epicPRs.data.length === 0) {
            log.debug({ repository, epicBranchName }, 'No open Epic PR found');
            return true;
        }

        const epicPR = epicPRs.data[0];
        const processingLabels = getPrimaryProcessingLabels();
        const primaryLabel = processingLabels[0] || 'AI';

        // Check if the Epic PR already has the processing label
        const existingLabels = epicPR.labels?.map(l => typeof l === 'string' ? l : l.name) || [];
        if (existingLabels.includes(primaryLabel)) {
            log.debug({ repository, prNumber: epicPR.number, primaryLabel }, 'Epic PR already has processing label');
            return await applyEpicOnComplete({ octokit, epicPR, repository, log, canFinalize }, completion);
        }

        // Add the processing label to the Epic PR
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
            owner,
            repo,
            issue_number: epicPR.number,
            labels: [primaryLabel]
        });

        log.info({
            repository,
            prNumber: epicPR.number,
            label: primaryLabel
        }, 'Added processing label to Epic PR - all child issues are done');
        // The label request was awaited: a replacement execution may have taken over meanwhile.
        // Recheck authority before the completion policy mutates the epic PR.
        if (epicOnCompleteMarksReady(completion.epicOnComplete) && !await canFinalize()) {
            log.info({ repository, prNumber: epicPR.number },
                'Epic finalization lost authority after labeling; not applying epicOnComplete');
            return false;
        }
        // A step deferred by lost authority (such as a pause) keeps finalization owed.
        return await applyEpicOnComplete({ octokit, epicPR, repository, log, canFinalize }, completion);

    } catch (error) {
        log.warn({
            repository,
            epicLabel,
            error: (error as Error).message
        }, 'Failed to add processing label to Epic PR');
        return false;
    }
}

/**
 * Starts an issue using the processing-label path owned by the epic queue. `planBudgetUsd`
 * (set by the plan spend ceiling guard) is stored for the issue's implementation run before
 * the label triggers it: the remaining plan budget, or null to clear one an earlier dispatch stored.
 */
export async function labelPlanIssueForProcessing({
    repository, issueNumber, correlationId, draftId, epicLabel, autoMerge = true, planBudgetUsd, fence
}: {
    repository: string;
    issueNumber: number;
    correlationId?: string;
    draftId?: string;
    epicLabel?: string;
    autoMerge?: boolean;
    planBudgetUsd?: number | null;
    fence?: EpicDispatchFence;
}): Promise<void> {
    const log = logger.withCorrelation(correlationId || `epic-queue-${draftId}-${issueNumber}`);
    const [owner, repo] = repository.split('/');
    const processingLabels = getPrimaryProcessingLabels();
    const primaryLabel = processingLabels[0] || 'AI';

    if (await tryReserveDurableEpicIssue({ repository, issueNumber, draftId, epicLabel, autoMerge, primaryLabel, planBudgetUsd, fence })) return;

    // Build labels list: processing label, auto-merge, and epic label if present
    const labelsToAdd = [primaryLabel];
    if (autoMerge) labelsToAdd.push('auto-merge');
    if (epicLabel) {
        labelsToAdd.push(epicLabel);
    }

    log.info({
        draftId,
        nextIssueNumber: issueNumber,
        labels: labelsToAdd
    }, 'Triggering next pending issue in plan');

    if (planBudgetUsd !== undefined) {
        const { storeIssuePlanBudget } = await import('../budget/runCostCapStore.js');
        await storeIssuePlanBudget(repository, issueNumber, planBudgetUsd);
    }

    const octokit = await getAuthenticatedOctokit();

    if (!autoMerge) {
        try {
            await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', {
                owner, repo, issue_number: issueNumber, name: 'auto-merge'
            });
        } catch (error) {
            if ((error as { status?: number }).status !== 404) throw error;
        }
    }

    // Add the processing labels to trigger the issue
    await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
        owner,
        repo,
        issue_number: issueNumber,
        labels: labelsToAdd
    });

    log.info({
        draftId,
        issueNumber: issueNumber,
        labels: labelsToAdd
    }, 'Added processing labels to next pending issue');

}

/**
 * Labels the epic PR only after all children in the draft are done, then applies the plan's
 * `epicOnComplete` policy (for `review` and `merge`: marking the PR ready for review, then
 * starting Ultrafix on it once).
 * A missing saved selector never counts as success: it is recovered or finalization stays owed.
 */
export async function finalizeEpicPlanIfComplete(
    draftId: string,
    canFinalize: () => Promise<boolean> = async () => true,
    recoverEpicLabel?: () => Promise<string | undefined>,
    onFailure?: (failure: EpicFinalizationFailure) => Promise<void>
): Promise<boolean> {
    const isReady = async () => {
        const issues = await getPlanIssuesByDraft(draftId);
        if (issues.some(issue => isInProgressStatus(issue.status) || issue.status === PlanIssueStatus.PENDING)) return false;
        const draft = await db('task_drafts').where({ draft_id: draftId }).first('paused');
        return !!draft && !draft.paused && await canFinalize();
    };
    const draft = await db('task_drafts').where({ draft_id: draftId }).first('repository', 'context_config');
    if (!draft || !await isReady()) return false;
    const context = parseHistoryMetadata(draft.context_config);
    const epicLabel = typeof context.epicLabel === 'string' ? context.epicLabel : await recoverEpicLabel?.();
    if (!epicLabel) {
        logger.withCorrelation(`epic-complete-${draftId}`).warn({ draftId },
            'Epic branch selector is missing; epic PR finalization deferred');
        return false;
    }
    // After labeling, the plan's finalization policy (`epicOnComplete`) may mark the epic PR ready for review.
    return addProcessingLabelToEpicPR(draft.repository, epicLabel,
        logger.withCorrelation(`epic-complete-${draftId}`), { canFinalize: isReady, epicOnComplete: context.epicOnComplete, onFailure,
            draftId, contextConfig: context });
}
