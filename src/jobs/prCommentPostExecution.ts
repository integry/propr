import { Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import {
    commitChanges,
    cleanupPreparedVisualPreviewEvidence,
    db,
    getAuthenticatedOctokit,
    loadRepositoryVisualPreviewSettings,
    prepareVisualPreviewEvidence,
    appendVisualPreviewSection,
    renderVisualPreviewSection,
    renderVisualPreviewUploadFailureSection,
    resolveAgentTerminationReason,
    describeAgentTermination,
    TaskStates,
    VISUAL_PREVIEW_SLOT,
} from '@propr/core';
import { agentFailureLine, taskTerminalReasonForAgentTermination } from '@propr/shared';
import type {
    ClaudeCodeResponse,
    CommentJobData,
    ReviewConfig,
    VisualPreviewSettings,
    UnprocessedComment,
    WorkerStateManager,
    WorktreeInfo,
} from '@propr/core';
import { verifyPublishedIntegration } from './followupBaseIntegration.js';
import { fixInstructions } from './ultrafixInstructionReport.js';
import { buildCompletionComment } from './prCompletionComment.js';
import { enabledPluginCommandHelp } from '../shared/pluginCommandHelp.js';
import { AI_COMMIT_AUTHOR } from './commitAuthor.js';
import { buildCommitMessage } from './prCommentJobUtils.js';
import { pendingChangePaths, pullRequestTitleFromTaskTitle } from './agentCommitMessage.js';
import { markReviewFindingsProcessed } from './reviewCommentGatherer.js';
import { selectedReviewFeedbackIds } from './reviewFindingSelector.js';
import { declinesForLoop, resolveDeclineReports, type DeclinedFinding, type UnresolvedDecline } from './reviewFindingDeclines.js';
import type { AIReviewComment } from './reviewCommentGatherer.js';
import { resolveUltrafixHistoryMeta } from './ultrafixJobHelpers.js';
import { isVisualPreviewUploadAuthenticationError, publishPullRequestCommentVisualPreviews } from '../github/visualPreviewAttachments.js';
import type { PullRequestPublication, PublicationSalvage } from './prPublication.js';
import type { FollowupHandoffRecord } from './followupHandoffStore.js';
import { formatFollowupPublicationComment, normalCompletionHandoffMarkers } from './followupHandoffMarker.js';
import { markExecutionHandoffCommitted, markExecutionHandoffCommentPublished, markExecutionHandoffPushed } from './prCommentHandoffIntegration.js';
import { assertFollowupHandoffOwnsPublication } from './prCommentHandoffOwnership.js';
import { recordPushSalvageEvent } from './pushSalvageTimeline.js';
import { savePublicationCheckpoint } from './prContinuation.js';
import { followUpWorkHistoryMetadata } from './prCommentPostExecutionHistory.js';
import { autoAssignFollowUpPullRequest } from './prCommentAutoAssignment.js';
import { followUpReviewDigestSection } from './reviewDigestLazy.js';
import { isPreviewRun } from './prCommentPreview.js';
import { agentChangesSummary } from './prCommentRunSummary.js';
import type { LinkedIssueReference } from '../github/prAutoAssignment.js';

export interface PostExecutionState {
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>> | null;
    worktreeInfo: WorktreeInfo | undefined;
    claudeResult: ClaudeCodeResponse | null;
    authorsText: string;
    unprocessedComments: UnprocessedComment[];
    startingWorkComment: { data: { id: number; html_url: string } } | null;
    /** Durable publication handoff; advanced as commit, push and comment complete. */
    followupHandoff?: FollowupHandoffRecord | null;
    /** Set once this attempt can no longer prove it owns publication. */
    followupHandoffOwnershipLost?: boolean;
}

export interface ReadyPostExecutionState extends PostExecutionState {
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    claudeResult: ClaudeCodeResponse;
    startingWorkComment: { data: { id: number; html_url: string } };
}

export interface PostExecutionContext {
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    publication: PullRequestPublication;
    correlatedLogger: Logger;
}

/** Serializable inputs needed to finish the originating task after its worktree is gone. */
export interface PublicationCompletion {
    taskId: string;
    instructionCommentIds: number[];
    jobData: CommentJobData;
    claudeResult: ClaudeCodeResponse;
    authorsText: string;
    unprocessedComments: UnprocessedComment[];
    startingWorkComment: ReadyPostExecutionState['startingWorkComment'];
    unprocessedReviewComments: AIReviewComment[];
    llm?: string | null;
    taskUrl: string;
    /** The source issue resolved during execution; absent from checkpoints written before it was saved. */
    linkedIssue?: LinkedIssueReference | null;
    commitResult: Awaited<ReturnType<typeof commitChanges>>;
    changesSummary: string;
    commitMessage: string;
    /** Review digest markdown for the follow-up commit; absent from older checkpoints and without a diff. */
    reviewDigestSection?: string;
}

export interface PostExecutionParams {
    recoveredCompletion?: PublicationCompletion;
    state: PostExecutionState;
    job: Job<CommentJobData>;
    taskId: string;
    stateManager: WorkerStateManager;
    context: PostExecutionContext;
    unprocessedReviewComments: AIReviewComment[];
    llm: string | null | undefined;
    redisClient: Redis;
    prProcessingLockKey: string;
    prProcessingLockToken: string;
    /** The run's effective preview settings, already restricted by its workflow snapshot. */
    visualPreviewSettings?: VisualPreviewSettings;
    /** The source issue the pull request closes, for auto-assignment. */
    linkedIssue?: LinkedIssueReference | null;
    /** `on_blocker: report` in the run's workflow snapshot: a reported blocker ends the run without publishing. */
    reportsBlockers?: boolean;
    /** `review` from the run's workflow snapshot. */
    review?: ReviewConfig;
}

interface UndoContextParams {
    commitResult: Awaited<ReturnType<typeof commitChanges>>;
    unprocessedComments: UnprocessedComment[];
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    branchName: string;
}

async function commitAndPush(
    state: ReadyPostExecutionState,
    context: PostExecutionContext & { salvage?: PublicationSalvage; integrateConflicts?: (worktreePath: string) => Promise<{ commitHash?: string } | null>; review?: ReviewConfig },
    llm: string | null | undefined,
    completionInputs: Omit<PublicationCompletion, 'commitResult' | 'changesSummary' | 'commitMessage'>,
) {
    if (!state.worktreeInfo) throw new Error('Cannot commit PR comment changes without a worktree');
    const changesSummary = agentChangesSummary(state.claudeResult);
    // A `/preview` run publishes its evidence and report; whatever else it left in the worktree is discarded.
    if (isPreviewRun(completionInputs.jobData)) return { commitResult: null, changesSummary, commitMessage: '', reviewDigestSection: '' };
    const commitMessage = buildCommitMessage({
        changesSummary, unprocessedComments: state.unprocessedComments, pullRequestNumber: context.pullRequestNumber, claudeResult: state.claudeResult, llm, authorsText: state.authorsText,
        title: pullRequestTitleFromTaskTitle(completionInputs.jobData?.title), paths: await pendingChangePaths(state.worktreeInfo.worktreePath),
    });
    const commitResult = await commitChanges(state.worktreeInfo.worktreePath, commitMessage, AI_COMMIT_AUTHOR, { issueNumber: context.pullRequestNumber, issueTitle: 'Follow-up changes' });

    let reviewDigestSection = '';
    if (commitResult) {
        // Durable phase checkpoints around the push: restart recovery must know a
        // clean, pushed worktree means completed publication, not missing work.
        await markExecutionHandoffCommitted(state, commitResult.commitHash);
        // Read before the push: conflict integration can move HEAD to a merge commit.
        reviewDigestSection = await followUpReviewDigestSection({
            taskId: completionInputs.taskId, worktreePath: state.worktreeInfo.worktreePath, commitHash: commitResult.commitHash,
            validation: state.claudeResult.repositoryValidationResult, review: context.review, correlatedLogger: context.correlatedLogger,
        });
        const pushResult = await context.publication.push(state.worktreeInfo.worktreePath, { ...completionInputs, commitResult, changesSummary, commitMessage, reviewDigestSection }, { salvage: context.salvage, integrateConflicts: context.integrateConflicts });
        if (pushResult.commitHash) {
            commitResult.commitHash = pushResult.commitHash;
        }
        await markExecutionHandoffPushed(state, commitResult.commitHash);
    }

    return { commitResult, changesSummary, commitMessage, reviewDigestSection };
}

/** A recovered publication uses the source issue its checkpoint saved; legacy checkpoints saved none. */
function followUpSourceIssue(params: PostExecutionParams): LinkedIssueReference | null | undefined {
    return params.recoveredCompletion ? params.recoveredCompletion.linkedIssue : params.linkedIssue;
}

async function persistCommitHash(taskId: string, commitHash: string | undefined, correlatedLogger: Logger): Promise<void> {
    if (!commitHash) return;
    try {
        await db('tasks')
            .where({ task_id: taskId })
            .update({ commit_hash: commitHash });
        correlatedLogger.info({ taskId, commitHash }, 'Saved commit hash to tasks table');
    } catch (dbError) {
        correlatedLogger.warn({ taskId, error: (dbError as Error).message }, 'Failed to save commit hash to database');
    }
}

function buildUndoContext(params: UndoContextParams) {
    const { commitResult, unprocessedComments, repoOwner, repoName, pullRequestNumber, branchName } = params;
    const instructionCommentId = unprocessedComments.length > 0 ? unprocessedComments[0].id : 0;
    if (!commitResult || !instructionCommentId) return undefined;
    return { repoOwner, repoName, prNumber: pullRequestNumber, branchName, instructionCommentId };
}

function requirePostExecutionState(state: PostExecutionState): asserts state is ReadyPostExecutionState {
    if (!state.claudeResult) throw new Error('Cannot finish PR comment processing before agent execution completes');
    if (!state.octokit) throw new Error('Cannot finish PR comment processing without an authenticated GitHub client');
    if (!state.startingWorkComment) throw new Error('Cannot finish PR comment processing without a starting work comment');
}

export function getPostExecutionDisposition(result: ClaudeCodeResponse): 'complete' | 'partial' | 'failed' {
    if (result.success) return 'complete';
    return resolveAgentTerminationReason(result) ? 'partial' : 'failed';
}

interface CompletionCommentPublicationOptions {
    instructions: string; preview?: boolean;
    state: ReadyPostExecutionState;
    context: PostExecutionContext;
    commitResult: Awaited<ReturnType<typeof commitChanges>>;
    changesSummary: string;
    commitMessage: string;
    llm: string | null | undefined;
    taskUrl: string;
    unprocessedReviewComments: AIReviewComment[];
    visualPreviewEvidence?: Awaited<ReturnType<typeof prepareVisualPreviewEvidence>>['evidence'];
    reviewDigestSection?: string;
    declinedFindings?: DeclinedFinding[];
    unresolvedDeclines?: UnresolvedDecline[];
}

async function updateCompletionComment(state: ReadyPostExecutionState, context: PostExecutionContext, body: string) {
    const { repoOwner: owner, repoName: repo, pullRequestNumber: issue_number } = context;
    try {
        return await state.octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
            owner, repo, comment_id: state.startingWorkComment.data.id, body,
        });
    } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        const replacement = await state.octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number, body,
        });
        state.startingWorkComment = { data: { id: replacement.data.id, html_url: replacement.data.html_url } };
        const completion = context.publication.pendingCompletion;
        if (completion) {
            completion.startingWorkComment = state.startingWorkComment;
            const record = context.publication.continuation!;
            // Retain the replacement before later completion steps can fail and retry.
            await savePublicationCheckpoint(record, record.publication_bundle, JSON.stringify(completion));
        }
        return replacement;
    }
}

async function publishCompletionComment(options: CompletionCommentPublicationOptions): Promise<{ data: { html_url: string; body?: string } }> {
    const { state, context, commitResult, changesSummary, commitMessage, llm, taskUrl, unprocessedReviewComments, visualPreviewEvidence = { assets: [], toolSuggestions: [] } } = options;
    const { repoOwner, repoName, pullRequestNumber, correlatedLogger } = context;
    const { toolSuggestions, disallowedTypes } = visualPreviewEvidence;
    const hasVisualPreviewContent = visualPreviewEvidence.assets.length > 0 || toolSuggestions.length > 0 || Boolean(disallowedTypes?.length);
    const visualPreviewSection = hasVisualPreviewContent
        ? renderVisualPreviewSection({ assets: [], toolSuggestions, disallowedTypes }, {})
        : '';
    const undoContext = context.publication.continuation || !state.worktreeInfo ? undefined : buildUndoContext({ commitResult, unprocessedComments: state.unprocessedComments, repoOwner, repoName, pullRequestNumber, branchName: state.worktreeInfo.branchName });
    const consumedReviewCommentIds = unprocessedReviewComments.length > 0 ? unprocessedReviewComments.map(comment => comment.id) : undefined;
    // Reported from the records that were actually selected, so a retry that
    // re-reads the discussion still names exactly the work this run did.
    const addressedFeedback = selectedReviewFeedbackIds(unprocessedReviewComments);
    const completionBody = await buildCompletionComment(commitResult, state.unprocessedComments, {
        instructions: options.instructions, preview: options.preview,
        changesSummary,
        commitMessage,
        llm,
        authorsText: state.authorsText,
        undoContext,
        taskUrl,
        consumedReviewCommentIds,
        addressedFeedback,
        declinedFindings: options.declinedFindings,
        unresolvedDeclines: options.unresolvedDeclines,
        visualPreviewSection: hasVisualPreviewContent ? VISUAL_PREVIEW_SLOT : undefined,
        reviewDigestSection: options.reviewDigestSection,
        pluginCommands: await enabledPluginCommandHelp(`${repoOwner}/${repoName}`, 'pull_request'),
        workspaceLinks: {
            ...(context.publication.target ?? { repoOwner, repoName }),
            headSha: commitResult?.commitHash ?? state.followupHandoff?.head_sha ?? context.publication.headSha,
            workspacePath: state.worktreeInfo?.worktreePath,
        },
    }, state.claudeResult);
    // The handoff marker lets restart recovery recognize this completion if the
    // worker dies before its durable checkpoint records the comment URL.
    const prCommentTemplate = formatFollowupPublicationComment(completionBody, normalCompletionHandoffMarkers(state.followupHandoff), context.publication.status);
    const prCommentBody = appendVisualPreviewSection(prCommentTemplate, visualPreviewSection);

    if (visualPreviewEvidence.assets.length === 0) {
        return updateCompletionComment(state, context, prCommentBody);
    }

    if (!state.worktreeInfo) throw new Error('Cannot publish visual previews without a worktree');
    try {
        const published = await publishPullRequestCommentVisualPreviews({
            owner: repoOwner, repo: repoName, pullRequestNumber,
            body: prCommentTemplate,
            evidence: visualPreviewEvidence,
            worktreePath: state.worktreeInfo.worktreePath,
            octokit: state.octokit,
            startingCommentId: state.startingWorkComment.data.id
        });
        return { data: published };
    } catch (previewError) {
        correlatedLogger.warn({ pullRequestNumber, error: (previewError as Error).message }, 'Could not upload visual previews; publishing a text-only explanation');
        return updateCompletionComment(state, context,
            appendVisualPreviewSection(prCommentTemplate, renderVisualPreviewUploadFailureSection(
                visualPreviewEvidence,
                { authenticationFailure: isVisualPreviewUploadAuthenticationError(previewError) }
            ))
        );
    }
}

function requirePartialExecutionChanges(
    partial: boolean,
    commitResult: Awaited<ReturnType<typeof commitChanges>>,
    terminationReason: ReturnType<typeof resolveAgentTerminationReason>,
): void {
    if (partial && !commitResult) {
        throw new Error(`${terminationReason ? describeAgentTermination(terminationReason) : 'Agent execution was interrupted.'} No changes were produced to publish.`);
    }
}

async function preparePostExecutionPreviews(state: ReadyPostExecutionState, repository: string, taskId: string, settings?: VisualPreviewSettings) {
    if (!state.worktreeInfo) return;
    return prepareVisualPreviewEvidence({
        worktreePath: state.worktreeInfo.worktreePath,
        settings: settings ?? await loadRepositoryVisualPreviewSettings(repository),
        taskId,
    });
}

/**
 * A follow-up whose push conflicts with commits pushed meanwhile merges them in
 * with the conflict agent instead of failing and rerunning the implementation.
 * Fork heads publish through continuations and keep the salvage path.
 */
function conflictIntegrator(params: PostExecutionParams) {
    const { state, context, stateManager, taskId, redisClient, job, prProcessingLockKey, prProcessingLockToken } = params;
    const { worktreeInfo, octokit } = state;
    if (!worktreeInfo || !octokit || context.publication.target?.isFork !== false) return undefined;
    // Lazy import: the conflict agent's dependencies load only when a push conflicts.
    return async (worktreePath: string) => (await import('./pushConflictIntegration.js')).integrateRemoteAndPush({
        publication: context.publication, worktreeInfo,
        pullRequestNumber: context.pullRequestNumber, repoOwner: context.repoOwner, repoName: context.repoName,
        getGithubToken: async () => (await octokit.auth({ type: 'installation' }) as { token: string }).token,
        stateManager, taskId, correlationId: job.data.correlationId ?? taskId, correlatedLogger: context.correlatedLogger, redisClient,
        checkpointCommit: commitHash => markExecutionHandoffCommitted(state, commitHash),
        beforePinnedPush: () => assertFollowupHandoffOwnsPublication(state, redisClient, prProcessingLockKey, prProcessingLockToken),
    }, worktreePath);
}

/** What a published run hands back: the declines the host accepted, and refused ones (still open). */
export type PostExecutionResult = { commitHash?: string; partial: boolean; blocked?: boolean } & ReturnType<typeof declinesForLoop>;

export async function handlePostExecution(params: PostExecutionParams, taskUrl: string): Promise<PostExecutionResult> {
    // `on_blocker: report`: a run whose agent reported a blocker commits and pushes nothing.
    if (params.reportsBlockers && await (await import('./prCommentBlocked.js')).settleReportedFollowUpBlocker(params, taskUrl, updateCompletionComment)) {
        return { partial: false, blocked: true };
    }
    return publishPostExecution(params, taskUrl);
}

async function publishPostExecution(params: PostExecutionParams, taskUrl: string): Promise<PostExecutionResult> {
    const {
        state,
        job,
        taskId,
        stateManager,
        context,
        unprocessedReviewComments,
        llm,
        redisClient,
        prProcessingLockKey,
        prProcessingLockToken,
    } = params;
    const { repoOwner, repoName, pullRequestNumber, correlatedLogger } = context;

    requirePostExecutionState(state);
    const disposition = getPostExecutionDisposition(state.claudeResult);
    const terminationReason = resolveAgentTerminationReason(state.claudeResult);
    const terminalReason = taskTerminalReasonForAgentTermination(terminationReason);
    const partial = disposition === 'partial';
    if (disposition === 'failed') {
        throw new Error(`Agent execution failed: ${state.claudeResult.error ? agentFailureLine(state.claudeResult.error) : 'Unknown error'}`);
    }

    let preparedVisualPreview: Awaited<ReturnType<typeof prepareVisualPreviewEvidence>> | undefined;
    try {
        preparedVisualPreview = await preparePostExecutionPreviews(state, `${repoOwner}/${repoName}`, taskId, params.visualPreviewSettings);
        const { commitResult, changesSummary, commitMessage, reviewDigestSection } = params.recoveredCompletion ?? await commitAndPush(state, {
            ...context, salvage: { taskId, onEvent: recordPushSalvageEvent(stateManager, taskId, correlatedLogger) },
            integrateConflicts: conflictIntegrator(params), review: params.review,
        }, llm, {
            taskId, instructionCommentIds: state.unprocessedComments.map(comment => comment.id),
            jobData: job.data, claudeResult: state.claudeResult, authorsText: state.authorsText,
            unprocessedComments: state.unprocessedComments, startingWorkComment: state.startingWorkComment,
            unprocessedReviewComments, llm, taskUrl, linkedIssue: params.linkedIssue,
        });
        await verifyPublishedIntegration(state, context, commitResult);
        requirePartialExecutionChanges(partial, commitResult, terminationReason);
        const { declined: declinedFindings, unresolved: unresolvedDeclines } = resolveDeclineReports(state.claudeResult.declinedFindings, unprocessedReviewComments, correlatedLogger);
        if (commitResult?.filesChanged?.length) state.claudeResult.modifiedFiles = commitResult.filesChanged;

        const completionComment = await publishCompletionComment({
            instructions: fixInstructions(job.data), preview: isPreviewRun(job.data),
            state, context, commitResult, changesSummary, commitMessage,
            llm, taskUrl, unprocessedReviewComments,
            visualPreviewEvidence: preparedVisualPreview?.evidence,
            reviewDigestSection,
            declinedFindings,
            unresolvedDeclines,
        });
        await markExecutionHandoffCommentPublished(state, completionComment.data.html_url);
        correlatedLogger.info({ pullRequestNumber, commitHash: commitResult?.commitHash, commentUrl: completionComment.data.html_url, partial, terminationReason }, partial ? 'Published partial follow-up changes after interrupted execution' : 'Successfully applied follow-up changes');

        if (unprocessedReviewComments.length > 0) {
            await markReviewFindingsProcessed(unprocessedReviewComments, {
                repoOwner, repoName, pullRequestNumber, redisClient, correlatedLogger, prProcessingLockKey, prProcessingLockToken,
                // A declined finding is consumed and recorded as declined; one declined without an explanation is not consumed.
                ...(declinedFindings.length > 0 && { declined: declinedFindings }), unresolved: unresolvedDeclines,
            });
        }

        // Before the terminal update, which would refuse the timeline entry.
        await autoAssignFollowUpPullRequest({
            octokit: state.octokit, repoOwner, repoName, pullRequestNumber, continuation: context.publication.continuation,
            commandMode: job.data.commandMode, commit: commitResult,
            linkedIssue: followUpSourceIssue(params),
            taskId, stateManager, redis: redisClient, logger: correlatedLogger,
        });

        const ultrafixHistoryMeta = await resolveUltrafixHistoryMeta(job, { repoOwner, repoName, pullRequestNumber }, redisClient);

        await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
            reason: partial ? 'PR comment processing published partial work after interrupted execution' : 'PR comment processing completed successfully',
            commitHash: commitResult?.commitHash,
            ...(terminalReason ? { terminalReason } : {}),
            historyMetadata: {
                commandMode: job.data.commandMode || 'default',
                continuation: context.publication.continuation ? {
                    ...context.publication.continuation, publication_bundle: null, publication_completion: null,
                } : undefined,
                githubComment: { url: completionComment.data.html_url, body: completionComment.data.body },
                ...followUpWorkHistoryMetadata(job.data, { commitResult, changesSummary }, partial, unprocessedReviewComments),
                ...(partial && { incompleteExecution: { reason: terminationReason } }),
                ...ultrafixHistoryMeta,
            }
        });

        await persistCommitHash(taskId, commitResult?.commitHash, correlatedLogger);
        return { commitHash: commitResult?.commitHash, partial, ...declinesForLoop(declinedFindings, unresolvedDeclines) };
    } finally {
        await cleanupPostExecutionPreviews(preparedVisualPreview, correlatedLogger);
    }
}

async function cleanupPostExecutionPreviews(
    preparedVisualPreview: Awaited<ReturnType<typeof prepareVisualPreviewEvidence>> | undefined,
    correlatedLogger: PostExecutionParams['context']['correlatedLogger'],
): Promise<void> {
    try {
        await cleanupPreparedVisualPreviewEvidence(preparedVisualPreview);
    } catch (cleanupError) {
        correlatedLogger.warn({ error: (cleanupError as Error).message }, 'Could not clean up staged visual previews');
    }
}
