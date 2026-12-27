import { autoUltrafixPublicationReceipt } from './autoUltrafixPublicationReceipt.js';
import { DelayedError, type Job } from 'bullmq';
import {
    db, getAuthenticatedOctokit, GitHubRateLimitError, TaskStates, isBookkeepingCancellation, readTriggerApplicationEvidence, promoteIssueUpdatePublication, releaseIssueUpdateDrain,
    type ClaudeCodeResponse, type IssueJobData, type IssuePublicationCheckpoint, type JobResult, type TaskStateData,
} from '@propr/core';
import { stripStatusSlot } from '@propr/shared';
import { redisClient } from './issueJob/config.js';
import { markTaskComplete } from './issueJob/completion.js';
import { ensureEpicBaseBranchExists, type PostProcessingResult } from './issueJobHelpers.js';
import type { CurrentIssueData, JobContext } from './issueJob/types.js';
import { ownsAdmittedIssueRequest } from './noChangeCompletionObligation.js';
import { handleCreatedPlanIssuePR } from './issueJobPostProcessingHelpers.js';
import { autoAssignCompletedPullRequest } from './issueJobAutoAssignment.js';
import { issuePullRequestLabels, pullRequestLabelNames } from './pullRequestProcessingLabels.js';
import { releasedTriggerLabels } from './issueJobCompletionLabels.js';

import { IssuePublicationCreateUncertain } from './issuePublicationCreateError.js';
import { IssuePublicationRetryRequired, persistIssuePublication } from './issuePublicationCheckpoint.js';
import { BoundPublicationScopeMismatch, IssuePublicationWithdrawal, replayPendingPullRequest } from './issuePublicationPullRequest.js';

export { replayPendingPullRequest } from './issuePublicationPullRequest.js';

type GitHub = { request: <T = unknown>(route: string, args: Record<string, unknown>) => Promise<T> };
const BOUND_PUBLICATION_RECHECK_DELAY_MS = 60_000;
const MAX_BOUND_VERIFICATION_FAILURES = 3;

const isAbsent = (error: unknown) => (error as { status?: number } | null)?.status === 404;

export async function deferIssuePublication(
    job: Job<IssueJobData>, ctx: JobContext, saved: IssuePublicationCheckpoint,
    verificationReason?: 'publication_verification_pending',
): Promise<JobResult> {
    const waitingForReceipt = saved.unboundCreateRecovery === 'retry_once' || saved.unboundCreateRecovery === 'lookup_only';
    const reason = verificationReason ?? (waitingForReceipt ? 'publication_create_pending' : undefined);
    const retryAt = Math.max(saved.retryAt, Date.now() + 1_000);
    const payload = { ...job.data, issuePublication: { ...saved, retryAt } };
    if (ctx.lifecycle) {
        // This transaction requires a verified runtime stop, fences the
        // old claim, and publishes only a single delayed continuation.
        await ctx.lifecycle.waitForRateLimit(payload, retryAt, reason);
    } else {
        await job.updateData(payload);
        await job.moveToDelayed(retryAt, job.token);
    }
    try {
        const task = await ctx.stateManager.getTaskState(ctx.taskId);
        if (task && activePublicationState(task.state)) {
            await ctx.stateManager.updateTaskStateIfCurrent(ctx.taskId, task, TaskStates.POST_PROCESSING, {
                reason: verificationReason ? 'Waiting to verify the published pull request before updating GitHub'
                    : reason ? 'Waiting to check whether GitHub created the pull request' : 'Waiting to finish publishing the pull request',
                historyMetadata: { githubPublicationRetryAt: retryAt, commitHash: saved.commit.commitHash },
            });
        }
    } catch (error) {
        ctx.correlatedLogger.warn({ error }, 'Could not record the publication wait in the task timeline');
    }
    if (!ctx.lifecycle) throw new DelayedError();
    return {
        status: 'requeued', reason: reason ?? 'github_publication_rate_limit',
        ...(saved.pullRequestNumber ? { pullRequestNumber: saved.pullRequestNumber, commit: saved.commit.commitHash } : {}),
    };
}

function outcomeFor(saved: IssuePublicationCheckpoint): ClaudeCodeResponse {
    return {
        ...saved.outcome, executionTime: 0, output: null, logs: '', modifiedFiles: [], commitMessage: null,
    };
}

const activePublicationState = (state: string) => state === TaskStates.CLAUDE_EXECUTION
    || state === TaskStates.POST_PROCESSING || state === TaskStates.PROCESSING;

type CancelSource = (context: JobContext, issue: CurrentIssueData) => Promise<JobResult | null>;
type PublicationClient = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
type PublicationState = { saved: IssuePublicationCheckpoint; published?: PostProcessingResult };

function matchesOriginatingRequest(ctx: JobContext, saved: IssuePublicationCheckpoint): boolean {
    const { repoOwner, repoName, number, triggeringLabel, baseBranch } = ctx.issueRef;
    return saved.taskId === ctx.taskId && saved.repository === `${repoOwner}/${repoName}` && saved.issueNumber === number
        && saved.triggeringLabel === ctx.AI_PRIMARY_TAG && (!triggeringLabel || triggeringLabel === saved.triggeringLabel)
        && (!baseBranch || baseBranch === saved.baseBranch);
}

function validateCheckpoint(ctx: JobContext, saved: IssuePublicationCheckpoint): void {
    const validCommit = /^[a-f0-9]{40,64}$/.test(saved.commit?.commitHash) && saved.branch && saved.baseBranch;
    const validRequest = typeof saved.prLabel === 'string' && /^<!-- propr-issue-publication:[0-9a-f-]+ -->$/.test(saved.request?.marker)
        && saved.request?.body?.endsWith(saved.request.marker);
    const mode = saved.unboundCreateRecovery;
    if (!matchesOriginatingRequest(ctx, saved) || !validCommit || !validRequest || !Number.isSafeInteger(saved.retryAt) || saved.retryAt < 0
        || (mode !== undefined && (saved.pullRequestNumber || !['initial_unbound', 'retry_once', 'lookup_only'].includes(mode)))) {
        throw new Error('Refusing to resume an invalid implementation publication checkpoint');
    }
}

function publishedResult(saved: IssuePublicationCheckpoint, number: number, finalizationHeld = false): JobResult {
    const status = !finalizationHeld && saved.outcome.success && !saved.outcome.terminationReason ? 'complete_with_pr' : 'partial_with_pr';
    return { status, reason: `${status}:${number}`, pullRequestNumber: number, commit: saved.commit.commitHash };
}

type PublicationHistory = { state: string; prResult?: unknown; terminalReason?: string };

function expectedTerminalStatus(saved: IssuePublicationCheckpoint, finalizationHeld: boolean): string {
    if (finalizationHeld || saved.outcome.terminationReason) return 'partial_with_pr';
    return saved.outcome.success ? 'complete_with_pr' : 'claude_processing_failed';
}

function exactTerminalPublication(state: PublicationHistory, saved: IssuePublicationCheckpoint): JobResult | null {
    if (state.state !== TaskStates.COMPLETED && state.state !== TaskStates.FAILED) return null;
    const receipt = state.prResult as {
        prCreated?: boolean; prNumber?: number; prUrl?: string; status?: string; commitResult?: { commitHash?: string }; publicationHold?: string;
    } | undefined;
    const finalizationHeld = Boolean(saved.pullRequestNumber && receipt?.publicationHold);
    const expectedStatus = expectedTerminalStatus(saved, finalizationHeld);
    const expectedState = expectedStatus === 'claude_processing_failed' ? TaskStates.FAILED : TaskStates.COMPLETED;
    if (state.state !== expectedState || receipt?.status !== expectedStatus || receipt.prCreated !== true
        || receipt.commitResult?.commitHash !== saved.commit.commitHash || !Number.isSafeInteger(receipt.prNumber) || !receipt.prNumber
        || (saved.pullRequestNumber && receipt.prNumber !== saved.pullRequestNumber)) return null;
    const url = receipt.prUrl?.toLowerCase();
    const repo = saved.repository.toLowerCase();
    if (url !== `https://github.com/${repo}/pull/${receipt.prNumber}` && url !== `https://api.github.com/repos/${repo}/pulls/${receipt.prNumber}`) return null;
    return publishedResult(saved, receipt.prNumber, finalizationHeld);
}

async function priorTaskPublication(job: Job<IssueJobData>, ctx: JobContext, task: TaskStateData | null, saved: IssuePublicationCheckpoint): Promise<JobResult | null> {
    if (task?.state === TaskStates.CANCELLED) return null; // Existing cancellation handling owns cleanup.
    if (task) {
        const receipt = exactTerminalPublication(task, saved);
        if (receipt) return receipt;
    }
    const row = await db('task_history').where({ task_id: saved.taskId }).orderBy('history_id', 'desc').first('state', 'metadata', 'reason', 'timestamp');
    if (!row) return null;
    const details: Record<string, unknown> & Omit<PublicationHistory, 'state'> = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata ?? {};
    if (row.state === TaskStates.CANCELLED) {
        const cancelled: Parameters<typeof isBookkeepingCancellation>[0] = {
            state: row.state, terminalReason: details.terminalReason as TaskStateData['terminalReason'],
            history: [{ state: row.state, timestamp: row.timestamp, reason: row.reason, metadata: details }],
        };
        if (isBookkeepingCancellation(cancelled)) return null;
        return { status: 'cancelled', reason: details.terminalReason, ...(saved.pullRequestNumber ? { pullRequestNumber: saved.pullRequestNumber, commit: saved.commit.commitHash } : {}) };
    }
    if (!task && ctx.lifecycle && activePublicationState(row.state)) {
        // Do not recreate the task mirror or publish if Redis lost active-state proof.
        ctx.correlatedLogger.warn({ taskId: saved.taskId }, 'Waiting for recovery of the original publication task state');
        return deferIssuePublication(job, ctx, { ...saved, retryAt: Date.now() + 300_000 });
    }
    return exactTerminalPublication({ ...details, state: row.state }, saved);
}

async function currentPublicationTask(job: Job<IssueJobData>, ctx: JobContext, saved: IssuePublicationCheckpoint): Promise<JobResult | null> {
    const { taskId, issueRef, stateManager } = ctx;
    const task = await stateManager.getTaskState(taskId);
    const terminal = await priorTaskPublication(job, ctx, task, saved);
    if (terminal) return terminal;
    if (task?.state === TaskStates.CANCELLED && !isBookkeepingCancellation(task)) {
        if (!saved.pullRequestNumber) await releaseIssueUpdateDrain(redisClient, issueRef, saved.branch, { taskId: saved.taskId });
        return { status: 'cancelled', reason: task.terminalReason, ...(saved.pullRequestNumber ? { pullRequestNumber: saved.pullRequestNumber, commit: saved.commit.commitHash } : {}) };
    }
    if (!task || !activePublicationState(task.state)) throw new Error('Pending publication has no active originating task');
    ctx.processingLabelPending = task.issueRef.processingLabelPending === true;
    if (job.id !== undefined) await db('tasks').where({ task_id: taskId }).update({ job_id: String(job.id) });
    return null;
}

function publicationGuards(
    octokit: PublicationClient, ctx: JobContext, checkIssueCancellation: CancelSource,
) {
    const { issueRef, AI_PRIMARY_TAG } = ctx;
    const source = { owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number };
    let currentIssueData: CurrentIssueData | undefined;
    /** A redelivery never assumes that a fresh same-name label is the old request. */
    const verifyTriggerReceipt = async (issue: CurrentIssueData) => {
        const application = issueRef.durableProjectedTriggerId ?? issueRef.durableTriggerEventId;
        if (!application || !issue.data.labels.some(label => label.name === AI_PRIMARY_TAG)) return;
        const evidence = await readTriggerApplicationEvidence({ ...source, octokit, issueNumber: issueRef.number, targetLabels: [AI_PRIMARY_TAG], staleMarkers: [] });
        if (evidence.activeApplicationId !== application) {
            throw new IssuePublicationWithdrawal({ status: 'cancelled', reason: 'intent_not_current' });
        }
    };
    const beforeWrite = async () => {
        // Durable dispatch transport has already resolved this exact generation.
        // Old transport still needs its admitted request receipt.
        if (!ctx.lifecycle && !await ownsAdmittedIssueRequest(issueRef, AI_PRIMARY_TAG)) {
            throw new IssuePublicationWithdrawal({ status: 'cancelled', reason: 'intent_not_current' });
        }
        currentIssueData = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', source) as unknown as CurrentIssueData;
        await verifyTriggerReceipt(currentIssueData);
        const stopped = await checkIssueCancellation(ctx, currentIssueData);
        if (stopped) throw new IssuePublicationWithdrawal(stopped);
    };
    const labels = () => currentIssueData?.data.labels.map(label => label.name) ?? [];
    const removeLabel = async (label: string) => {
        await beforeWrite();
        if (!labels().includes(label)) return;
        try {
            await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { ...source, name: label });
        } catch (error) {
            if (!isAbsent(error)) throw error;
        }
    };
    return { source, beforeWrite, labels, removeLabel, currentIssue: () => currentIssueData };
}

type PublicationGuards = ReturnType<typeof publicationGuards>;

async function assertActiveRetryTask(ctx: JobContext): Promise<void> {
    const current = await ctx.stateManager.getTaskState(ctx.taskId);
    if (current?.state === TaskStates.CANCELLED && !isBookkeepingCancellation(current)) {
        throw new IssuePublicationWithdrawal({ status: 'cancelled', reason: current.terminalReason });
    }
    if (!current || !activePublicationState(current.state)) throw new Error('Pending publication has no active originating task');
}

async function publishAndSettleLabels(
    input: { job: Job<IssueJobData>; ctx: JobContext; octokit: PublicationClient; guards: PublicationGuards }, progress: PublicationState,
): Promise<void> {
    const { job, ctx, octokit, guards } = input;
    const { owner, repo } = guards.source;
    const { saved } = progress;
    await guards.beforeWrite();
    const pr = await replayPendingPullRequest(octokit as unknown as GitHub, saved, {
        owner, repo, beforeWrite: guards.beforeWrite,
        retryCreate: {
            reserve: async () => {
                // A crash or lost response after this receipt only permits read-back.
                const reserved: IssuePublicationCheckpoint = { ...saved, unboundCreateRecovery: 'lookup_only' };
                await persistIssuePublication(next => job.updateData({ ...job.data, issuePublication: next }), reserved);
                progress.saved = reserved;
            },
            assertActive: () => assertActiveRetryTask(ctx),
            onCooldown: () => { progress.saved = saved; },
        },
        prepareBase: () => ensureEpicBaseBranchExists(octokit as unknown as GitHub, {
            owner, repo, baseBranch: saved.baseBranch, defaultBranch: saved.defaultBranch, correlatedLogger: ctx.correlatedLogger,
        }),
    });
    const autoUltrafixReceipt = pr.body?.includes(saved.request.marker) ? await autoUltrafixPublicationReceipt(pr, {
        repository: saved.repository, head: saved.commit.commitHash, headRef: saved.branch, baseRef: saved.baseBranch, publicationId: saved.request.marker,
    }) : undefined;
    progress.published = { success: true, pr: { number: pr.number, url: pr.html_url, title: stripStatusSlot(pr.title) }, updatedLabels: [], ...(autoUltrafixReceipt && { autoUltrafixReceipt }) };
    if (!saved.pullRequestNumber || saved.boundVerificationFailures) {
        progress.saved = { ...saved, pullRequestNumber: pr.number, boundVerificationFailures: undefined, unboundCreateRecovery: undefined };
        // Persist first, so a later cooldown never creates another PR.
        await persistIssuePublication(next => job.updateData({ ...job.data, issuePublication: next }), progress.saved);
    }
    try {
        await promoteIssueUpdatePublication(redisClient, ctx.issueRef, saved.branch, { taskId: saved.taskId, pr: pr.number });
    } catch (error) { throw new IssuePublicationRetryRequired(error); }
    const labels = await issuePullRequestLabels(ctx.issueRef, ctx.PR_LABEL, ctx.modelName);
    const present = pullRequestLabelNames(pr.labels);
    const missing = labels.filter(label => !present.includes(label));
    if (missing.length) {
        await guards.beforeWrite();
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
            ...guards.source, issue_number: pr.number, labels: missing,
        });
    }
    // The branch drain is settled by the existing issue-update redirect sweep
    // now that this exact PR exists. Publish done before releasing its trigger.
    await guards.beforeWrite();
    if (!guards.labels().includes(ctx.AI_DONE_TAG)) await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
        ...guards.source, labels: [ctx.AI_DONE_TAG],
    });
    for (const label of releasedTriggerLabels(ctx.AI_PRIMARY_TAG, ctx.AI_PROCESSING_TAG).reverse()) await guards.removeLabel(label);
}

type PublicationExecution = { job: Job<IssueJobData>; ctx: JobContext; octokit: PublicationClient; guards: PublicationGuards };

async function releaseFailedProcessing(
    { ctx, guards }: PublicationExecution,
): Promise<GitHubRateLimitError | IssuePublicationWithdrawal | undefined> {
    if (ctx.processingLabelPending) return undefined;
    try {
        await guards.removeLabel(ctx.AI_PROCESSING_TAG);
    } catch (error) {
        if (error instanceof GitHubRateLimitError || error instanceof IssuePublicationWithdrawal) return error;
        ctx.correlatedLogger.warn({ taskId: ctx.taskId, error: (error as Error).message }, 'Could not release issue processing label after publication refusal');
    }
    return undefined;
}

async function settlePublicationWithdrawal(
    execution: PublicationExecution, { saved, published }: PublicationState, withdrawal: IssuePublicationWithdrawal,
): Promise<JobResult> {
    const { job, ctx } = execution;
    if (!published && !saved.pullRequestNumber) await releaseIssueUpdateDrain(redisClient, ctx.issueRef, saved.branch, { taskId: saved.taskId });
    const prNumber = published?.pr?.number ?? saved.pullRequestNumber;
    // Report what actually escaped the race without overwriting the user's Stop.
    const result = prNumber ? { ...withdrawal.result, pullRequestNumber: prNumber, commit: saved.commit.commitHash } : withdrawal.result;
    const latest = await ctx.stateManager.getTaskState(ctx.taskId);
    if (!latest || !activePublicationState(latest.state)) return result;
    if (withdrawal.result.reason === 'cancelled_pr_closed') {
        const cooldown = await releaseFailedProcessing(execution);
        if (cooldown instanceof GitHubRateLimitError) return deferIssuePublication(job, ctx, { ...saved, retryAt: cooldown.retryAt });
        if (cooldown instanceof IssuePublicationWithdrawal) return settlePublicationWithdrawal(execution, { saved, published }, cooldown);
    }
    await ctx.stateManager.markTaskCancelled(ctx.taskId, 'system', {
        reason: withdrawal.message,
        ...(withdrawal.result.reason === 'cancelled_pr_closed' ? { terminalReason: 'cancelled_pr_closed' as const } : {}),
    });
    return result;
}

async function settlePublicationFailure(
    execution: PublicationExecution, progress: PublicationState, error: unknown,
): Promise<JobResult | undefined> {
    const { ctx, job } = execution;
    const { saved, published } = progress;
    if (error instanceof GitHubRateLimitError || error instanceof IssuePublicationRetryRequired) return deferIssuePublication(job, ctx, { ...saved, retryAt: error.retryAt });
    if (error instanceof IssuePublicationWithdrawal) return settlePublicationWithdrawal(execution, progress, error);
    if (error instanceof IssuePublicationCreateUncertain && saved.unboundCreateRecovery === 'lookup_only') {
        return deferIssuePublication(job, ctx, { ...saved, retryAt: error.retryAt });
    }
    const details = (error as Error).message;
    if (!published && saved.pullRequestNumber) return settleUnverifiedBoundPublication(execution, progress, saved.pullRequestNumber, error);
    ctx.correlatedLogger.warn({ taskId: ctx.taskId, error: details }, 'Deferred issue publication failed');
    const cooldown = await releaseFailedProcessing(execution);
    if (cooldown instanceof GitHubRateLimitError) return deferIssuePublication(job, ctx, { ...saved, retryAt: cooldown.retryAt });
    if (cooldown instanceof IssuePublicationWithdrawal) return settlePublicationWithdrawal(execution, progress, cooldown);
    if (published) return undefined; // A confirmed PR is not lost when optional metadata fails.
    await markTaskComplete({
        ...ctx, dispatchManaged: !!ctx.lifecycle, currentIssueLabels: [], claudeResult: outcomeFor(saved), commitResult: saved.commit,
        postProcessingResult: { success: false, pr: null, updatedLabels: [], error: details, failedStep: 'pull_request' },
    });
    return { status: 'publication_failed', reason: 'publication_failed', commit: saved.commit.commitHash };
}

async function settleUnverifiedBoundPublication(
    execution: PublicationExecution, progress: PublicationState, prNumber: number, error: unknown,
): Promise<JobResult> {
    const { ctx, job } = execution;
    const { saved } = progress;
    const stopped = await taskPublicationCancellation(execution);
    if (stopped) return settlePublicationWithdrawal(execution, progress, stopped);
    const previous = saved.boundVerificationFailures ?? 0;
    const failures = Number.isSafeInteger(previous) && previous >= 0 ? previous + 1 : MAX_BOUND_VERIFICATION_FAILURES;
    const scopeChanged = error instanceof BoundPublicationScopeMismatch;
    if (!scopeChanged && failures < MAX_BOUND_VERIFICATION_FAILURES) {
        ctx.correlatedLogger.warn({ taskId: ctx.taskId, prNumber, failures }, 'Could not verify the published pull request; retrying cleanup');
        return deferIssuePublication(job, ctx, {
            ...saved, boundVerificationFailures: failures, retryAt: Date.now() + BOUND_PUBLICATION_RECHECK_DELAY_MS * failures,
        }, 'publication_verification_pending');
    }
    const detail = scopeChanged ? 'its current repository, branches or PR number did not match' : 'GitHub could not verify it after three attempts';
    const publicationHold = `PR #${prNumber} was published, but ProPR could not finish updating the GitHub labels because ${detail}. Check the PR and issue labels in GitHub.`;
    await markTaskComplete({
        ...ctx, dispatchManaged: !!ctx.lifecycle, currentIssueLabels: [], claudeResult: outcomeFor(saved),
        commitResult: saved.commit, postProcessingResult: {
            success: true, updatedLabels: [], publicationHold,
            pr: { number: prNumber, url: `https://github.com/${saved.repository}/pull/${prNumber}`, title: stripStatusSlot(saved.request.title) },
        },
    });
    const after = await taskPublicationCancellation(execution);
    if (after) return settlePublicationWithdrawal(execution, progress, after);
    return publishedResult(saved, prNumber, true);
}

async function taskPublicationCancellation({ ctx }: PublicationExecution): Promise<IssuePublicationWithdrawal | undefined> {
    const current = await ctx.stateManager.getTaskState(ctx.taskId);
    if (current?.state === TaskStates.CANCELLED && !isBookkeepingCancellation(current)) {
        return new IssuePublicationWithdrawal({ status: 'cancelled', reason: current.terminalReason });
    }
    return undefined;
}

async function completePublication(execution: PublicationExecution, progress: PublicationState): Promise<JobResult> {
    const { job, ctx, octokit, guards } = execution;
    const { saved, published } = progress;
    if (!published?.pr) throw new Error('Expected confirmed pull request after publication');
    const prNumber = published.pr.number;
    // The final read is for optional effects; preserve a verified publication on a generic read failure.
    let source: CurrentIssueData | undefined;
    try {
        await guards.beforeWrite();
        source = guards.currentIssue();
    } catch (error) {
        if (error instanceof IssuePublicationWithdrawal) return settlePublicationWithdrawal(execution, progress, error);
        if (error instanceof GitHubRateLimitError) return deferIssuePublication(job, ctx, { ...saved, retryAt: error.retryAt });
        ctx.correlatedLogger.warn({ taskId: ctx.taskId, error: (error as Error).message }, 'Skipping optional setup on a verified publication after GitHub read failed');
    }
    try {
        if (source) {
            await handleCreatedPlanIssuePR({ ...ctx, currentIssueData: source, prNumber, autoUltrafixReceipt: published.autoUltrafixReceipt });
            await autoAssignCompletedPullRequest({ ...ctx, octokit: octokit as unknown as GitHub, currentIssueData: source }, published);
        }
    } catch (error) {
        ctx.correlatedLogger.warn({ taskId: ctx.taskId, error: (error as Error).message }, 'Could not finish optional pull request setup after publication');
    }
    const beforeTerminal = await taskPublicationCancellation(execution);
    if (beforeTerminal) return settlePublicationWithdrawal(execution, progress, beforeTerminal);
    await markTaskComplete({
        ...ctx, dispatchManaged: !!ctx.lifecycle, currentIssueLabels: guards.labels(), claudeResult: outcomeFor(saved),
        commitResult: saved.commit, postProcessingResult: published,
    });
    const afterTerminal = await taskPublicationCancellation(execution);
    if (afterTerminal) return settlePublicationWithdrawal(execution, progress, afterTerminal);
    try {
        await job.updateProgress(100);
    } catch (error) {
        ctx.correlatedLogger.warn({ taskId: ctx.taskId, error: (error as Error).message }, 'Could not update progress on the already-published task');
    }
    return publishedResult(saved, prNumber);
}

export async function resumeIssuePublication(
    job: Job<IssueJobData>, ctx: JobContext, saved: IssuePublicationCheckpoint, checkIssueCancellation: CancelSource,
): Promise<JobResult> {
    validateCheckpoint(ctx, saved);
    const terminal = await currentPublicationTask(job, ctx, saved);
    if (terminal) return terminal;
    const octokit = await getAuthenticatedOctokit();
    const execution = { job, ctx, octokit, guards: publicationGuards(octokit, ctx, checkIssueCancellation) };
    const progress: PublicationState = { saved };
    try {
        await publishAndSettleLabels(execution, progress);
    } catch (error) {
        const outcome = await settlePublicationFailure(execution, progress, error);
        if (outcome) return outcome;
    }
    return completePublication(execution, progress);
}
