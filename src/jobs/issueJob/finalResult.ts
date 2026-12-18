import type { ClaudeCodeResponse, CommitResult, IssueJobData, JobResult, WorktreeInfo } from '@propr/core';
import type { PostProcessingResult } from '../issueJobHelpers.js';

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
