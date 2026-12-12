/**
 * The "Finding validation" comment a `/validate` run posts, and the reading of
 * it back: the reproduction of each `confirmed` finding is handed to a later
 * `/fix` run that selects that finding.
 *
 * A `not_reproduced` or `out_of_scope` verdict is also a decline: the comment carries the
 * **Declined Findings** section and the hidden `propr:declined-finding`
 * footer markers a `/fix` completion carries, so the next review reads it
 * through `reviewDeclinedFindings.ts` without change.
 *
 * Only comments authored by the authenticated ProPR identity count, and only
 * `propr:validated-finding` markers in the trailing footer: marker text quoted
 * anywhere else is not evidence.
 */
import type { ValidationVerdict } from '@propr/shared';
import type { AIReviewComment } from './reviewCommentGatherer.js';
import { buildDeclinedFindingsSection, type DeclinedFinding } from './reviewFindingDeclines.js';

/** A verdict the host accepted for one selected finding. */
export interface FindingVerdict {
    findingId: string;
    /** The review comment the finding came from. */
    commentId: number;
    verdict: ValidationVerdict;
    /** What was run and what happened; one line, bounded. */
    evidence: string;
}

export const VALIDATION_COMMENT_TITLE = 'Finding validation';
const SECTION_HEADING = /^##[ \t]+Finding Validation[ \t]*$/i;
const SECTION_ITEM = /^- \*\*(F[1-9]\d*)\*\* \(`([a-z_]+)`\):[ \t]*(.*)$/;
const VALIDATED_MARKER_LINE = /^<!-- propr:validated-finding finding-id=(F[1-9]\d*) review-comment-id=([1-9]\d*) verdict=([a-z_]+) -->$/;
/** Same set as the follow-up evidence reader's footer (`reviewFollowupRequests.ts`). */
const FOOTER_MARKER_LINE = /^<!-- propr:(?:work-evidence|accepted-request|declined-finding|validated-finding) [^>]*-->$/;

const VERDICT_MEANING: Record<ValidationVerdict, string> = {
    confirmed: 'the failure was demonstrated; the finding stays open and `/fix` receives this reproduction',
    not_reproduced: 'a genuine attempt did not show the failure; the finding is declined and left out of `/fix`',
    not_testable: 'the finding cannot be demonstrated by running something; it stays open',
    out_of_scope: 'the finding falls under a scope exclusion of the issue, the plan or a `/scope` decision; it is demoted to a suggestion, declined and left out of `/fix`',
};

/** One hidden marker per verdict, beside the work-evidence and decline markers of the footer. */
export function buildValidatedFindingMarkers(verdicts: readonly FindingVerdict[]): string {
    return verdicts
        .filter(verdict => Number.isSafeInteger(verdict.commentId) && verdict.commentId > 0 && /^F[1-9][0-9]*$/.test(verdict.findingId))
        .map(verdict => `<!-- propr:validated-finding finding-id=${verdict.findingId} review-comment-id=${verdict.commentId} verdict=${verdict.verdict} -->`)
        .join('\n');
}

export interface ValidationCommentInput {
    authorsText: string;
    /** The pull request head the run checked out. */
    headSha: string;
    /** Every finding the run was given, in order. */
    findingIds: readonly string[];
    verdicts: readonly FindingVerdict[];
    /** The `not_reproduced` verdicts recorded as declines. */
    declined: readonly DeclinedFinding[];
    /** Suggestions named on the command line; they are never validated. */
    ignoredSuggestionIds?: readonly string[];
    taskUrl: string;
    /** Ending lines: the slash-command help, the attribution and the completed footer (markers last). */
    footer: { help: string; attribution: string; evidence: string };
    redact?: (text: string) => string;
}

function verdictLines(input: ValidationCommentInput, redact: (text: string) => string): string[] {
    return input.findingIds.map(findingId => {
        const verdict = input.verdicts.find(entry => entry.findingId === findingId);
        if (!verdict) return `- **${findingId}**: no verdict. The finding stays open and unchanged.`;
        return `- **${findingId}** (\`${verdict.verdict}\`): ${redact(verdict.evidence)}`;
    });
}

/** The body of the "Finding validation" comment. */
export function buildValidationCommentBody(input: ValidationCommentInput): string {
    const redact = input.redact ?? (text => text);
    const sections = [
        `🧪 **${VALIDATION_COMMENT_TITLE}** requested by ${input.authorsText}`,
        `Tried to demonstrate ${input.findingIds.join(', ')} in a checkout of \`${input.headSha.slice(0, 7)}\`. `
            + 'Nothing was committed or pushed; anything the run wrote was discarded with its workspace.',
        ['## Finding Validation', '', ...verdictLines(input, redact)].join('\n'),
        (Object.keys(VERDICT_MEANING) as ValidationVerdict[]).map(verdict => `> \`${verdict}\`: ${VERDICT_MEANING[verdict]}.`).join('\n>\n'),
    ];
    if (input.ignoredSuggestionIds?.length) {
        sections.push(`Suggestions are not validated: ${input.ignoredSuggestionIds.join(', ')} ${input.ignoredSuggestionIds.length === 1 ? 'was' : 'were'} left out.`);
    }
    const declinedSection = buildDeclinedFindingsSection(input.declined, redact).trim();
    if (declinedSection) sections.push(declinedSection);
    sections.push(`[View Task Execution](${input.taskUrl})`);
    return `${sections.join('\n\n')}\n\n---\n${input.footer.help}${input.footer.attribution}\n${input.footer.evidence}`;
}

/** The reply to a `/validate` that resolved to no open merge blocker; no run is started. */
export function buildNothingToValidateBody(problems: readonly string[], taskUrl: string, evidence: string): string {
    return [
        'ℹ️ **Nothing to validate.**',
        'This `/validate` command resolved to no open merge blocker, so no validation run was started.',
        ...problems,
        'Name open `F#` findings from a current review, for example `/validate F3 F5`, or use `/validate` alone for every open merge blocker. '
            + 'Suggestions are not validated, and a finding that was already declined is not open.',
        `[View Task Execution](${taskUrl})`,
    ].join('\n\n') + evidence;
}

export interface ValidationSourceComment {
    id: number;
    user: { login: string; type?: string } | null;
    body?: string | null;
    created_at: string;
}

function footerMarkerLines(body: string): string[] {
    const lines = body.replace(/\r\n?/g, '\n').trimEnd().split('\n');
    let start = lines.length;
    while (start > 0 && FOOTER_MARKER_LINE.test(lines[start - 1])) start--;
    return lines.slice(start);
}

/** Evidence by finding id from the comment's Finding Validation section. */
function sectionItems(body: string): Map<string, string> {
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    const items = new Map<string, string>();
    const start = lines.findIndex(line => SECTION_HEADING.test(line.trim()));
    if (start === -1) return items;
    for (const raw of lines.slice(start + 1)) {
        const line = raw.trim();
        if (!line) continue;
        const match = SECTION_ITEM.exec(line);
        if (!match) {
            if (line.startsWith('- **')) continue;
            break;
        }
        if (!items.has(match[1])) items.set(match[1], match[3].trim());
    }
    return items;
}

/**
 * The confirmed reproductions on this pull request, keyed by
 * `<review comment id>:<finding id>`; the latest validation of a finding wins,
 * and a later verdict other than `confirmed` removes its reproduction.
 */
export function collectConfirmedReproductions(
    comments: readonly ValidationSourceComment[],
    botLogin: string | undefined,
): Map<string, string> {
    const reproductions = new Map<string, string>();
    if (!botLogin) return reproductions;
    const own = comments
        .filter(comment => comment.user?.login === botLogin && comment.body?.includes('propr:validated-finding'))
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime() || a.id - b.id);
    for (const comment of own) {
        const items = sectionItems(comment.body!);
        for (const line of footerMarkerLines(comment.body!)) {
            const match = VALIDATED_MARKER_LINE.exec(line);
            if (!match) continue;
            const key = `${Number(match[2])}:${match[1]}`;
            const evidence = items.get(match[1]);
            if (match[3] === 'confirmed' && evidence) reproductions.set(key, evidence);
            else reproductions.delete(key);
        }
    }
    return reproductions;
}

/** The selected comments with the confirmed reproduction of each of their findings attached. */
export function withConfirmedReproductions(comments: readonly AIReviewComment[], reproductions: ReadonlyMap<string, string>): AIReviewComment[] {
    if (reproductions.size === 0) return [...comments];
    return comments.map(comment => {
        const found = comment.actionableFindings.flatMap(finding => {
            const id = finding.id.toUpperCase();
            const evidence = reproductions.get(`${comment.id}:${id}`);
            return evidence ? [[id, evidence] as const] : [];
        });
        return found.length > 0 ? { ...comment, confirmedReproductions: Object.fromEntries(found) } : comment;
    });
}
