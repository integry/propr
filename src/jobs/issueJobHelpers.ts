import { initialPullRequestStatusBlock, initialPullRequestTitle, pullRequestStatusBlockReserve, withPullRequestStatusBlock, writePullRequestBody } from '../github/pullRequestBodyWriter.js';
import type { Logger } from 'pino';
import {
    generateCompletionCommentParts,
    buildPrTemplateValues,
    describePullRequest,
    db,
    getModelShortName,
    MODEL_INFO_MAP,
    buildAgentModelLlmLabel,
    getAgentTypeFromModel,
    isEpicBranch,
    appendVisualPreviewSection,
    renderVisualPreviewSection,
    renderVisualPreviewUploadFailureSection,
    resolveAgentTerminationReason,
    type VisualPreviewEvidence
} from '@propr/core';
export { localizeContentImages, cleanupIssueAssets, type LocalizeContentImagesOptions } from './contentUtils.js';
export {
    calculateUsageLimitDelay, handleSimpleUsageLimitError, handleUsageLimitError, handleGenericError,
    type UsageLimitError, type GenericErrorOptions
} from './errorHandlers.js';
import type { ClaudeCodeResponse, IssueJobData, JobResult, WorkerStateManager, WorktreeInfo, CommitResult, RepoValidationResult, CompletionCommentParts, PushFailureRecord, ReviewConfig } from '@propr/core';
import { PR_BODY_MAX_LENGTH, extractAcceptanceCriteria, rewriteWorkspaceLinks, stripStatusSlot, type PrBodyPiece } from '@propr/shared';
import { loadPullRequestTemplate, recordPullRequestTemplateError } from './pullRequestTemplate.js';
import { readReviewDigestChanges, recordReviewDigest } from './reviewDigestLazy.js';
import { taskPageUrl } from './taskPageUrl.js';
import { addPullRequestProcessingLabels, pullRequestLabelNames } from './pullRequestProcessingLabels.js';
import type { PostProcessingStep } from './postProcessingStep.js';
import { isVisualPreviewUploadAuthenticationError, publishPullRequestVisualPreviews } from '../github/visualPreviewAttachments.js';

export type RepoValidation = RepoValidationResult;

export const REQUEUE_BUFFER_MS = parseInt(process.env.REQUEUE_BUFFER_MS || String(5 * 60 * 1000), 10);
export const REQUEUE_JITTER_MS = parseInt(process.env.REQUEUE_JITTER_MS || String(2 * 60 * 1000), 10);

// Re-export getModelShortName for consumers that import from this file
export { getModelShortName };

export interface PostProcessingResult {
    /** A durable no-change completion; final plan effects wait for the other children. */
    noChangeAutoMerge?: boolean;
    success: boolean;
    pr: {
        number: number;
        url: string;
        title: string;
    } | null;
    updatedLabels: string[];
    error?: string;
    /** Set when the final push failed; names the salvage rung and the recovery. */
    pushFailure?: PushFailureRecord;
    /** Set when the agent stopped and reported a blocker (`on_blocker: report`); nothing was committed. */
    blocked?: { explanation: string; uncommittedFiles: string[] };
    /** The publication step that failed after the agent finished; no pull request was opened. */
    failedStep?: PostProcessingStep;
}

type Octokit = {
    request: <T = unknown>(endpoint: string, options: Record<string, unknown>) => Promise<T>;
};

interface CreatePROptions {
    commitResult: CommitResult | null;
    claudeResult: ClaudeCodeResponse | null;
    modelName: string;
    repoValidation: RepoValidation;
    PR_LABEL: string;
    correlatedLogger: Logger;
    issueTitle: string;
    visualPreview?: {
        evidence: VisualPreviewEvidence;
        worktreePath: string;
    };
    /** Timeline that records a pull request template that could not be applied. */
    taskId?: string;
    stateManager?: WorkerStateManager;
    /** The task's starting commit; the review digest covers the diff from it. */
    diffBase?: string;
    /** `review` from the run's workflow snapshot. */
    review?: ReviewConfig;
    /** The issue body; its acceptance criteria become the digest checklist. */
    issueBody?: string | null;
    issueUpdateCount?: number;
}

export function buildIssueReference(
    issueNumber: number,
    hasCommit: boolean,
    claudeResult: ClaudeCodeResponse | null
): string {
    const incompleteExecution = claudeResult ? resolveAgentTerminationReason(claudeResult) : undefined;
    return hasCommit && !incompleteExecution ? `Closes #${issueNumber}` : `Addresses #${issueNumber}`;
}

export function getPullRequestModelLabel(
    issueRef: Pick<IssueJobData, 'agentAlias' | 'modelLabel'>,
    modelName: string
): string | null {
    const modelInfo = MODEL_INFO_MAP[modelName];
    if (modelInfo && issueRef.agentAlias) {
        return buildAgentModelLlmLabel(
            getAgentTypeFromModel(modelName),
            issueRef.agentAlias,
            modelInfo
        );
    }
    if (issueRef.modelLabel?.startsWith('llm-')) return issueRef.modelLabel;
    return modelInfo?.githubLabel || null;
}

export async function updateTaskTitleInStorage(
    taskId: string,
    issueRef: IssueJobData,
    stateManager: WorkerStateManager,
    correlatedLogger: Logger
): Promise<void> {
    try {
        await db('tasks')
            .where({ task_id: taskId })
            .update({ initial_job_data: JSON.stringify(issueRef) });
        correlatedLogger.info({ taskId, title: issueRef.title }, 'Updated task with title/subtitle in DB');
    } catch (dbError) {
        correlatedLogger.warn({ taskId, error: (dbError as Error).message }, 'Failed to update task with title/subtitle in DB');
    }
    try {
        const state = await stateManager.getTaskState(taskId);
        if (state) {
            state.issueRef = { number: issueRef.number, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName };
            await stateManager.updateTaskState(taskId, state.state, {
                reason: 'Updated task title/subtitle',
                historyMetadata: { title: issueRef.title, subtitle: issueRef.subtitle }
            });
            correlatedLogger.info({ taskId, title: issueRef.title }, 'Updated task with title/subtitle in Redis');
        }
    } catch (redisError) {
        correlatedLogger.warn({ taskId, error: (redisError as Error).message }, 'Failed to update task with title/subtitle in Redis');
    }
}

/**
 * Ensure a child PR's base branch exists before creating the PR.
 *
 * Epic base branches (ProPR-managed, e.g. `187-epic-modernize-and-n7j`) can be
 * deleted after their Epic PR is closed. On a rerun the child issue still
 * carries the `base-<branch>` label, so the child PR targets a branch that no
 * longer exists and GitHub rejects it with
 * `{"field":"base","code":"invalid"}`. Recreate the missing epic base branch
 * from the repository default branch so the child PR can be created again.
 *
 * Only ProPR epic branches are auto-created — a missing user-specified base
 * (e.g. a typo'd `base-develop`) is left to fail loudly rather than silently
 * fabricating a branch.
 */
export interface EnsureEpicBaseBranchOptions {
    owner: string;
    repo: string;
    baseBranch: string;
    defaultBranch: string | undefined;
    correlatedLogger: Logger;
}

export async function ensureEpicBaseBranchExists(
    octokit: Octokit,
    options: EnsureEpicBaseBranchOptions
): Promise<void> {
    const { owner, repo, baseBranch, defaultBranch, correlatedLogger } = options;
    if (!isEpicBranch(baseBranch)) return;

    try {
        await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${baseBranch}` });
        return; // Base branch already exists.
    } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
    }

    const source = defaultBranch || 'main';
    const sourceRef = await octokit.request<{ data: { object: { sha: string } } }>('GET /repos/{owner}/{repo}/git/ref/{ref}', {
        owner, repo, ref: `heads/${source}`
    });
    const sha = sourceRef.data.object.sha;

    try {
        await octokit.request('POST /repos/{owner}/{repo}/git/refs', { owner, repo, ref: `refs/heads/${baseBranch}`, sha });
        correlatedLogger.info({ baseBranch, source, sha }, 'Recreated missing epic base branch from default branch before PR creation');
    } catch (error) {
        const err = error as Error & { status?: number };
        // Concurrent job created it first — that's fine.
        if (err.status === 422 && err.message?.includes('Reference already exists')) {
            correlatedLogger.info({ baseBranch }, 'Epic base branch already recreated by a concurrent job');
            return;
        }
        throw error;
    }
}

/**
 * ProPR's default issue pull request description, attributed to template
 * sections. Joined as-is, the pieces are the description ProPR has always written.
 */
export function buildIssuePullRequestBodyPieces(options: {
    issueRef: Pick<IssueJobData, 'number'>;
    worktreeInfo: Pick<WorktreeInfo, 'branchName'>;
    commitResult: CommitResult | null;
    claudeResult: ClaudeCodeResponse | null;
    completion: CompletionCommentParts;
}): PrBodyPiece[] {
    const { issueRef, worktreeInfo, commitResult, claudeResult, completion } = options;
    return [
        { section: 'summary', text: `## AI Implementation Summary\n\n${buildIssueReference(issueRef.number, commitResult !== null, claudeResult)}\n\n**Branch:** \`${worktreeInfo.branchName}\`\n` },
        { section: 'commits', text: `**Commits:** ${commitResult ? `✅ Changes committed (${commitResult.commitHash.substring(0, 7)})` : '❌ No changes made'}` },
        { section: null, text: '\n\n---\n\n' },
        { section: 'run', text: completion.run },
        { section: 'summary', text: completion.summary },
        { section: 'digest', text: completion.digest ?? '' },
        { section: 'run', text: completion.validation + completion.logs },
        { section: null, text: '---\n' },
        { section: 'trailer', text: completion.trailer },
        { section: null, text: '\n\n---\n\n' },
        { section: 'review_guidelines', text: "### 💡 Need changes?\n\nComment on this PR to request refinements — the AI agent monitors comments and will update the implementation based on your feedback. Keep iterating until you're satisfied!" },
    ];
}

/** Longest templated description that still fits GitHub's limit once the visual preview section is appended. */
function templateBodyLengthBudget(visualPreviewSection: string): number {
    return PR_BODY_MAX_LENGTH - (visualPreviewSection ? visualPreviewSection.length + '\n\n---\n\n'.length : 0);
}

type CreatedPullRequestResponse = { data: { number: number; html_url: string; title: string; labels?: Array<{ name?: string | null } | string> } };

/** The processing label and model label (for follow-up comments to use the same model) a new PR gets. */
function pullRequestLabelsFor(issueRef: Pick<IssueJobData, 'agentAlias' | 'modelLabel'>, prLabel: string, modelName: string): string[] {
    const modelLabel = getPullRequestModelLabel(issueRef, modelName);
    return modelLabel ? [prLabel, modelLabel] : [prLabel];
}

function withIssueUpdateSummary(body: string, count = 0): string {
    if (count <= 0) return body;
    return `${body}\n\n## Issue updates\n\nApplied ${count} maintainer update${count === 1 ? '' : 's'} received after this task was queued.`;
}

export async function createPullRequest(
    octokit: Octokit,
    issueRef: IssueJobData,
    worktreeInfo: WorktreeInfo,
    options: CreatePROptions
): Promise<PostProcessingResult> {
    const { commitResult, claudeResult, modelName, repoValidation, PR_LABEL, correlatedLogger, issueTitle, visualPreview } = options;
    const jobId = `${issueRef.repoOwner}-${issueRef.repoName}-${issueRef.number}`;

    const modelShortName = getModelShortName(modelName);
    const baseBranch = issueRef.baseBranch || repoValidation.repoData?.defaultBranch || 'main';

    const links = { repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, headSha: commitResult?.commitHash, workspacePath: worktreeInfo.worktreePath };
    const completion = await generateCompletionCommentParts(claudeResult, { number: issueRef.number, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName },
        { taskUrl: taskPageUrl(options.taskId), headSha: links.headSha, workspacePath: links.workspacePath, review: { changes: await readReviewDigestChanges(worktreeInfo.worktreePath, options.diffBase, commitResult !== null, correlatedLogger),
            config: options.review, acceptanceCriteria: extractAcceptanceCriteria(options.issueBody) } });
    await recordReviewDigest(options.taskId, completion.reviewDigest, correlatedLogger, options.stateManager);
    const visualPreviewSection = visualPreview && commitResult
        ? renderVisualPreviewSection({
            assets: [],
            toolSuggestions: visualPreview.evidence.toolSuggestions,
            disallowedTypes: visualPreview.evidence.disallowedTypes
        }, {})
        : '';
    const statusBlock = await initialPullRequestStatusBlock(`${issueRef.repoOwner}/${issueRef.repoName}`);
    const { title: prTitle, body: renderedBody } = await describePullRequest({
        pieces: buildIssuePullRequestBodyPieces({ issueRef, worktreeInfo, commitResult, claudeResult, completion }),
        defaultTitle: '[' + issueRef.number + ' by ' + modelShortName + '] ' + issueTitle,
        values: buildPrTemplateValues({
            issueNumber: issueRef.number, issueTitle, model: modelName, summary: rewriteWorkspaceLinks(claudeResult?.summary ?? '', links),
            sessionId: claudeResult?.sessionId, cost: completion.stats.cost, totalTokens: completion.stats.totalTokens,
            executionTime: completion.stats.executionTime, branch: worktreeInfo.branchName,
            repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
            commits: commitResult ? [{ sha: commitResult.commitHash, message: commitResult.commitMessage }] : [],
            filesChanged: commitResult?.filesChanged ?? claudeResult?.modifiedFiles,
            digest: completion.digest,
        }),
        loadTemplate: () => loadPullRequestTemplate({ octokit, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, baseBranch, correlationId: issueRef.correlationId }),
        maxBodyLength: templateBodyLengthBudget(visualPreviewSection) - pullRequestStatusBlockReserve(statusBlock),
        onError: message => recordPullRequestTemplateError({ stateManager: options.stateManager, taskId: options.taskId, message, correlatedLogger }),
        context: { jobId, issueNumber: issueRef.number },
    });
    const basePrBody = withIssueUpdateSummary(renderedBody, options.issueUpdateCount);
    const prBody = withPullRequestStatusBlock(appendVisualPreviewSection(basePrBody, visualPreviewSection), statusBlock);
    const createdTitle = await initialPullRequestTitle(`${issueRef.repoOwner}/${issueRef.repoName}`, prTitle);

    let prResponse: CreatedPullRequestResponse;
    try {
        prResponse = await octokit.request<CreatedPullRequestResponse>('POST /repos/{owner}/{repo}/pulls', {
            owner: issueRef.repoOwner,
            repo: issueRef.repoName,
            title: createdTitle,
            head: worktreeInfo.branchName,
            base: baseBranch,
            body: prBody,
            draft: false
        });
    } catch (prError) {
        correlatedLogger.warn({
            jobId,
            issueNumber: issueRef.number,
            branchName: worktreeInfo.branchName,
            error: (prError as Error).message
        }, 'Direct PR creation failed, checking if PR already exists...');

        return await findExistingPR({ octokit, issueRef, worktreeInfo, prError: prError as Error, correlatedLogger, PR_LABEL, modelName });
    }

    correlatedLogger.info({
        jobId,
        issueNumber: issueRef.number,
        prNumber: prResponse.data.number,
        prUrl: prResponse.data.html_url
    }, 'PR created successfully');

    // The one label call for a new PR: the processing label and the model label
    // (for follow-up comments to use the same model). Labelling sits outside the
    // creation try so nothing after it can fall back to findExistingPR and label again.
    await addPullRequestProcessingLabels(octokit, { repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, prNumber: prResponse.data.number },
        pullRequestLabelsFor(issueRef, PR_LABEL, modelName), { correlatedLogger, presentLabels: pullRequestLabelNames(prResponse.data.labels) });

    if (visualPreview && commitResult && visualPreview.evidence.assets.length > 0) {
        try {
            await publishPullRequestVisualPreviews({
                owner: issueRef.repoOwner,
                repo: issueRef.repoName,
                pullRequestNumber: prResponse.data.number,
                body: basePrBody,
                evidence: visualPreview.evidence,
                worktreePath: visualPreview.worktreePath,
                octokit
            });
            correlatedLogger.info({ prNumber: prResponse.data.number, previewCount: visualPreview.evidence.assets.length }, 'Uploaded visual previews to pull request');
        } catch (previewError) {
            correlatedLogger.warn({ prNumber: prResponse.data.number, error: (previewError as Error).message }, 'Could not upload visual previews; publishing a text-only explanation');
            try {
                await writePullRequestBody(octokit, {
                    owner: issueRef.repoOwner,
                    repo: issueRef.repoName,
                    pullNumber: prResponse.data.number,
                    body: appendVisualPreviewSection(basePrBody, renderVisualPreviewUploadFailureSection(
                        visualPreview.evidence,
                        { authenticationFailure: isVisualPreviewUploadAuthenticationError(previewError) }
                    ))
                });
            } catch (fallbackError) {
                correlatedLogger.warn({ prNumber: prResponse.data.number, error: (fallbackError as Error).message }, 'Could not publish the text-only visual preview upload explanation');
            }
        }
    }

    return {
        success: true,
        pr: {
            number: prResponse.data.number,
            url: prResponse.data.html_url,
            title: stripStatusSlot(prResponse.data.title)
        },
        updatedLabels: []
    };
}

interface FindExistingPROptions {
    octokit: Octokit;
    issueRef: IssueJobData;
    worktreeInfo: WorktreeInfo;
    prError: Error;
    correlatedLogger: Logger;
    PR_LABEL: string;
    modelName: string;
}

async function findExistingPR(options: FindExistingPROptions): Promise<PostProcessingResult> {
    const { octokit, issueRef, worktreeInfo, prError, correlatedLogger, PR_LABEL, modelName } = options;
    try {
        const existingPRs = await octokit.request<{ data: Array<{ number: number; html_url: string; title: string; base: { ref: string }; labels?: Array<{ name?: string | null } | string> }> }>('GET /repos/{owner}/{repo}/pulls', { owner: issueRef.repoOwner, repo: issueRef.repoName, head: `${issueRef.repoOwner}:${worktreeInfo.branchName}`, state: 'open' });
        if (existingPRs.data.length > 0) {
            const existingPR = existingPRs.data[0];
            correlatedLogger.info({ issueNumber: issueRef.number, prNumber: existingPR.number, prUrl: existingPR.html_url, currentBase: existingPR.base.ref }, 'Found existing PR for branch');

            const expectedBase = issueRef.baseBranch;
            if (expectedBase && existingPR.base.ref !== expectedBase) {
                correlatedLogger.info({ prNumber: existingPR.number, currentBase: existingPR.base.ref, expectedBase }, 'PR has wrong base branch, updating...');
                try {
                    await octokit.request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
                        owner: issueRef.repoOwner,
                        repo: issueRef.repoName,
                        pull_number: existingPR.number,
                        base: expectedBase
                    });
                    correlatedLogger.info({ prNumber: existingPR.number, newBase: expectedBase }, 'Updated PR base branch');
                } catch (updateError) {
                    correlatedLogger.warn({ prNumber: existingPR.number, error: (updateError as Error).message }, 'Failed to update PR base branch');
                }
            }

            // The one label call when creation found the PR already open; labels it already has are not re-sent.
            await addPullRequestProcessingLabels(octokit, { repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, prNumber: existingPR.number },
                pullRequestLabelsFor(issueRef, PR_LABEL, modelName), { correlatedLogger, presentLabels: pullRequestLabelNames(existingPR.labels) });

            return { success: true, pr: { number: existingPR.number, url: existingPR.html_url, title: stripStatusSlot(existingPR.title) }, updatedLabels: [] };
        }
        throw prError;
    } catch { throw prError; }
}

interface FinalResultResults {
    worktreeInfo: WorktreeInfo | undefined;
    claudeResult: ClaudeCodeResponse | null;
    postProcessingResult: PostProcessingResult | null;
    commitResult: CommitResult | null;
}

function determineResultStatus(claudeResult: ClaudeCodeResponse | null, postProcessingResult: PostProcessingResult | null, commitResult: CommitResult | null): string {
    if (!claudeResult?.success) return 'claude_processing_failed';
    if (postProcessingResult?.pr) return 'complete_with_pr';
    if (postProcessingResult?.blocked) return 'blocked';
    // Committed work, or a failed publication step, without a pull request is not "no changes".
    if (commitResult || postProcessingResult?.failedStep) return 'publication_failed';
    return 'claude_success_no_changes';
}

function buildClaudeResultSection(claudeResult: ClaudeCodeResponse | null): { success: boolean } {
    return {
        success: claudeResult?.success ?? false,
        executionTime: claudeResult?.executionTime ?? 0,
        modifiedFiles: claudeResult?.modifiedFiles ?? [],
        conversationLog: claudeResult?.conversationLog ?? [],
        error: claudeResult?.error ?? null,
        sessionId: claudeResult?.sessionId ?? null,
        conversationId: claudeResult?.conversationId ?? null,
        model: claudeResult?.model ?? null,
        tokenUsage: claudeResult?.tokenUsage ?? null
    } as { success: boolean };
}

function buildPostProcessingSection(postProcessingResult: PostProcessingResult | null): { success: boolean; pr: PostProcessingResult['pr']; updatedLabels: string[] } {
    return {
        success: postProcessingResult?.success ?? false,
        pr: postProcessingResult?.pr ?? null,
        updatedLabels: postProcessingResult?.updatedLabels ?? []
    };
}

export function buildFinalResult(issueRef: IssueJobData, localRepoPath: string, results: FinalResultResults): JobResult {
    const { worktreeInfo, claudeResult, postProcessingResult, commitResult } = results;
    const legacyStatus = determineResultStatus(claudeResult, postProcessingResult, commitResult);
    const pr = postProcessingResult?.pr;
    const durable = issueRef.durableDispatchId !== undefined;
    const status = durable && pr && legacyStatus === 'claude_processing_failed' ? 'partial_with_pr' : legacyStatus;
    // The PR number and no-change opt-in survive loss of a best-effort projection
    // write. Keep legacy JobResults byte-for-byte unchanged.
    const reason = status === 'claude_success_no_changes' && postProcessingResult?.noChangeAutoMerge !== undefined
        ? (postProcessingResult.noChangeAutoMerge ? 'no_change_auto_merge' : 'no_change_completed')
        : pr && ['complete_with_pr', 'partial_with_pr'].includes(status) ? `${status}:${pr.number}` : undefined;
    return {
        status,
        ...(durable && reason ? { reason } : {}),
        issueNumber: issueRef.number,
        repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
        gitSetup: { localRepoPath, worktreeCreated: !!worktreeInfo, branchName: worktreeInfo?.branchName },
        claudeResult: buildClaudeResultSection(claudeResult),
        postProcessing: buildPostProcessingSection(postProcessingResult)
    };
}
