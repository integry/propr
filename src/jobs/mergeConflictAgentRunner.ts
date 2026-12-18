import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import {
    AgentRegistry,
    TaskStates,
    createLogFiles,
    db,
    getAuthenticatedOctokit,
    performConflictResolution,
    recordLLMMetrics,
} from '@propr/core';
import type { ClaudeCodeResponse, ConflictResolverContext, DotMergeSnapshot, JobResult, ManualDotMergeSelection, MergeBaseIntoBranchOptions, WorkerStateManager, WorktreeInfo } from '@propr/core';
import { createContainerIdCallbackForPR, createSessionIdCallbackForPR } from './prCommentJobHelpers.js';
import type { PullRequestPublication } from './prPublication.js';
import { DotMergePublicationRefusedError } from './dotMergePublicationError.js';
import { recordPushSalvageEvent } from './pushSalvageTimeline.js';
import { AI_COMMIT_AUTHOR } from './commitAuthor.js';
import { agentResultToClaudeResponse, toClaudeResult } from './prCommentJobUtils.js';
import {
    buildConflictResolutionPrompt,
    getAgentFailureDetail,
    buildMergeConflictComment,
    buildMergeConflictCommitMessage,
} from './mergeConflictHelpers.js';
import { resolveDefaultAgentAndModel, resolveDefaultAgentSelection } from './prCommentAgentUtils.js';
import type { GitHubToken } from './githubTypes.js';
import { buildMergeNotificationRecap } from './notificationRecap.js';

const MAX_CONFLICT_MARKER_SCAN_BYTES = 1024 * 1024;
async function buildMergeCompletionHistoryMetadata(options: {
    stateManager: WorkerStateManager;
    taskId: string;
    pullRequestNumber: number;
    baseBranch: string;
    headBranch: string;
    model: string;
    commitHash: string;
    conflictedFiles?: readonly string[];
    summary?: unknown;
    correlatedLogger: Logger;
}): Promise<Record<string, unknown>> {
    let previousHistoryMetadata: Record<string, unknown> = {};

    try {
        const state = await options.stateManager.getTaskState(options.taskId);
        previousHistoryMetadata = [...(state?.history || [])]
            .reverse()
            .find(entry => entry.metadata && Object.keys(entry.metadata).length > 0)
            ?.metadata || {};
        const issueRef = state?.issueRef as { title?: unknown; subtitle?: unknown; issueNumber?: unknown } | undefined;
        previousHistoryMetadata = {
            ...previousHistoryMetadata,
            ...(typeof issueRef?.title === 'string' && { title: issueRef.title }),
            ...(typeof issueRef?.subtitle === 'string' && { subtitle: issueRef.subtitle }),
            ...(typeof issueRef?.issueNumber === 'number' && { issueNumber: issueRef.issueNumber }),
        };
    } catch (stateError) {
        options.correlatedLogger.warn({ taskId: options.taskId, error: (stateError as Error).message }, 'Failed to load merge task metadata for completion history');
    }

    return {
        ...previousHistoryMetadata,
        commandMode: 'merge',
        pullRequestNumber: options.pullRequestNumber,
        baseBranch: options.baseBranch,
        headBranch: options.headBranch,
        model: options.model,
        commitHash: options.commitHash,
        notificationRecap: buildMergeNotificationRecap({
            baseBranch: options.baseBranch,
            headBranch: options.headBranch,
            conflictedFiles: options.conflictedFiles,
            summary: options.summary,
        }),
    };
}

async function verifyNoConflictMarkers(worktreeInfo: WorktreeInfo, pullRequestNumber: number, correlatedLogger: Logger): Promise<void> {
    const { execFileSync } = await import('child_process');
    const { readFileSync, statSync } = await import('fs');
    const { join } = await import('path');

    try {
        const trackedAndUntracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
            cwd: worktreeInfo.worktreePath, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024,
        });
        const filePaths = new Set(trackedAndUntracked.split('\0').filter(Boolean));
        const markerLines: string[] = [];

        for (const filePath of filePaths) {
            const absolutePath = join(worktreeInfo.worktreePath, filePath);
            try {
                const stats = statSync(absolutePath);
                if (!stats.isFile() || stats.size > MAX_CONFLICT_MARKER_SCAN_BYTES) continue;
                const buffer = readFileSync(absolutePath);
                if (buffer.includes(0)) continue;
                const lines = buffer.toString('utf8').split(/\r?\n/);
                lines.forEach((line, index) => {
                    if (/^(<<<<<<<|=======|>>>>>>>)($|\s)/.test(line)) {
                        markerLines.push(`${filePath}:${index + 1}:${line}`);
                    }
                });
            } catch {
                // Ignore files that disappear or cannot be decoded while scanning.
            }
        }

        if (markerLines.length > 0) {
            correlatedLogger.error({
                pullRequestNumber,
                remainingMarkers: markerLines.length,
                firstFewMarkers: markerLines.slice(0, 5)
            }, 'Conflict markers still present after agent execution');
            throw new Error(`Agent failed to resolve all merge conflicts. ${markerLines.length} conflict marker(s) still present in files.`);
        }
    } catch (grepError) {
        if ((grepError as { status?: number }).status === 1) return;
        if ((grepError as Error).message?.includes('Agent failed to resolve')) throw grepError;
        correlatedLogger.warn({ error: (grepError as Error).message }, 'Failed to verify conflict markers, continuing');
    }
}

export interface AgentConflictResolverOptions {
    worktreeInfo: WorktreeInfo;
    dotSameRepository?: boolean;
    manualDotSelection?: ManualDotMergeSelection;
    verifyManualDotRoute?: () => Promise<void>;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    /** Branch merged into the head (the PR base, or the head's own remote when the remote advanced). */
    baseBranch: string;
    headBranch: string;
    /** From the live PR target; absent for remote head integration or unknown provenance. */
    expectedTargetBaseSha?: string;
    githubToken: string;
    stateManager: WorkerStateManager;
    taskId: string;
    correlationId: string;
    correlatedLogger: Logger;
    redisClient: Redis;
}

async function selectDefaultMergeAgent(correlatedLogger: Logger) {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, correlatedLogger);
    const agent = registry.getAgentByAlias(resolvedAlias);
    if (!agent) throw new Error(`Agent not found for alias: ${resolvedAlias}`);
    return { agent, resolvedAlias, resolvedModel };
}

/** Clean Git merges need only the publication policy, not an agent resolver. */
export async function defaultMergeAgentIsDot(correlatedLogger: Logger): Promise<boolean> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const selection = await resolveDefaultAgentSelection(registry, correlatedLogger);
    return selection?.agent.config.type === 'dot';
}

/**
 * The default agent as a conflict resolver: it edits the conflicted files in
 * place and verifies no markers remain. performConflictResolution owns the
 * merge, the merge commit and the push.
 */
export async function createAgentConflictResolver(options: AgentConflictResolverOptions): Promise<{
    resolveConflicts: (context: ConflictResolverContext) => Promise<ClaudeCodeResponse>;
    prepareConflicts: (context: ConflictResolverContext) => void;
    dot: boolean;
    resolvedModel: string;
}> {
    const { worktreeInfo, pullRequestNumber, repoOwner, repoName, baseBranch, headBranch, githubToken,
        stateManager, taskId, correlationId, correlatedLogger, redisClient } = options;
    const { manualDotSelection } = options;
    const { agent, resolvedAlias, resolvedModel } = manualDotSelection
        ? { agent: manualDotSelection.agent, resolvedAlias: manualDotSelection.route.agentAlias, resolvedModel: manualDotSelection.route.model }
        : await selectDefaultMergeAgent(correlatedLogger);

    const dot = agent.config.type === 'dot';
    if (dot && !options.dotSameRepository) throw new DotMergePublicationRefusedError();
    const snapshotTools = dot ? await import('@propr/core') : undefined;
    let snapshot: DotMergeSnapshot | undefined;
    const prepareConflicts = (context: ConflictResolverContext) => {
        if (snapshotTools && context.conflictedFiles.length > 0) snapshot = snapshotTools.captureDotMergeSnapshot(context);
    };

    const resolveConflicts = async ({ conflictedFiles, worktreePath, baseCommit }: ConflictResolverContext): Promise<ClaudeCodeResponse> => {
        if (dot && !snapshot) throw new Error('Dot requires text conflicts from a ProPR merge snapshot; use a local agent for clean-merge verification.');
        const resolvedPath = dot ? worktreePath : worktreeInfo.worktreePath;
        const dotMergeCarrier = snapshot && snapshotTools ? snapshotTools.bindDotMergeCarrier(resolvedPath, snapshot) : undefined;
        const verificationBaseSha = baseCommit === options.expectedTargetBaseSha ? baseCommit : undefined;
        const prompt = dot ? '' : buildConflictResolutionPrompt({
            pullRequestNumber, baseBranch, headBranch, conflictedFiles, worktreeInfo, repoOwner, repoName, verificationBaseSha,
        });
        correlatedLogger.info({
            agentAlias: resolvedAlias, agentType: agent.config.type, model: resolvedModel, pullRequestNumber, conflictedFiles,
        }, 'Executing merge conflict resolution with agent');

        await options.verifyManualDotRoute?.();
        const agentResult = await agent.executeTask({
            worktreePath: resolvedPath,
            issueRef: { number: pullRequestNumber, repoOwner, repoName },
            prompt,
            model: resolvedModel,
            githubToken: dot ? '' : githubToken,
            ...(dotMergeCarrier ? { dotMergeCarrier } : {}),
            branchName: headBranch,
            onSessionId: createSessionIdCallbackForPR(taskId, { pullRequestNumber, repoOwner, repoName }, { llm: resolvedModel, agentType: agent.config.type, stateManager, correlatedLogger, redisClient }),
            onContainerId: createContainerIdCallbackForPR(taskId, stateManager),
            taskId,
            prNumber: pullRequestNumber,
        });

        const claudeResult: ClaudeCodeResponse = agentResultToClaudeResponse(agentResult);
        await recordLLMMetrics(toClaudeResult(claudeResult), { number: pullRequestNumber, repoOwner, repoName }, { jobType: 'merge_conflict', correlationId, taskId, reasoningLevel: claudeResult.reasoningLevel });
        await createLogFiles(claudeResult as unknown, { number: pullRequestNumber, repoOwner, repoName });
        await stateManager.updateTaskState(taskId, TaskStates.CLAUDE_EXECUTION, {
            reason: `${agent.config.type} agent execution completed for merge conflict resolution`,
            claudeResult: { success: claudeResult.success, sessionId: claudeResult.sessionId, conversationId: claudeResult.conversationId, executionTime: claudeResult.executionTime },
            historyMetadata: { sessionId: claudeResult.sessionId, conversationId: claudeResult.conversationId, model: claudeResult.model },
        });
        if (!claudeResult.success) {
            throw new Error(`Agent execution failed during conflict resolution: ${getAgentFailureDetail(claudeResult)}`);
        }
        // Markers anywhere in the tree, not only in the files git reported.
        await verifyNoConflictMarkers({ ...worktreeInfo, worktreePath: resolvedPath }, pullRequestNumber, correlatedLogger);
        return claudeResult;
    };

    return { resolveConflicts, prepareConflicts, dot, resolvedModel };
}

export async function handleMergeWithAgent(options: {
    /** Where the base branch is fetched from (the base repository for fork heads). */
    mergeOptions: MergeBaseIntoBranchOptions;
    /** A manual Dot command uses its verified account and PR pins, never the instance default. */
    manualDot?: { selection: ManualDotMergeSelection; verifyRoute: () => Promise<void> };
    /** Runs after the local merge and before the agent. */
    onMerged?: (context: ConflictResolverContext, dot: boolean) => Promise<void>;
    worktreeInfo: WorktreeInfo;
    /** Owns the mutable destination and adopts an unpushable fork into a continuation. */
    publication: PullRequestPublication;
    baseBranch: string;
    expectedTargetBaseSha?: string;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    githubToken: GitHubToken;
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    startingCommentId: number;
    stateManager: WorkerStateManager;
    taskId: string;
    correlationId: string;
    correlatedLogger: Logger;
    redisClient: Redis;
}): Promise<JobResult> {
    const { mergeOptions, onMerged, worktreeInfo, publication, baseBranch, pullRequestNumber,
        repoOwner, repoName, githubToken, octokit, startingCommentId,
        stateManager, taskId, correlationId, correlatedLogger, redisClient } = options;
    const branchName = publication.target.branchName;

    const { selection: manualDotSelection, verifyRoute: verifyManualDotRoute } = options.manualDot ?? {};
    const { resolveConflicts, prepareConflicts, dot, resolvedModel } = await createAgentConflictResolver({
        worktreeInfo, dotSameRepository: publication.isOriginalSameRepository, pullRequestNumber, repoOwner, repoName, baseBranch, headBranch: branchName,
        githubToken: githubToken.token, expectedTargetBaseSha: options.expectedTargetBaseSha, manualDotSelection,
        verifyManualDotRoute,
        stateManager, taskId, correlationId, correlatedLogger, redisClient,
    });

    const expectedHeadSha = dot ? publication.originalHeadSha : undefined;
    if (options.manualDot && (!expectedHeadSha || !options.expectedTargetBaseSha)) {
        throw new Error('Dot /merge requires pinned pull request head and base commits.');
    }
    const outcome = await performConflictResolution<ClaudeCodeResponse>({
        worktreePath: worktreeInfo.worktreePath,
        expectedHeadSha,
        baseBranch,
        branchName,
        merge: mergeOptions,
        // /merge semantics: an agent verifies clean merges too.
        resolveCleanMerges: true,
        onMerged: async context => {
            if (options.manualDot && context.baseCommit !== options.expectedTargetBaseSha) {
                throw new Error('The pull request base moved before Dot could resolve the merge; request /merge again.');
            }
            if (dot) prepareConflicts(context);
            await onMerged?.(context, dot);
        },
        resolveConflicts,
        author: AI_COMMIT_AUTHOR,
        commitMessage: ({ conflictedFiles, wasCleanMerge, resolverResult }) => buildMergeConflictCommitMessage({
            baseBranch, headBranch: branchName, pullRequestNumber, conflictedFiles,
            model: resolverResult?.model || resolvedModel, wasCleanMerge,
        }),
        // A final fork rejection can be stricter than the dry-run preflight (for example,
        // when this merge introduces workflow commits). Preserve this exact HEAD and adopt
        // it into a ProPR-owned continuation rather than rerunning conflict resolution.
        push: ({ worktreePath, headSha }) => expectedHeadSha
            ? publication.pushPinnedDotMerge(worktreePath, expectedHeadSha, headSha, verifyManualDotRoute)
            : publication.push(worktreePath, undefined, {
                // Rebasing replays individual commits and can drop the merge commit.
                rebaseOnNonFastForward: false,
                salvage: { taskId, onEvent: recordPushSalvageEvent(stateManager, taskId, correlatedLogger) },
            }),
    });

    if (outcome.status === 'unresolved') {
        throw new Error(`Agent failed to resolve all merge conflicts. ${outcome.remainingMarkers.length} conflict marker(s) still present in files.`);
    }
    if (outcome.status === 'head_moved') {
        throw new Error(`Pull request head moved from ${outcome.expectedHeadSha} to ${outcome.previousHeadSha} before the merge`);
    }
    const claudeResult = 'resolverResult' in outcome ? outcome.resolverResult : undefined;
    if (!claudeResult) throw new Error('Merge conflict resolution finished without running the agent');
    const conflictedFiles = outcome.conflictedFiles.length > 0 ? outcome.conflictedFiles : undefined;
    const wasCleanMerge = !conflictedFiles;
    const publishedCommitHash = outcome.headSha;
    const publishedBranchName = publication.target.branchName;
    const taskUrl = `${process.env.WEB_UI_URL || process.env.FRONTEND_URL || 'https://gitfix.dev'}/tasks/${encodeURIComponent(taskId)}`;
    let comment = buildMergeConflictComment({
        wasCleanMerge,
        commitHash: publishedCommitHash, baseBranch, headBranch: publishedBranchName, conflictedFiles,
        workspaceLinks: { ...publication.target, headSha: publishedCommitHash, workspacePath: options.worktreeInfo.worktreePath },
        resolutionSummary: claudeResult.summary, model: claudeResult.model || resolvedModel,
        executionTimeMs: claudeResult.executionTime, taskUrl,
    });
    if (publication.status) comment += `\n\n${publication.status}`;

    await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
        owner: repoOwner, repo: repoName, comment_id: startingCommentId, body: comment,
    });
    await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
        reason: 'Merge conflict resolution completed successfully', commitHash: publishedCommitHash,
        historyMetadata: await buildMergeCompletionHistoryMetadata({
            stateManager, taskId, pullRequestNumber, baseBranch, headBranch: publishedBranchName,
            model: claudeResult.model || resolvedModel, commitHash: publishedCommitHash,
            conflictedFiles, summary: claudeResult.summary, correlatedLogger,
        }),
    });
    try {
        await db('tasks').where({ task_id: taskId }).update({ commit_hash: publishedCommitHash });
    } catch (dbError) {
        correlatedLogger.warn({ taskId, error: (dbError as Error).message }, 'Failed to save commit hash to database');
    }

    correlatedLogger.info({
        pullRequestNumber, commitHash: publishedCommitHash, baseBranch, conflictedFiles, model: claudeResult.model || resolvedModel,
    }, 'Merge conflict resolution completed successfully');
    return {
        status: 'complete',
        commit: publishedCommitHash,
        pullRequestNumber,
        mergeType: conflictedFiles && conflictedFiles.length > 0 ? 'conflict_resolved' : 'clean',
        claudeResult: { success: claudeResult.success },
    };
}
