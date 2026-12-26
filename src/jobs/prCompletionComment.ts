import { instructionReportSection, stripInstructionReports } from './ultrafixInstructionReport.js';
import type { ClaudeCodeResponse } from '@propr/core';
import type { UnprocessedComment } from '@propr/core';
import {
    type ReviewFeedbackSelection,
    type WorkspaceLinkContext,
    rewriteWorkspaceLinks,
    describeReviewFeedbackSelection,
    formatGitHubActor,
    githubTaskNavigation,
    isEmptyReviewFeedbackSelection,
} from '@propr/shared';
import { buildMetricsSection } from './prCommentJobUtils.js';
import { buildAttributionLine, buildSlashCommandsBlock, type PluginCommandHelpRow } from '../shared/slashCommandsBlock.js';
import { buildAcceptedRequestMarkers, buildDeclinedFindingMarkers, buildWorkEvidenceMarker, filterRealComments } from '../shared/workEvidenceMarker.js';
import { buildDeclinedFindingsSection, buildReviewFeedbackOutcomeLine, buildUnresolvedDeclinesSection, type DeclinedFinding, type UnresolvedDecline } from './reviewFindingDeclines.js';
import { describeUncommittedFiles, quoteBlockerExplanation } from './blockedRunText.js';
import { describeAgentTermination, resolveAgentTerminationReason, sanitizeAgentReport, redactSecrets, VISUAL_PREVIEW_DIRECTORY, redactVisualPreviewPaths } from '@propr/core';
import { committedFilesList, isUnfinishedRun, stripDeclinedFindingLines, stripProprAgentTrailer, unfinishedRunWarning } from '@propr/shared';

/** Build the processing comment IDs suffix, or empty string if no real comments */
function buildCommentIdsSuffix(comments: UnprocessedComment[]): string {
    const real = filterRealComments(comments);
    if (real.length === 0) return '';
    return `_Processing comment ID${real.length > 1 ? 's' : ''}: ${real.map(c => String(c.id) + '✓').join(', ')}_`;
}

/**
 * Comment IDs suffix plus the completed work-evidence marker shared by both
 * completion branches. A fully completed run also binds the accepted comment
 * bodies, which is what lets a later review treat them as completed requests;
 * a partial run keeps its completed marker but binds nothing.
 */
function buildCompletionFooter(comments: UnprocessedComment[], options: { partial: boolean; declined?: readonly DeclinedFinding[] }): string {
    const real = filterRealComments(comments);
    const completedEvidence = buildWorkEvidenceMarker('completed', real.map(comment => comment.id));
    // One marker per declined finding, bound to this comment beside the work evidence.
    const declinedMarkers = buildDeclinedFindingMarkers(options.declined ?? []);
    const declinedSuffix = declinedMarkers ? `\n${declinedMarkers}` : '';
    if (!completedEvidence) return `${buildCommentIdsSuffix(comments)}${declinedSuffix}`;
    const acceptedRequests = options.partial ? '' : buildAcceptedRequestMarkers(real);
    return `${buildCommentIdsSuffix(comments)}\n${completedEvidence}${acceptedRequests ? `\n${acceptedRequests}` : ''}${declinedSuffix}`;
}

export interface CommentContext {
    instructions?: string;
    changesSummary: string;
    commitMessage: string;
    llm: string | null | undefined;
    authorsText: string;
    undoContext?: UndoLinkContext;
    taskUrl?: string;
    consumedReviewCommentIds?: number[];
    /** Review records this /fix run acted on; absent for non-fix workflows. */
    addressedFeedback?: ReviewFeedbackSelection;
    /** Selected findings the agent declined, already validated against the selection. */
    declinedFindings?: DeclinedFinding[];
    /** Selected findings declined without an explanation: refused declines, left unresolved. */
    unresolvedDeclines?: UnresolvedDecline[];
    visualPreviewSection?: string;
    /** Rendered review digest of the follow-up commit; empty or absent without a diff. */
    reviewDigestSection?: string;
    /** Commands enabled plugins offer in this repository, listed in the slash command help. */
    pluginCommands?: readonly PluginCommandHelpRow[];
    workspaceLinks?: WorkspaceLinkContext;
}

export interface UndoLinkContext {
    repoOwner: string;
    repoName: string;
    prNumber: number;
    branchName: string;
    instructionCommentId: number;
}

interface CommitResult {
    commitHash: string;
}

interface ConversationTextBlock {
    type?: string;
    text?: string;
}

interface ConversationMessage {
    type?: string;
    message?: {
        content?: ConversationTextBlock[];
    };
}

function buildUndoLink(undoContext: UndoLinkContext, commitHash: string): string {
    const webUiUrl = process.env.WEB_UI_URL || process.env.FRONTEND_URL || 'https://gitfix.dev';
    const { repoOwner, repoName, prNumber, branchName, instructionCommentId } = undoContext;

    const params = new URLSearchParams({
        repo: repoName,
        owner: repoOwner,
        pr: String(prNumber),
        commit: commitHash,
        commentId: String(instructionCommentId),
        branch: branchName
    });

    return `${webUiUrl}/revert?${params.toString()}`;
}

function isDryCodeSummary(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    const lines = trimmed.split('\n').map(line => line.trim()).filter(Boolean);
    if (lines.some(line => /^[\w./-]+:$/.test(line))) return true;
    if (lines.some(line => /^output:$/i.test(line))) return true;
    if (lines.length <= 4 && lines.some(line => /^[\w./-]+:\d+/.test(line))) return true;
    if (lines.length <= 3 && lines.some(line => /^(print|return|const|let|var|if|def|class)\b/.test(line))) return true;
    return false;
}

function isSummaryEntry(text: string): boolean {
    const lower = text.trim().toLowerCase();
    return lower.includes('summary of changes')
        || lower.includes('implementation summary')
        || lower.startsWith('summary:')
        || lower.startsWith('the change is complete')
        || lower.startsWith('implementation complete')
        || lower.startsWith('completed ');
}

function textFromConversationMessage(message: ConversationMessage): string | null {
    if (message.type !== 'assistant' || !Array.isArray(message.message?.content)) return null;
    const text = message.message.content
        .filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text!.trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();
    return text || null;
}

function getLatestUsefulConversationSummary(claudeResult: ClaudeCodeResponse): string | null {
    const conversationLog = (claudeResult.conversationLog || []) as ConversationMessage[];
    const assistantTexts = conversationLog
        .map(textFromConversationMessage)
        .filter((text): text is string => Boolean(text));

    for (let index = assistantTexts.length - 1; index >= 0; index--) {
        if (!isSummaryEntry(assistantTexts[index])) continue;
        const summaryThread = assistantTexts
            .slice(index)
            .filter(text => !isDryCodeSummary(text) || isSummaryEntry(text))
            .join('\n\n')
            .trim();
        if (summaryThread) return summaryThread;
    }

    for (const text of [...assistantTexts].reverse()) {
        if (!isDryCodeSummary(text)) return text;
    }
    return null;
}

function getCompletionSummary(claudeResult: ClaudeCodeResponse, commitMessage: string, changesSummary: string): string {
    // The summary-selection call already decided; the comment shows its choice so it agrees with the commit.
    if (claudeResult.summarySelection && claudeResult.summary) return claudeResult.summary;
    const commitBody = stripProprAgentTrailer(commitMessage.split('\n\n').slice(1).join('\n\n')).trim();
    const primarySummary = (claudeResult.summary || claudeResult.finalResult?.result || changesSummary || '').trim();
    const conversationSummary = getLatestUsefulConversationSummary(claudeResult);

    if (conversationSummary && (isDryCodeSummary(primarySummary) || isSummaryEntry(conversationSummary))) return conversationSummary;
    if (primarySummary && !isDryCodeSummary(primarySummary)) return primarySummary;

    return conversationSummary
        || primarySummary
        || commitBody
        || changesSummary;
}

/**
 * The `/fix` scope line for a completion comment. Rendered as its own line
 * rather than folded into the agent's prose, so it stays greppable and keeps
 * blocking findings visually separate from the optional suggestions a reader
 * must not mistake for required work.
 */
function buildAddressedFeedbackLine(addressed: ReviewFeedbackSelection | undefined): string {
    if (!addressed || isEmptyReviewFeedbackSelection(addressed)) return '';
    return `> Addressed ${describeReviewFeedbackSelection(addressed)}\n\n`;
}

/** The scope line; it names declined and unresolved findings separately only when there are any. */
function buildOutcomeLine(addressed: ReviewFeedbackSelection | undefined, declined: readonly DeclinedFinding[], unresolved: readonly UnresolvedDecline[]): string {
    return declined.length > 0 || unresolved.length > 0
        ? buildReviewFeedbackOutcomeLine(addressed, declined, unresolved)
        : buildAddressedFeedbackLine(addressed);
}

/** The follow-up commit's review digest, then what a partial run left undone. */
function buildDigestAndRemainingWork(reviewDigestSection: string | undefined, partial: boolean): string {
    const remaining = partial
        ? '## Remaining Work\n\nThe agent stopped before validating every request. Review this partial commit against the follow-up instructions and complete any unaddressed implementation, tests, or documentation.\n\n'
        : '';
    return `${reviewDigestSection ?? ''}${remaining}`;
}

function buildRepositoryValidationSection(report: string | undefined, extensionNotice?: string): string {
    return (extensionNotice ? `${extensionNotice}\n\n` : '') + (report ? `${redactSecrets(report)}\n\n` : '');
}

function cleanCompletionReport(text: string): string {
    return sanitizeAgentReport(redactVisualPreviewPaths(stripDeclinedFindingLines(text))
        .replace(/^(PR|Comment by|Model):.*/gm, '')
        .split('\n')
        .filter(line => !line.replaceAll('\\', '/').includes(`${VISUAL_PREVIEW_DIRECTORY}/`))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim());
}

/**
 * The analysis a no-change completion reports, cleaned exactly as its comment
 * renders it. Persisted at the agent-exit checkpoint so restart recovery can
 * deliver the same answer when the worker dies before the completion comment.
 */
export function noChangeAnalysisSummary(claudeResult: Pick<ClaudeCodeResponse, 'summary' | 'finalResult'>): string {
    return cleanCompletionReport(sanitizeAgentReport(claudeResult.summary || claudeResult.finalResult?.result || ''));
}

interface RunOutcome {
    terminationReason: ReturnType<typeof resolveAgentTerminationReason>;
    /** Stopped by a termination (timeout, max turns, …) with work to publish. */
    partial: boolean;
    /** Exited while its last message said it was still working or waiting. */
    unfinished: boolean;
    unfinishedWarning: string;
    /** The same warning for a run that committed nothing. */
    noChangeWarning: string;
    /** Partial or unfinished: the comment must not read as a clean success. */
    unconfirmed: boolean;
}

function describeRunOutcome(claudeResult: ClaudeCodeResponse): RunOutcome {
    const terminationReason = resolveAgentTerminationReason(claudeResult);
    const partial = !claudeResult.success && terminationReason !== undefined;
    const unfinished = !partial && claudeResult.success && isUnfinishedRun(claudeResult);
    const reason = redactSecrets(claudeResult.unfinishedReason ?? '');
    const unfinishedWarning = unfinished ? unfinishedRunWarning(reason) : '';
    const noChangeWarning = unfinished ? unfinishedRunWarning(reason, { committed: false }) : '';
    return { terminationReason, partial, unfinished, unfinishedWarning, noChangeWarning, unconfirmed: partial || unfinished };
}

/** An unfinished run committed nothing; it does not establish that nothing was needed. */
function buildNoChangeStatement(unfinished: boolean, visualPreviewSection: string | undefined): string {
    const line = unfinished
        ? 'No code changes were committed.'
        : 'No code changes were necessary based on the current state of the branch.';
    return visualPreviewSection
        ? `${line} Visual preview results are included below.\n\n${visualPreviewSection}\n\n`
        : `${line}\n\n`;
}

function buildCommittedHeadline(shortHash: string, outcome: Pick<RunOutcome, 'terminationReason' | 'partial' | 'unfinishedWarning'>): string {
    if (outcome.partial) {
        return `⚠️ **Applied partial follow-up changes** in commit ${shortHash}\n\n> [!WARNING]\n> **This work may be incomplete.** ${describeAgentTermination(outcome.terminationReason!)} The available changes were committed instead of discarded.\n\n`;
    }
    if (outcome.unfinishedWarning) return `⚠️ **Committed follow-up changes** in commit ${shortHash}\n\n${outcome.unfinishedWarning}`;
    return `✅ **Applied the requested follow-up changes** in commit ${shortHash}\n\n`;
}

function buildCommittedFilesSection(files: readonly string[]): string {
    const list = committedFilesList(files);
    return list ? `## Committed Changes\n\n${list}\n\n` : '';
}

function instructionCoverage(instructions: string | undefined, result: ClaudeCodeResponse, summary: string, unconfirmed: boolean): string {
    if (!instructions) return '';
    const report = sanitizeAgentReport(redactSecrets(result.finalResult?.result || result.summary || summary));
    return instructionReportSection(instructions, report, unconfirmed);
}

export async function buildCompletionComment(
    commitResult: CommitResult | null,
    unprocessedComments: UnprocessedComment[],
    commentContext: CommentContext,
    claudeResult: ClaudeCodeResponse
): Promise<string> {
    const { changesSummary, commitMessage, llm, authorsText, undoContext, taskUrl, consumedReviewCommentIds, addressedFeedback, visualPreviewSection } = commentContext;
    const navigation = githubTaskNavigation(taskUrl, 'View Task Execution');
    const declined = commentContext.declinedFindings ?? [];
    const unresolved = commentContext.unresolvedDeclines ?? [];
    const addressedLine = buildOutcomeLine(addressedFeedback, declined, unresolved);
    const declinedSection = buildDeclinedFindingsSection(declined, redactSecrets) + buildUnresolvedDeclinesSection(unresolved);
    const { terminationReason, partial, unfinished, unfinishedWarning, noChangeWarning, unconfirmed } = describeRunOutcome(claudeResult);

    const { instructions } = commentContext;
    const coverage = instructionCoverage(instructions, claudeResult, changesSummary, unconfirmed);
    const cleanBody = (text: string) => rewriteWorkspaceLinks(cleanCompletionReport(instructions ? stripInstructionReports(text) : text), commentContext.workspaceLinks);

    if (commitResult) {
        let prCommentBody = buildCommittedHeadline(commitResult.commitHash.substring(0, 7), { terminationReason, partial, unfinishedWarning });

        if (unprocessedComments.length > 1) {
            prCommentBody += `Processed ${unprocessedComments.length} comments:\n`;
            unprocessedComments.forEach((comment, index) => {
                prCommentBody += `- Comment ${index + 1} by ${formatGitHubActor(comment.author)} (ID: ${String(comment.id)}✓)\n`;
            });
            prCommentBody += '\n';
        }

        if (consumedReviewCommentIds && consumedReviewCommentIds.length > 0) {
            prCommentBody += `> Addressed ${consumedReviewCommentIds.length} AI review comment${consumedReviewCommentIds.length > 1 ? 's' : ''} (IDs: ${consumedReviewCommentIds.join(', ')})\n\n`;
        }
        prCommentBody += addressedLine;

        const contentToShow = getCompletionSummary(claudeResult, commitMessage, changesSummary);
        if (contentToShow) {
            prCommentBody += `${unconfirmed ? '## Last Agent Update' : '## Summary of Changes'}\n\n${cleanBody(contentToShow)}\n\n`;
        } else if (partial && claudeResult.modifiedFiles.length > 0) {
            prCommentBody += `## Work Completed Before Interruption\n\n${claudeResult.modifiedFiles.slice(0, 20).map(file => `- \`${file}\``).join('\n')}\n\n`;
        }
        prCommentBody += coverage + declinedSection;
        prCommentBody += unfinished ? buildCommittedFilesSection(claudeResult.modifiedFiles) : '';

        prCommentBody += buildDigestAndRemainingWork(rewriteWorkspaceLinks(commentContext.reviewDigestSection ?? '', commentContext.workspaceLinks), partial);

        if (visualPreviewSection) {
            prCommentBody += `${visualPreviewSection}\n\n`;
        }

        prCommentBody += buildRepositoryValidationSection(claudeResult.repositoryValidation, claudeResult.extensionNotice);
        prCommentBody += await buildMetricsSection(claudeResult, llm, authorsText, false);

        if (undoContext) {
            const undoLink = buildUndoLink(undoContext, commitResult.commitHash);
            prCommentBody += `\n\n[Undo Changes](${undoLink})`;
            if (navigation) prCommentBody += ` • ${navigation.text}\n\n${navigation.badge}`;
        } else if (navigation) {
            prCommentBody += `\n\n${navigation.text}\n\n${navigation.badge}`;
        }

        prCommentBody += `\n\n---\n`;
        prCommentBody += buildSlashCommandsBlock(commentContext.pluginCommands);
        prCommentBody += `${buildAttributionLine()}\n`;
        prCommentBody += buildCompletionFooter(unprocessedComments, { partial: unconfirmed, declined });

        return prCommentBody;
    } else {
        let noChangesBody = `ℹ️ **Analyzed the follow-up request** by ${authorsText}\n\n`;

        noChangesBody += noChangeWarning;
        noChangesBody += addressedLine;

        if (changesSummary) {
            noChangesBody += `## Analysis Summary\n\n${cleanBody(changesSummary)}\n\n`;
        }
        noChangesBody += coverage + declinedSection;

        noChangesBody += buildNoChangeStatement(unfinished, visualPreviewSection);
        noChangesBody += buildRepositoryValidationSection(claudeResult.repositoryValidation, claudeResult.extensionNotice);
        noChangesBody += await buildMetricsSection(claudeResult, llm, authorsText, true);

        if (navigation) noChangesBody += `\n\n${navigation.text}\n\n${navigation.badge}`;

        noChangesBody += `\n\n---\n`;
        noChangesBody += buildSlashCommandsBlock(commentContext.pluginCommands);
        noChangesBody += `${buildAttributionLine()}\n`;
        noChangesBody += buildCompletionFooter(unprocessedComments, { partial: unconfirmed, declined });

        return noChangesBody;
    }
}

/**
 * The completion comment of a follow-up or `/fix` run whose agent reported a
 * blocker (`on_blocker: report`). It replaces the no-change text: nothing was
 * committed or pushed. The footer marks the trigger comments as handled but
 * binds no accepted request, as for a partial run, since the work was not done.
 */
export async function buildBlockedCompletionComment(
    unprocessedComments: UnprocessedComment[],
    blocked: { explanation: string; uncommittedFiles: readonly string[] },
    commentContext: Pick<CommentContext, 'llm' | 'authorsText' | 'taskUrl' | 'addressedFeedback' | 'pluginCommands' | 'instructions'>,
    claudeResult: ClaudeCodeResponse,
): Promise<string> {
    const { llm, authorsText, taskUrl, addressedFeedback } = commentContext;
    const requested = addressedFeedback && !isEmptyReviewFeedbackSelection(addressedFeedback)
        ? `> Requested ${describeReviewFeedbackSelection(addressedFeedback)}\n\n` : '';
    const uncommitted = describeUncommittedFiles(blocked.uncommittedFiles);
    let body = `🛑 **Stopped on a blocker** while handling the follow-up request by ${authorsText}\n\n`;
    body += requested;
    body += instructionCoverage(commentContext.instructions, claudeResult, blocked.explanation, true);
    body += 'The agent could not complete this request as specified and reported a blocker instead of delivering a reduced version. Nothing was committed or pushed.\n\n';
    body += `## What Blocked the Run\n\n${quoteBlockerExplanation(commentContext.instructions ? stripInstructionReports(blocked.explanation) : blocked.explanation)}\n\n`;
    if (uncommitted) body += `${uncommitted}\n\n`;
    body += 'Resolve the blocker, then reply with updated instructions to try again.\n\n';
    body += await buildMetricsSection(claudeResult, llm, authorsText, true);
    const navigation = githubTaskNavigation(taskUrl, 'View Task Execution');
    if (navigation) body += `\n\n${navigation.text}\n\n${navigation.badge}`;
    body += `\n\n---\n`;
    body += buildSlashCommandsBlock(commentContext.pluginCommands);
    body += `${buildAttributionLine()}\n`;
    body += buildCompletionFooter(unprocessedComments, { partial: true });
    return body;
}
