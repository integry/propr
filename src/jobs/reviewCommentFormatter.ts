import { isSyntheticPoolFailureMessage } from '@propr/core/usage-limits';
import type { OmittedCoverage } from './epicCoverageOmissions.js';
/**
 * Review comment formatter helpers.
 *
 * Formats the LLM review output into a GitHub comment that:
 *   - Identifies the reviewing model.
 *   - Contains actionable findings, non-automatic suggestions, evaluation, and a score.
 *   - Ends with a short /fix instruction for the user.
 *   - Includes a machine-detectable HTML marker so the /fix pipeline can
 *     distinguish AI review comments from ordinary human comments and
 *     implementation-completion comments.
 */

import { getModelName, type AnalysisResult } from '@propr/core';
import { githubTaskNavigation, readDotReviewExecution } from '@propr/shared';
import { CLAUDE_LOGIN_EXPIRED_FAILURE_SENTENCE, DOT_REVIEW_UNCLAIMED_MESSAGE, formatFixCommand, isClaudeLoginExpiredFailure } from '@propr/shared';
import { stripUpstreamPageTitles } from './upstreamPageTitle.js';
import type { ReviewAssignment } from './prReviewRunner.js';
import { countFindingsByCategory, type ReviewFindingCategoryCounts } from './reviewFindingCategory.js';
import {
    analyzePublishableReview, FIX_COMMAND_COPY_LABEL, highestReviewRecordNumber, parsePublishableReview,
    parseStructuredReview, publishedReviewScore, renderPublicReview, type PublishableReviewAnalysis,
    type ReviewRejection,
} from './reviewOutputParser.js';

/** HTML comment marker prefix used to identify AI review comments. */
export const REVIEW_COMMENT_MARKER_PREFIX = '<!-- propr:ai-review';

/**
 * RegExp that matches the machine-readable marker embedded in every AI review
 * comment. Captures the model name so the /fix pipeline knows which model
 * produced each review.
 */
export const REVIEW_COMMENT_MARKER_RE = /<!-- propr:ai-review model="([^"]+)"(?: [^>]*)? -->/;

/**
 * Check whether a comment body looks like an AI review comment produced by
 * ProPR.  This is intentionally a cheap string check so callers can filter
 * large lists without compiling a regex per comment.
 */
export function isReviewComment(body: string): boolean {
    return body.includes(REVIEW_COMMENT_MARKER_PREFIX);
}

interface AuthoredReviewComment {
    body: string | null;
    user: { login: string };
}

/** First identifier of each kind a review run may publish on one pull request. */
export interface ReviewRecordStartNumbers {
    firstFindingNumber: number;
    firstSuggestionNumber: number;
}

/**
 * Find the next PR-wide F# and S# using only comments authored by the identity
 * from ProPR's authenticated GitHub response. Unsafe IDs cannot seed either
 * allocator. The two sequences advance independently so a review that publishes
 * no blocker still leaves the S# sequence where the previous review ended.
 */
export function getNextAuthenticatedReviewRecordNumbers(
    comments: readonly AuthoredReviewComment[],
    authenticatedProprLogin: string | undefined,
): ReviewRecordStartNumbers {
    const normalizedProprLogin = authenticatedProprLogin?.trim().toLowerCase();
    if (!normalizedProprLogin) return { firstFindingNumber: 1, firstSuggestionNumber: 1 };

    let highestFinding = 0;
    let highestSuggestion = 0;
    for (const comment of comments) {
        if (
            !comment.body
            || comment.user.login.toLowerCase() !== normalizedProprLogin
            || !isReviewComment(comment.body)
        ) continue;

        const parsed = parseStructuredReview(comment.body);
        highestFinding = Math.max(highestFinding, highestReviewRecordNumber(parsed.actionableFindings));
        highestSuggestion = Math.max(highestSuggestion, highestReviewRecordNumber(parsed.suggestions));
    }
    return { firstFindingNumber: highestFinding + 1, firstSuggestionNumber: highestSuggestion + 1 };
}

/**
 * Extract the model name from an AI review comment's marker.
 * Returns `null` when the comment is not an AI review comment.
 */
export function extractReviewModel(body: string): string | null {
    const match = body.match(REVIEW_COMMENT_MARKER_RE);
    return match ? match[1] : null;
}

function formatDuration(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return m === 0 ? `${s}s` : `${m}m ${s}s`;
}

/** Convert legacy suggestion metadata into the current title-and-reasoning shape. */
function normalizeSuggestionMetadata(response: string): string {
    const sectionMatch = /^##[ \t]+Suggestions and Follow-ups(?:[ \t]+.*)?$/im.exec(response);
    if (!sectionMatch) return response;

    const sectionStart = sectionMatch.index + sectionMatch[0].length;
    const afterStart = response.slice(sectionStart);
    const nextSection = /^##\s+/m.exec(afterStart);
    const sectionEnd = sectionStart + (nextSection?.index ?? afterStart.length);
    const section = response.slice(sectionStart, sectionEnd)
        .replace(
            /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?summary:?(?:\*\*)?[ \t]*:?\s*(.*?)[ \t]*(?:\r?\n|$)/gim,
            '$1\n',
        )
        .replace(/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?auto[- ]?fix:?(?:\*\*)?[ \t]*:?.*(?:\r?\n|$)/gim, '');

    return response.slice(0, sectionStart) + section + response.slice(sectionEnd);
}

function reviewExecutionMetadata(options: { reviewedHead?: string; taskId?: string }): string {
    const head = options.reviewedHead && /^[a-f0-9]{40}$/.test(options.reviewedHead) ? ` head="${options.reviewedHead}"` : '';
    const task = options.taskId ? ` task="${encodeURIComponent(options.taskId)}"` : '';
    return head + task;
}

/** Read the public IDs after numbering and validation, including reserved ranges. */
function buildFixCommandCopyBlock(publicResponse: string | null): string {
    if (!publicResponse) return '';
    const published = parseStructuredReview(publicResponse);
    const fixCommand = formatFixCommand({
        findingIds: published.actionableFindings.map(finding => finding.id),
        suggestionIds: published.suggestions.map(suggestion => suggestion.id),
    });
    return fixCommand ? `\n${FIX_COMMAND_COPY_LABEL}\n\n\`\`\`text\n${fixCommand}\n\`\`\`` : '';
}

const currentCheckScoreCap = (hasCurrentCheckFailure?: boolean) => hasCurrentCheckFailure
    ? { maximum: 7, reason: 'Score capped at 7 because a current-head check is failing.' }
    : undefined;

export interface EffectiveReviewScore {
    score: number;
    blockerCount: number;
    blockerCategoryCounts: ReviewFindingCategoryCounts;
    suggestionCount: number;
}

/**
 * The effective score `buildReviewComment` publishes for a review response,
 * including the blocker and current-head check caps; null when the comment
 * would not show a valid scored review.
 */
export function effectiveReviewScore(
    response: string,
    options: { hasCurrentCheckFailure?: boolean; changedFilePaths?: readonly string[] } = {},
): EffectiveReviewScore | null {
    const publishable = parsePublishableReview(normalizeSuggestionMetadata(response), { changedFilePaths: options.changedFilePaths });
    const parsed = publishable?.parsed;
    if (!parsed || parsed.score === null) return null;
    return {
        score: publishedReviewScore(parsed.score, currentCheckScoreCap(options.hasCurrentCheckFailure)),
        blockerCount: parsed.actionableFindings.length,
        blockerCategoryCounts: countFindingsByCategory(parsed.actionableFindings),
        suggestionCount: parsed.suggestions.length,
    };
}

/**
 * Build the GitHub comment body for a successful review.
 *
 * Structure:
 *   1. Header with model label.
 *   2. The validated response rendered with public review sections and labels.
 *   3. Review Details metadata block (model, time, tokens).
 *   4. A short instruction and copyable command telling the user about /fix.
 *   5. A hidden HTML marker for machine detection.
 */
/**
 * Whether a reviewer that `pr_review_repository_access` asked to give a
 * read-only checkout of the reviewed head actually had one.
 */
export type ReviewRepositoryAccessOutcome = { status: 'granted' } | { status: 'unavailable'; reason: string };

function describeRepositoryAccess(access: ReviewRepositoryAccessOutcome): string {
    return access.status === 'granted'
        ? 'Read-only checkout of the reviewed head; the reviewer could read files omitted from the supplied diff'
        : `Not available for this reviewer (${access.reason}); reviewed from the supplied diff only`;
}

function formatReviewModelDetails(requested: string, result: AnalysisResult): string {
    const modelDisplayName = getModelName(requested);
    if (!result.success || !result.dotReviewExecution) return `* **Model:** ${modelDisplayName}\n`;
    const { actualModel, reasoningEffort } = readDotReviewExecution(result.dotReviewExecution) ?? {};
    // The dot- prefix is ProPR's catalog namespace; display the worker's exact ID.
    const differs = actualModel && actualModel.replace(/^dot-/u, '') !== requested.replace(/^dot-/u, '');
    const model = actualModel ? `\`${actualModel}\`${differs ? ' (differs from requested)' : ''}` : 'Not reported';
    return `* **Requested model:** ${modelDisplayName}\n* **Worker-reported model:** ${model}\n* **Reasoning effort:** ${reasoningEffort ?? 'Not reported'}\n`;
}

/** Keep the review title at byte 0 for the structured review parser. The
 * badge is directly below it; the text fallback stays in Review Details. */
function reviewNavigation(taskUrl: string | undefined): { header: string; details: string } {
    const navigation = githubTaskNavigation(taskUrl, 'View Task', 'review');
    return navigation ? { header: `${navigation.badge}\n\n`, details: `\n${navigation.text}` } : { header: '', details: '' };
}

export function buildReviewComment(
    assignment: ReviewAssignment,
    analysisResult: AnalysisResult,
    taskUrl?: string,
    options: {
        reviewedHead?: string;
        taskId?: string;
        /** Every file absent from the review diff, whatever the reason. */
        omittedDiffFiles?: string[];
        subReviewCoverage?: OmittedCoverage;
        /** Subset GitHub returned without patch content. */
        missingPatchFiles?: string[];
        /** Subset that did not fit the reviewer's context budget. */
        budgetOmittedFiles?: string[];
        /** Subset dropped by the diff size I/O guard. */
        ioGuardOmittedFiles?: string[];
        prDiffTruncated?: boolean;
        costUsd?: number | null;
        /** Set only when repository access was requested for this review. */
        repositoryAccess?: ReviewRepositoryAccessOutcome;
        hasCurrentCheckFailure?: boolean;
        firstFindingNumber?: number;
        firstSuggestionNumber?: number;
        changedFilePaths?: readonly string[];
    } = {},
): string {
    const { model, label } = assignment;
    const { response, executionTimeMs, tokenUsage, modelUsed } = analysisResult;
    const omittedDiffFiles = options.omittedDiffFiles ?? [];
    const isPartialReview = options.prDiffTruncated === true || omittedDiffFiles.length > 0;

    const effectiveModel = modelUsed || model;

    const sanitizedResponse = normalizeSuggestionMetadata(response);
    const publicResponse = renderPublicReview(sanitizedResponse, currentCheckScoreCap(options.hasCurrentCheckFailure), {
        firstFindingNumber: options.firstFindingNumber,
        firstSuggestionNumber: options.firstSuggestionNumber,
        changedFilePaths: options.changedFilePaths,
    });
    const navigation = reviewNavigation(taskUrl);
    let comment = `## 🔍 AI Code Review — ${label}\n\n${navigation.header}`;
    comment += publicResponse ?? `⚠️ **Review output was invalid.** ${describeInvalidReviewOutput(sanitizedResponse)}`;

    // --- Review Details ---
    comment += `\n\n---\n### 🤖 Review Details\n\n`;
    comment += formatReviewModelDetails(effectiveModel, analysisResult);
    comment += `* **Time:** ${formatDuration(executionTimeMs)}\n`;
    if (tokenUsage) {
        const input = (tokenUsage.input_tokens || 0)
            + (tokenUsage.cache_creation_input_tokens || 0)
            + (tokenUsage.cache_read_input_tokens || 0);
        const output = tokenUsage.output_tokens || 0;
        const total = input + output;
        if (total > 0) {
            comment += `* **Tokens:** ${total.toLocaleString()} (${input.toLocaleString()} in / ${output.toLocaleString()} out)\n`;
        }
    }
    if (options.costUsd != null && options.costUsd > 0) {
        comment += `* **Cost:** $${options.costUsd.toFixed(2)}\n`;
    }
    const omissionReasons = classifyOmittedDiffFiles(omittedDiffFiles, options);
    if (isPartialReview) {
        comment += `* **Review scope:** Partial — ${describePartialReviewScope(omissionReasons, options.prDiffTruncated === true)}\n`;
    }
    if (options.repositoryAccess) {
        comment += `* **Repository access:** ${describeRepositoryAccess(options.repositoryAccess)}\n`;
    }
    comment += navigation.details;
    comment += coverageLimitations(options.subReviewCoverage);
    if (omittedDiffFiles.length > 0) {
        comment += formatOmittedDiffFilesForComment(omittedDiffFiles, omissionReasons);
    }

    const executionMetadata = reviewExecutionMetadata(options);
    const partialReviewMetadata = isPartialReview ? ' partial="true"' : '';
    if (!publicResponse) {
        // Nothing was published, so there is nothing to /fix and the comment is an error review.
        comment += `\n\n<sub>\u{1F916} Review by [ProPR](https://propr.dev)</sub>`;
        comment += `\n<!-- propr:ai-review model="${effectiveModel}" error="true"${partialReviewMetadata}${executionMetadata} -->`;
        return comment;
    }

    // --- /fix instructions ---
    comment += `\n\n---\n`;
    comment += `> 💡 **Next step:** Comment \`/fix\` to address every F# merge blocker, \`/fix all\` for every pending blocker and suggestion, or name records explicitly, as in \`/fix F3 S5\`.\n`;
    comment += `> F# and S# IDs increment across review comments and remain permanent, so selectors such as \`/fix F3 F5\` stay unambiguous across cycles. S# suggestions stay optional: they are implemented only when you name them or request \`/fix all\`, and they never relax a merge blocker.\n`;
    comment += `> To settle scope without a fix run, comment \`/scope <decision>\`, as in \`/scope F3 is out of scope for this PR\`: later reviews and fixes treat it as an authorized follow-up request.\n`;
    comment += buildFixCommandCopyBlock(publicResponse);

    // --- Machine-readable marker ---
    comment += `\n\n<sub>\u{1F916} Review by [ProPR](https://propr.dev)</sub>`;
    comment += `\n<!-- propr:ai-review model="${effectiveModel}"${partialReviewMetadata}${executionMetadata} -->`;

    return comment;
}

interface OmittedDiffFileReasons {
    missingPatchFiles: string[];
    budgetOmittedFiles: string[];
    ioGuardOmittedFiles: string[];
    /** Omitted files whose reason the caller did not classify. */
    unclassifiedFiles: string[];
}

function classifyOmittedDiffFiles(
    omittedDiffFiles: string[],
    options: { missingPatchFiles?: string[]; budgetOmittedFiles?: string[]; ioGuardOmittedFiles?: string[] },
): OmittedDiffFileReasons {
    const remaining = new Set(omittedDiffFiles);
    const missingPatchFiles = (options.missingPatchFiles ?? []).filter(file => remaining.has(file));
    const budgetOmittedFiles = (options.budgetOmittedFiles ?? []).filter(file => remaining.has(file));
    const ioGuardOmittedFiles = (options.ioGuardOmittedFiles ?? []).filter(file => remaining.has(file));
    const classified = new Set([...missingPatchFiles, ...budgetOmittedFiles, ...ioGuardOmittedFiles]);
    return {
        missingPatchFiles,
        budgetOmittedFiles,
        ioGuardOmittedFiles,
        unclassifiedFiles: omittedDiffFiles.filter(filename => !classified.has(filename)),
    };
}

function coverageLimitations(coverage?: OmittedCoverage): string {
    if (!coverage?.covered) return '';
    const { covered, reviews, uncovered } = coverage;
    const refs = reviews.map(r => `#${r.pr} (\`${r.head.slice(0, 12)}\`, ${plural(r.files, 'file', 'files')})`).join(', ');
    return `\n\n**Review limitations: sub-PR review coverage.** ${plural(covered, 'omitted file has', 'omitted files have')} passing reviews of the exact merged heads: ${refs}. ` +
        (uncovered.length ? 'The remaining omitted files are listed below.' : 'No omitted files remain uncovered.');
}

function plural(count: number, singular: string, pluralForm: string): string {
    return `${count} ${count === 1 ? singular : pluralForm}`;
}

function describePartialReviewScope(reasons: OmittedDiffFileReasons, prDiffTruncated: boolean): string {
    const parts: string[] = [];
    if (reasons.missingPatchFiles.length > 0) {
        parts.push(`${plural(reasons.missingPatchFiles.length, 'changed file has', 'changed files have')} no patch content from GitHub, which a larger review budget cannot recover`);
    }
    if (reasons.budgetOmittedFiles.length > 0) {
        parts.push(`${plural(reasons.budgetOmittedFiles.length, 'file was', 'files were')} omitted by the review context budget`);
    }
    if (reasons.ioGuardOmittedFiles.length > 0) {
        parts.push(`${plural(reasons.ioGuardOmittedFiles.length, 'file was', 'files were')} omitted by the diff size safety guard`);
    }
    if (parts.length > 0) return `${parts.join('; ')}.`;
    return prDiffTruncated && reasons.unclassifiedFiles.length === 0
        ? 'PR diff ranges were omitted by the review context budget.'
        : 'PR diff files or ranges were unavailable from GitHub or omitted by the review context budget.';
}

function formatOmittedDiffFileGroup(heading: string, filenames: string[]): string[] {
    if (filenames.length === 0) return [];
    const maxListedFiles = 50;
    const listedFiles = filenames.slice(0, maxListedFiles).map(filename => `  - \`${filename}\``);
    const remainingCount = filenames.length - maxListedFiles;
    return [
        '',
        `**${heading}**`,
        '',
        ...listedFiles,
        ...(remainingCount > 0 ? [`  - ...and ${remainingCount} more`] : []),
    ];
}

function formatOmittedDiffFilesForComment(omittedFiles: string[], reasons: OmittedDiffFileReasons): string {
    const classified = reasons.unclassifiedFiles.length < omittedFiles.length;
    const groups = classified
        ? [
            ...formatOmittedDiffFileGroup('No patch content from GitHub (a larger review budget cannot recover these)', reasons.missingPatchFiles),
            ...formatOmittedDiffFileGroup('Did not fit the review context budget', reasons.budgetOmittedFiles),
            ...formatOmittedDiffFileGroup('Exceeded the diff size safety guard', reasons.ioGuardOmittedFiles),
            ...formatOmittedDiffFileGroup('Omitted for another reason', reasons.unclassifiedFiles),
        ]
        : formatOmittedDiffFileGroup('Omitted files', omittedFiles).slice(2);

    return [
        '',
        '',
        '<details>',
        '<summary>Files omitted from review diff</summary>',
        '',
        classified
            ? `${plural(omittedFiles.length, 'file was', 'files were')} omitted from the review diff. Large, binary, generated, and lockfile changes are deprioritized.`
            : `${plural(omittedFiles.length, 'file was', 'files were')} omitted because patch content was unavailable from GitHub or did not fit the review context budget. Large, binary, generated, and lockfile changes are deprioritized.`,
        ...groups,
        '',
        '</details>',
    ].join('\n');
}

/**
 * Validate a reviewer response exactly as `buildReviewComment` does, so callers
 * can log why a review was rejected or which suggestions were shown verbatim.
 */
export function analyzeReviewResponse(
    response: string, options: { changedFilePaths?: readonly string[] } = {},
): PublishableReviewAnalysis {
    return analyzePublishableReview(normalizeSuggestionMetadata(response), { changedFilePaths: options.changedFilePaths });
}

/** A one-line description of a review rejection, e.g. `Actionable Findings F2: ...`. */
export function formatReviewRejection(rejection: ReviewRejection): string {
    return `${rejection.section}${rejection.record ? ` ${rejection.record}` : ''}: ${rejection.rule}`;
}

/** Why a successful reviewer call produced nothing publishable; never empty. */
export function describeInvalidReviewOutput(response: string): string {
    if (!response.trim()) return 'The reviewer returned no text.';
    if (parsePublishableReview(response)) {
        return 'The review cited files this pull request does not change, so it is not shown.';
    }
    const { rejection } = analyzePublishableReview(response);
    const reason = rejection ? ` Rejected at ${formatReviewRejection(rejection)}.` : '';
    return `The review output could not be parsed, so it is not shown.${reason}`;
}

/** Classify untrusted provider diagnostics without copying their text into user-visible metadata. */
export function reviewFailureDetail(errorMessage: string | undefined): string | undefined {
    const text = errorMessage?.slice(0, 2000).trim();
    if (!text || /^unknown error\.?$/i.test(text)) return undefined;
    if (text === DOT_REVIEW_UNCLAIMED_MESSAGE) return DOT_REVIEW_UNCLAIMED_MESSAGE;
    if (isSyntheticPoolFailureMessage(text)) return 'The configured agent pool is unavailable; see individual member failures in task logs';
    if (isClaudeLoginExpiredFailure(text)) return CLAUDE_LOGIN_EXPIRED_FAILURE_SENTENCE;
    const status = /\b(?:HTTP|API Error:)\s*(?:HTTP\s+)?([45]\d{2})\b/i.exec(stripUpstreamPageTitles(text))?.[1];
    if (status) return `API Error: HTTP ${status}`;
    if (/\b(?:timed out|timeout|deadline exceeded|ETIMEDOUT)\b/i.test(text)) return 'The review timed out';
    if (/\brunner\b.{0,80}\b(?:refus|declin|unavailab|does not support)/i.test(text)) return 'Runner refused the request';
    if (/\brate[- ]limit|\bquota\b/i.test(text)) return 'The reviewer reached a usage limit';
    if (/\b(?:failed to route|no agent|agent not found|model unavailable|model not found)\b/i.test(text)) return 'The reviewer or model is unavailable';
    if (/\b(?:not authenticated|authentication failed|invalid credentials|unauthorized)\b/i.test(text)) return 'The reviewer could not authenticate';
    return 'The reviewer reported an error; see task logs for details';
}

/** One sentence saying why a reviewer call failed; never empty. */
export function describeReviewFailure(errorMessage: string | undefined): string {
    if (!isSyntheticPoolFailureMessage(errorMessage) && isClaudeLoginExpiredFailure(errorMessage)) return CLAUDE_LOGIN_EXPIRED_FAILURE_SENTENCE;
    const detail = reviewFailureDetail(errorMessage);
    if (!detail) return 'The provider call failed without an error message.';
    return `The provider call failed: ${/[.!?…]$/.test(detail) ? detail : `${detail}.`}`;
}

/**
 * Build the GitHub comment body for a *failed* review.
 */
export function buildReviewErrorComment(
    label: string,
    model: string,
    errorMessage: string,
): string {
    return (
        `## 🔍 AI Code Review — ${label}\n\n` +
        `❌ **Review failed.** ${describeReviewFailure(errorMessage)}\n\n` +
        `<!-- propr:ai-review model="${model}" error="true" -->`
    );
}

/** Whether a posted review comment is an error review (failed or invalid output). */
export function isErrorReviewComment(body: string | null | undefined): boolean {
    return !!body && /<!--\s*propr:ai-review\b[^>]*\berror\s*=\s*["']true["'][^>]*-->/i.test(body);
}
