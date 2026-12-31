/**
 * Declined review findings: a `/fix` agent may decline a selected finding,
 * with a reason and evidence, instead of implementing it. This module holds
 * the prompt policy, the host-side validation of the agent's
 * `PROPR_DECLINED:` lines and the completion-comment rendering. Declines are
 * recorded in Redis by `markReviewFindingsProcessed`.
 */
import type { Logger } from 'pino';
import {
    DECLINE_MARKER, DECLINE_REASONS, describeReviewFeedbackOutcome, isDeclineReason,
    type DeclineReason, type DeclinedFindingReport, type RecordedDeclineReason, type ReviewFeedbackSelection,
} from '@propr/shared';
import type { AIReviewComment, ActionableFinding } from './reviewCommentGatherer.js';

/** A decline the host accepted: the finding was selected, may be declined, and the reason is known. */
export interface DeclinedFinding {
    findingId: string;
    /** The review comment the finding came from. */
    commentId: number;
    /** A fix run's reason, or `out_of_scope` from a finding validation. */
    reason: RecordedDeclineReason;
    explanation: string;
}

/** What each reason must be backed by; the whole decline policy. */
const REASON_EVIDENCE: Record<DeclineReason, string> = {
    not_reproduced: 'what you ran or traced, and what happened instead of the reported failure',
    already_fixed: 'the commit or code that already resolves it',
    contradicts_decision: 'the issue text, authorized follow-up request or `/scope` decision it conflicts with',
    immaterial: 'how likely the trigger is in this product, and the consequence if it happens',
};

/** Findings a selected comment may still offer when its identifier is named explicitly. */
export function explicitFindingCandidates(comment: AIReviewComment): ActionableFinding[] {
    return [...comment.actionableFindings, ...(comment.declinedFindings ?? [])];
}

/** A copy of the comment without its declined findings, which only an explicit selection may take. */
export function withoutDeclinedFindings(comment: AIReviewComment): AIReviewComment {
    const copy = { ...comment };
    delete copy.declinedFindings;
    return copy;
}

/** Previously declined findings this selection names again; the run may not decline them. */
export function reselectedDeclinedIds(comment: AIReviewComment, selected: readonly ActionableFinding[]): string[] {
    const declined = new Set((comment.declinedFindings ?? []).map(finding => finding.id.toUpperCase()));
    return selected.map(finding => finding.id.toUpperCase()).filter(id => declined.has(id));
}

/**
 * Ultrafix: findings a review raised again after a decline must be implemented.
 * They take the explicit-selection rule: listed as must-implement, and a
 * `PROPR_DECLINED:` line for them is ignored.
 */
export function withRequiredFindings(
    comments: readonly AIReviewComment[],
    required: ReadonlyArray<{ sourceCommentId: number; id: string }> | undefined,
): AIReviewComment[] {
    if (!required?.length) return [...comments];
    return comments.map(comment => {
        const ids = comment.actionableFindings.map(finding => finding.id.toUpperCase())
            .filter(id => required.some(entry => entry.sourceCommentId === comment.id && entry.id.toUpperCase() === id));
        if (ids.length === 0) return comment;
        return { ...comment, mustImplementFindingIds: [...new Set([...(comment.mustImplementFindingIds ?? []), ...ids])] };
    });
}

/** Prompt section: how a selected finding may be declined, and which ones may not. */
export function declinePolicySection(selectedComments: readonly AIReviewComment[]): string {
    const mustImplement = selectedComments.flatMap(comment => comment.mustImplementFindingIds ?? []);
    const lines = [
        '**Declining a selected finding:**',
        'A selected F# record may be declined instead of implemented, never silently skipped. A decline needs one of these reasons, each with its evidence:',
        ...DECLINE_REASONS.map(reason => `- \`${reason}\`: ${REASON_EVIDENCE[reason]}`),
        'Difficulty, size or disagreement with style are not reasons. A finding that is partly right is fixed for the part that is right.',
        'Missing access, required data or evidence is not a reason to decline under any of the four reasons. An unrun or skipped check is not evidence that a failure was not reproduced, and inability to verify a requirement does not make it immaterial.',
        'If a valid finding cannot be resolved, name its F# id, the missing prerequisite and the remaining work, and report it as unresolved rather than addressed or declined. Do not emit a decline marker for it. If the run is configured to report blockers, follow the blocker-reporting instructions for the run.',
        `Report each decline on its own line of your final message, at the start of the line and outside code blocks, quotes and lists: \`${DECLINE_MARKER} <id> | <reason> | <one-paragraph explanation>\`.`,
    ];
    if (mustImplement.length > 0) {
        lines.push('', `**Must be implemented or reported as blocked:** ${mustImplement.join(', ')}. These were declined before and selected again (explicitly, or raised again by a review); they may not be declined.`);
    }
    return lines.join('\n');
}

/** A selected finding the agent declined without an explanation: neither declined nor addressed. */
export interface UnresolvedDecline {
    findingId: string;
    /** The review comment the finding came from. */
    commentId: number;
}

export interface DeclineResolution {
    /** Declines the host accepted. */
    declined: DeclinedFinding[];
    /**
     * Selected findings whose only decline line has no explanation. The decline
     * is refused, and the finding is not counted as addressed either: it stays
     * unconsumed so a later `/fix` selects it again.
     */
    unresolved: UnresolvedDecline[];
}

/**
 * The declines the host accepts from the agent's reports. A report is ignored,
 * with a warning, when its id is not a selected finding, its reason is not one
 * of the four, the finding was selected again after an earlier decline, or the
 * same finding was already declined in this report. A report for any other
 * selected finding without an explanation is refused and leaves the finding
 * unresolved, unless another line declines it with one.
 */
export function resolveDeclineReports(
    reports: readonly DeclinedFindingReport[] | undefined,
    selectedComments: readonly AIReviewComment[],
    logger: Pick<Logger, 'warn'>,
    /** The reasons accepted; a fix run's own reasons unless a validation passes its wider set. */
    isReason: (reason: string) => reason is RecordedDeclineReason = isDeclineReason,
): DeclineResolution {
    if (!reports?.length) return { declined: [], unresolved: [] };
    const owners = new Map<string, number>();
    for (const comment of selectedComments) {
        for (const finding of comment.actionableFindings) owners.set(finding.id.toUpperCase(), comment.id);
    }
    const mustImplement = new Set(selectedComments.flatMap(comment => comment.mustImplementFindingIds ?? []));
    const accepted: DeclinedFinding[] = [];
    const unexplained = new Map<string, number>();
    for (const report of reports) {
        const commentId = owners.get(report.id);
        if (commentId !== undefined && !mustImplement.has(report.id) && !report.explanation.trim()) {
            logger.warn({ findingId: report.id, reason: report.reason }, `Refusing ${DECLINE_MARKER} line: no explanation was given; the finding stays unresolved`);
            unexplained.set(report.id, commentId);
            continue;
        }
        const problem = !isReason(report.reason) ? 'unknown reason'
            : commentId === undefined ? 'id is not a selected finding'
                : mustImplement.has(report.id) ? 'finding was declined before and selected again explicitly; it may not be declined'
                    : accepted.some(decline => decline.findingId === report.id) ? 'finding was already declined in this run'
                        : null;
        if (problem) {
            logger.warn({ findingId: report.id, reason: report.reason }, `Ignoring ${DECLINE_MARKER} line: ${problem}; the finding counts as addressed`);
            continue;
        }
        accepted.push({ findingId: report.id, commentId: commentId!, reason: report.reason as RecordedDeclineReason, explanation: report.explanation });
    }
    const unresolved = [...unexplained]
        .filter(([findingId]) => !accepted.some(decline => decline.findingId === findingId))
        .map(([findingId, commentId]) => ({ findingId, commentId }));
    return { declined: accepted, unresolved };
}

/** The declines the host accepts; see {@link resolveDeclineReports}. */
export function resolveDeclinedFindings(
    reports: readonly DeclinedFindingReport[] | undefined,
    selectedComments: readonly AIReviewComment[],
    logger: Pick<Logger, 'warn'>,
): DeclinedFinding[] {
    return resolveDeclineReports(reports, selectedComments, logger).declined;
}

/**
 * Decline outcomes handed to the Ultrafix loop: accepted declines, and selected
 * findings whose decline was refused (they stay open, not addressed). Nothing
 * without either, so such a result is unchanged.
 */
export function declinesForLoop(
    declined: readonly DeclinedFinding[],
    unresolved: readonly UnresolvedDecline[] = [],
): { declinedFindings?: DeclinedFinding[]; unresolvedFindings?: UnresolvedDecline[] } {
    return {
        ...(declined.length > 0 && { declinedFindings: [...declined] }),
        ...(unresolved.length > 0 && { unresolvedFindings: [...unresolved] }),
    };
}

/** The `> Addressed …` line of a `/fix` completion comment, naming declined findings separately. */
export function buildReviewFeedbackOutcomeLine(
    addressed: ReviewFeedbackSelection | undefined,
    declined: readonly DeclinedFinding[],
    unresolved: readonly UnresolvedDecline[] = [],
): string {
    const open = new Set(unresolved.map(entry => entry.findingId));
    const selection = addressed && open.size > 0
        ? { ...addressed, findingIds: addressed.findingIds.filter(id => !open.has(id)) }
        : addressed;
    const line = selection ? describeReviewFeedbackOutcome(selection, declined.map(decline => decline.findingId)) : '';
    return line ? `> ${line}\n\n` : '';
}

/** The **Declined findings** section; empty without declines. */
export function buildDeclinedFindingsSection(declined: readonly DeclinedFinding[], redact: (text: string) => string = text => text): string {
    if (declined.length === 0) return '';
    const items = declined.map(decline => `- **${decline.findingId}** (\`${decline.reason}\`): ${redact(decline.explanation)}`);
    return `## Declined Findings\n\n${items.join('\n')}\n\n`;
}

/** The section naming findings declined without an explanation; empty without any. */
export function buildUnresolvedDeclinesSection(unresolved: readonly UnresolvedDecline[]): string {
    if (unresolved.length === 0) return '';
    const items = unresolved.map(entry => `- **${entry.findingId}**: declined without an explanation, so the decline was not accepted. The finding was not addressed and remains open for the next \`/fix\`.`);
    return `## Unresolved Findings\n\n${items.join('\n')}\n\n`;
}
