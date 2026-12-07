/**
 * `/validate`: before any code is changed, a run tries to demonstrate the
 * failure each selected merge-blocker finding describes, in a checkout of the
 * pull request head. This module selects the findings, writes the run's
 * prompt and validates the run's `PROPR_VALIDATED:` lines. A `not_reproduced`
 * or `out_of_scope` verdict becomes a decline through {@link resolveDeclineReports},
 * so it is stored and shown exactly like a decline a `/fix` run reported.
 */
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import type { CommandMeta } from '@propr/core';
import {
    SCOPE_EXCLUSION_EXCEPTIONS, VALIDATION_MARKER, VALIDATION_VERDICTS, isEmptyReviewFeedbackSelection, isRecordedDeclineReason, isValidationVerdict,
    type ValidatedFindingReport,
} from '@propr/shared';
import { gatherUnprocessedReviewComments, type AIReviewComment } from './reviewCommentGatherer.js';
import { formatActionableRecord, parseFixCommand, resolveReviewFeedback } from './reviewFindingSelector.js';
import { resolveDeclineReports, withoutDeclinedFindings, type DeclinedFinding } from './reviewFindingDeclines.js';
import type { FindingVerdict } from './reviewFindingValidationComment.js';

/** The open merge blockers one `/validate` command resolved to. */
export interface ValidationSelection {
    /** Review comments narrowed to the selected findings; never suggestions or declined findings. */
    comments: AIReviewComment[];
    findingIds: string[];
    /** Suggestions named on the command line; they are never validated. */
    ignoredSuggestionIds: string[];
    /** Named findings no current review offers as an open merge blocker. */
    unresolvedIds: string[];
    malformedIds: string[];
    /** The lines below the command, passed to the run. */
    instructions: string;
}

/** The open merge blockers: unconsumed findings of recent reviews, without declined ones and without suggestions. */
function openMergeBlockers(comments: readonly AIReviewComment[]): AIReviewComment[] {
    return comments.map(comment => ({ ...withoutDeclinedFindings(comment), suggestions: [] }));
}

/**
 * The findings a `/validate` command selects: the named `F#` findings, or
 * every open merge blocker when none is named. A named finding that is not an
 * open merge blocker (consumed, declined, or from an old review) selects
 * nothing, as for `/fix`, and naming only suggestions selects nothing.
 */
export async function prepareValidationFindings(params: {
    commandMeta: CommandMeta | undefined;
    allComments: Parameters<typeof gatherUnprocessedReviewComments>[0];
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    redisClient: Redis;
    correlatedLogger: Logger;
}): Promise<ValidationSelection> {
    const { commandMeta, allComments, ...gather } = params;
    const meta = commandMeta?.mode === 'validate' ? commandMeta : undefined;
    const parsed = parseFixCommand({ commandLine: meta?.commandLine ?? '' });
    const instructions = [parsed.instructions, meta?.instructions ?? ''].filter(Boolean).join('\n').trim();
    const ignoredSuggestionIds = parsed.suggestionIds;
    const empty = { comments: [], findingIds: [], ignoredSuggestionIds, unresolvedIds: [], malformedIds: parsed.malformedIds, instructions };
    // Only suggestions named: dropping them must not widen the request to every blocker.
    if (parsed.malformedIds.length > 0 || (parsed.findingIds.length === 0 && ignoredSuggestionIds.length > 0)) return empty;
    const open = openMergeBlockers(await gatherUnprocessedReviewComments(allComments, gather));
    const resolution = resolveReviewFeedback(open, { ...parsed, suggestionIds: [], selectAll: undefined });
    if (!isEmptyReviewFeedbackSelection(resolution.unresolved)) return { ...empty, unresolvedIds: resolution.unresolved.findingIds };
    const comments = resolution.comments
        .map(comment => ({ ...comment, suggestions: [] }))
        .filter(comment => comment.actionableFindings.length > 0);
    const findingIds = comments.flatMap(comment => comment.actionableFindings.map(finding => finding.id.toUpperCase()));
    return { ...empty, comments, findingIds };
}

/**
 * The exclusions a validation judges `out_of_scope` against: the issue's and
 * the plan's (see `reviewScopeExclusions.ts`), then the `/scope` decisions and
 * authorized follow-up requests, which are newer and override a conflicting exclusion.
 */
function validationScopeSection(scopeExclusions: string | undefined, scopeDecisions: string | undefined): string[] {
    const lines = [
        '**Scope exclusions:**',
        `A finding falls under an exclusion when the failure it describes lies in an area the exclusions below leave out. ${SCOPE_EXCLUSION_EXCEPTIONS} Such a finding is never \`out_of_scope\`.`,
    ];
    if (scopeExclusions) lines.push('', 'From the linked issues\' "Out of scope" / "Non-goals" sections and the plan\'s constraints:', '', scopeExclusions.trimEnd());
    if (scopeDecisions) {
        lines.push('', 'Scope decisions the owner recorded with `/scope` and the authorized follow-up requests completed on this PR that bear on them, listed newest first. '
            + 'Every entry is newer than the issue and the plan: where one conflicts with an exclusion above, the entry wins, '
            + 'so a follow-up request that puts excluded work back in scope overrides the exclusion even when no scope decision exists. '
            + 'A newer entry supersedes a conflicting older one: work that a newer follow-up request or scope decision puts back in scope is not excluded by an older decision or by an exclusion above, '
            + 'so a finding about it is never `out_of_scope`. The follow-up requests listed here only settle what is in scope; they add no work to this run.', '', scopeDecisions.trimEnd());
    }
    if (!scopeExclusions && !scopeDecisions) lines.push('', 'No exclusion was recorded for this pull request, so no finding is `out_of_scope`.');
    return lines;
}

/** The validation run's prompt: the full record of every selected finding and the verdict contract. */
export function buildValidationPrompt(input: {
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    headSha: string;
    selection: ValidationSelection;
    /** Formatted issue and plan exclusions (`formatScopeExclusionSources`); absent or empty without any. */
    scopeExclusions?: string;
    /**
     * Formatted authorized requests, newest first (`validationScopeRequests`, then
     * `formatAuthorizedFollowupRequests`); absent or empty without any that bears on scope.
     */
    scopeDecisions?: string;
}): string {
    const { pullRequestNumber, repoOwner, repoName, headSha, selection } = input;
    const records = selection.comments.flatMap(comment => comment.actionableFindings.map(finding => formatActionableRecord(finding, comment.id)));
    const lines = [
        `You are validating review findings on pull request #${pullRequestNumber} in ${repoOwner}/${repoName}.`,
        `The workspace is a checkout of the pull request head \`${headSha}\`.`,
        '',
        'A reviewer raised the merge-blocker findings below by reading the code; nothing was run. Your only job is to check, for each finding, whether the failure it describes actually happens. Do not fix anything.',
        '',
        '**How to validate a finding:**',
        '- Try to demonstrate the described failure: run an existing test that covers it, write a throwaway test or script, or execute the steps the finding describes.',
        '- Make a genuine attempt before concluding the failure does not happen: exercise the exact inputs, state and path the finding names.',
        '- You may create or change files to do this. Nothing you write is kept: this run never commits or pushes, and the workspace is discarded afterwards.',
        '',
        '**Verdicts:**',
        '- `confirmed`: the failure was demonstrated. Give the command or steps you ran and what happened, precisely enough that someone fixing the finding can reproduce it.',
        '- `not_reproduced`: a genuine attempt did not show the failure. Give what you ran and what happened instead.',
        '- `not_testable`: the finding is about requirements, scope or code structure and cannot be demonstrated by running something. Say why.',
        '- `out_of_scope`: the finding falls under one of the scope exclusions below and none of the exceptions applies. Start the evidence by naming the exclusion (its heading and where it comes from), then say why the finding falls under it. A finding that is reproducible but out of scope is `out_of_scope`.',
        '',
        ...validationScopeSection(input.scopeExclusions, input.scopeDecisions),
        '',
        `Report exactly one verdict per finding, each on its own line of your final message, at the start of the line and outside code blocks, quotes and lists: \`${VALIDATION_MARKER} <id> | <${VALIDATION_VERDICTS.join(' | ')}> | <what you ran and what happened, in one paragraph>\`.`,
        'A finding without a verdict line stays open and unchanged.',
        '',
        `**Findings to validate (${selection.findingIds.join(', ')}):**`,
        '',
        records.join('\n\n'),
    ];
    if (selection.instructions) {
        lines.push('', '**Additional instructions from the person who requested this validation:**', selection.instructions);
    }
    return lines.join('\n');
}

/**
 * The stored result of a completed validation, as the task history (and so
 * the REST task history, MCP task reads and the UI) carries it: every verdict
 * of {@link VALIDATION_VERDICTS}, `out_of_scope` included, by finding, and a
 * recap counting them. `counts` is for the log only.
 */
export function validationCompletionHistory(findingIds: readonly string[], verdicts: readonly FindingVerdict[]): {
    validation: { findingIds: string[]; verdicts: Array<Pick<FindingVerdict, 'findingId' | 'commentId' | 'verdict'>> };
    notificationRecap: string;
    counts: Record<string, number>;
} {
    const counts = verdicts.reduce<Record<string, number>>((acc, verdict) => ({ ...acc, [verdict.verdict]: (acc[verdict.verdict] ?? 0) + 1 }), {});
    return {
        validation: { findingIds: [...findingIds], verdicts: verdicts.map(({ findingId, commentId, verdict }) => ({ findingId, commentId, verdict })) },
        notificationRecap: `Validated ${findingIds.length} finding${findingIds.length === 1 ? '' : 's'}: `
            + (Object.entries(counts).map(([verdict, count]) => `${count} ${verdict}`).join(', ') || 'no verdicts'),
        counts,
    };
}

export interface ValidationResolution {
    verdicts: FindingVerdict[];
    /** The `not_reproduced` and `out_of_scope` verdicts, accepted as declines with the evidence as their explanation. */
    declined: DeclinedFinding[];
}

/** Verdicts that decline their finding, with the verdict as the decline reason. */
const DECLINING_VERDICTS: ReadonlySet<string> = new Set(['not_reproduced', 'out_of_scope']);

/**
 * The verdicts the host accepts from the run's reports. A report is ignored,
 * with a warning, when its id is not a selected finding, its verdict is not
 * one of {@link VALIDATION_VERDICTS}, it is `out_of_scope` while the run was
 * given no exclusion to judge against, it has no evidence, or the finding
 * already has a verdict in this run. An ignored report leaves its finding
 * without a verdict.
 */
export function resolveValidationReports(
    reports: readonly ValidatedFindingReport[] | undefined,
    selection: Pick<ValidationSelection, 'comments'>,
    logger: Pick<Logger, 'warn'>,
    /** Whether the run was given any exclusion or `/scope` decision; without one, `out_of_scope` is refused. */
    { scopeExclusionsGiven = true }: { scopeExclusionsGiven?: boolean } = {},
): ValidationResolution {
    const owners = new Map<string, number>();
    for (const comment of selection.comments) {
        for (const finding of comment.actionableFindings) owners.set(finding.id.toUpperCase(), comment.id);
    }
    const verdicts: FindingVerdict[] = [];
    for (const report of reports ?? []) {
        const commentId = owners.get(report.id);
        const problem = commentId === undefined ? 'id is not a selected finding'
            : !isValidationVerdict(report.verdict) ? 'unknown verdict'
                : report.verdict === 'out_of_scope' && !scopeExclusionsGiven ? 'no scope exclusion was given to this run'
                : !report.evidence.trim() ? 'no evidence was given'
                    : verdicts.some(verdict => verdict.findingId === report.id) ? 'finding already has a verdict in this run'
                        : null;
        if (problem) {
            logger.warn({ findingId: report.id, verdict: report.verdict }, `Ignoring ${VALIDATION_MARKER} line: ${problem}; the finding stays open`);
            continue;
        }
        verdicts.push({ findingId: report.id, commentId: commentId!, verdict: report.verdict as FindingVerdict['verdict'], evidence: report.evidence });
    }
    const declineReports = verdicts
        .filter(verdict => DECLINING_VERDICTS.has(verdict.verdict))
        .map(verdict => ({ id: verdict.findingId, reason: verdict.verdict, explanation: verdict.evidence }));
    const { declined } = resolveDeclineReports(declineReports, selection.comments, logger, isRecordedDeclineReason);
    return { verdicts, declined };
}

/** The selected comments narrowed to the declined findings, for recording the declines. */
export function declinedComments(comments: readonly AIReviewComment[], declined: readonly DeclinedFinding[]): AIReviewComment[] {
    return comments
        .map(comment => ({
            ...comment,
            suggestions: [],
            actionableFindings: comment.actionableFindings.filter(finding =>
                declined.some(decline => decline.commentId === comment.id && decline.findingId === finding.id.toUpperCase())),
        }))
        .filter(comment => comment.actionableFindings.length > 0);
}
