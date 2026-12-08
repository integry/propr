/**
 * Declined findings for PR reviews.
 *
 * A `/fix` run may decline a selected review finding (see
 * `reviewFindingDeclines.ts`). Its completion comment then carries a
 * **Declined Findings** section with one item per decline and, in its footer,
 * one hidden `propr:declined-finding` marker naming the finding, the review
 * comment it came from and the reason. The next review is shown these
 * declines so it honours them instead of raising the same finding again.
 *
 * Only comments authored by the authenticated ProPR identity count, as for
 * authorized follow-up requests, and only markers in the comment's trailing
 * completion footer (read as the follow-up evidence reader reads it): marker
 * text elsewhere — a fenced example in an API follow-up request ProPR posted,
 * a review, an agent summary — is not evidence. The section is likewise looked
 * up outside fenced code. A decline needs both its marker and its item
 * in the section: a user withdraws a decline by deleting its item (or the
 * whole section) from the comment, and an edited explanation is used as edited.
 * The original finding's title and required behavior come from the named
 * review comment; when it cannot be read, only the id, reason and explanation
 * are shown.
 */

import type { Logger } from 'pino';
import { isRecordedDeclineReason, topLevelMarkerLineIndexes, type RecordedDeclineReason } from '@propr/shared';
import { footerMarkerLines } from './reviewFollowupRequests.js';
import { parseStructuredReview } from './reviewOutputParser.js';
import { OUT_OF_SCOPE_DECLINE_LABEL } from './reviewScopeExclusionsSection.js';

export interface DeclineSourceComment {
    id: number;
    user: { login: string; type?: string } | null;
    body?: string | null;
    created_at: string;
}

export interface ReviewDeclinedFinding {
    findingId: string;
    reviewCommentId: number;
    /** The fix summary comment that declined the finding. */
    summaryCommentId: number;
    declinedAt: string;
    reason: RecordedDeclineReason;
    explanation: string;
    /** From the original review; absent when that comment is unavailable or no longer names the finding. */
    title?: string;
    requiredBehavior?: string;
}

/** At most this many declines are shown; the rest are counted. */
export const MAX_REVIEW_DECLINED_FINDINGS = 30;
const MAX_TITLE_CHARS = 200;
const MAX_REQUIRED_BEHAVIOR_CHARS = 600;
const MAX_EXPLANATION_CHARS = 800;

const DECLINE_MARKER_LINE = /^<!-- propr:declined-finding finding-id=(F[1-9]\d*) review-comment-id=([1-9]\d*) reason=([a-z_]+) -->$/;
/** What earlier fix summaries printed for a decline without an explanation. */
const MISSING_EXPLANATION_PLACEHOLDER = 'No explanation was given.';
const SECTION_HEADING = /^##[ \t]+Declined Findings[ \t]*$/i;
const SECTION_ITEM = /^- \*\*(F[1-9]\d*)\*\* \(`([a-z_]+)`\):[ \t]*(.*)$/;

interface DeclineMarker { findingId: string; reviewCommentId: number; reason: RecordedDeclineReason }

/** The decline markers of a comment's trailing completion footer; markers anywhere else are ignored. */
function footerMarkers(body: string): DeclineMarker[] {
    const found: DeclineMarker[] = [];
    for (const line of footerMarkerLines(body)) {
        const match = DECLINE_MARKER_LINE.exec(line);
        const reviewCommentId = match ? Number(match[2]) : NaN;
        if (!match || !isRecordedDeclineReason(match[3]) || !Number.isSafeInteger(reviewCommentId)) continue;
        found.push({ findingId: match[1], reviewCommentId, reason: match[3] });
    }
    return found;
}

/** A line that ends the section whatever precedes it: a heading, a thematic break or a hidden marker. */
const SECTION_BOUNDARY = /^(?:#{1,6}(?:[ \t]|$)|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|<!--)/;

/**
 * Explanations by finding id from the comment's Declined Findings section;
 * empty when the section is gone. The heading counts only at the top level,
 * never inside a fenced code block, blockquote or list. An item's explanation runs over its
 * continuation lines (indented, or directly following its text) up to the
 * next item or the end of the section, so an edited multiline explanation is
 * kept whole and the items after it are still read.
 */
function sectionItems(lines: readonly string[]): Map<string, string> {
    const items = new Map<string, string>();
    const start = topLevelMarkerLineIndexes(lines, '#').find(index => SECTION_HEADING.test(lines[index].trim()));
    if (start === undefined) return items;
    let current: { id: string; text: string[] } | undefined;
    let afterBlank = false;
    const finish = () => {
        if (current && !items.has(current.id)) items.set(current.id, current.text.join('\n').trim());
        current = undefined;
    };
    for (let index = start + 1; index < lines.length; index++) {
        const raw = lines[index];
        const line = raw.trim();
        // Blank lines do not end the section: deleting one item's text leaves one between the others.
        if (!line) {
            afterBlank = true;
            continue;
        }
        const match = SECTION_ITEM.exec(line);
        if (match) {
            finish();
            current = { id: match[1], text: [match[3]] };
        } else if (SECTION_BOUNDARY.test(line)) {
            break;
        } else if (current && (/^[ \t]/.test(raw) || !afterBlank)) {
            // Continuation text of the current item's explanation.
            current.text.push(line);
        } else {
            // Unindented text after a blank line is a new paragraph past the list.
            break;
        }
        afterBlank = false;
    }
    finish();
    return items;
}

function bound(text: string, max: number): string {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** Title and required behavior of each finding of a ProPR review comment, by id. */
function reviewFindings(comment: DeclineSourceComment | undefined): Map<string, { title: string; requiredBehavior: string }> | undefined {
    if (!comment?.body) return undefined;
    const review = parseStructuredReview(comment.body);
    if (review.status === 'invalid') return undefined;
    return new Map(review.actionableFindings.map(finding => [finding.id.toUpperCase(), { title: finding.title, requiredBehavior: finding.violatedRequirement }]));
}

/**
 * The findings declined on this pull request, in finding order. `botLogin`
 * must be the authenticated ProPR identity; markers in any other author's
 * comment, or outside the trailing completion footer, are ignored. A finding declined more than once keeps its latest decline.
 */
export function collectReviewDeclinedFindings(
    comments: readonly DeclineSourceComment[],
    botLogin: string | undefined,
): ReviewDeclinedFinding[] {
    if (!botLogin) return [];
    const own = comments.filter(comment => comment.user?.login === botLogin && comment.body);
    const byId = new Map(own.map(comment => [comment.id, comment]));
    const parsedReviews = new Map<number, ReturnType<typeof reviewFindings>>();
    const declines = new Map<string, ReviewDeclinedFinding>();
    const chronological = [...own].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime() || a.id - b.id);
    for (const comment of chronological) {
        if (!comment.body!.includes('propr:declined-finding')) continue;
        const found = footerMarkers(comment.body!);
        if (found.length === 0) continue;
        const items = sectionItems(comment.body!.replace(/\r\n?/g, '\n').split('\n'));
        for (const marker of found) {
            const explanation = items.get(marker.findingId);
            // The item was removed from the section, or it has no explanation (including the
            // placeholder earlier summaries printed for one): a decline needs one.
            if (!explanation || explanation === MISSING_EXPLANATION_PLACEHOLDER) continue;
            if (!parsedReviews.has(marker.reviewCommentId)) parsedReviews.set(marker.reviewCommentId, reviewFindings(byId.get(marker.reviewCommentId)));
            const original = parsedReviews.get(marker.reviewCommentId)?.get(marker.findingId);
            declines.set(`${marker.reviewCommentId}:${marker.findingId}`, {
                findingId: marker.findingId,
                reviewCommentId: marker.reviewCommentId,
                summaryCommentId: comment.id,
                declinedAt: comment.created_at,
                reason: marker.reason,
                explanation,
                ...(original && { title: original.title, requiredBehavior: original.requiredBehavior }),
            });
        }
    }
    return [...declines.values()].sort((a, b) => Number(a.findingId.slice(1)) - Number(b.findingId.slice(1)) || a.reviewCommentId - b.reviewCommentId);
}

function formatDecline(decline: ReviewDeclinedFinding): string {
    const heading = decline.title ? `**${decline.findingId}: ${bound(decline.title, MAX_TITLE_CHARS)}**` : `**${decline.findingId}**`;
    const source = decline.title
        ? `review comment ${decline.reviewCommentId}`
        : `review comment ${decline.reviewCommentId}, which is no longer available`;
    const outOfScope = decline.reason === 'out_of_scope';
    const lines = [outOfScope
        ? `- ${heading} — ${OUT_OF_SCOPE_DECLINE_LABEL} by a finding validation (${source}; validation comment ${decline.summaryCommentId})`
        : `- ${heading} — declined as \`${decline.reason}\` (${source}; fix summary comment ${decline.summaryCommentId})`];
    if (decline.requiredBehavior) lines.push(`  - Required behavior: ${bound(decline.requiredBehavior, MAX_REQUIRED_BEHAVIOR_CHARS)}`);
    lines.push(`  - ${outOfScope ? 'Exclusion it falls under, per the validation' : 'Fix agent\'s explanation'}: ${bound(decline.explanation, MAX_EXPLANATION_CHARS)}`);
    return lines.join('\n');
}

/**
 * Prompt text for the review's declined findings section; empty without
 * declines. At most {@link MAX_REVIEW_DECLINED_FINDINGS} are listed — the most
 * recently declined — with a count of the rest.
 */
export function formatReviewDeclinedFindings(declines: readonly ReviewDeclinedFinding[]): string {
    if (declines.length === 0) return '';
    const newestFirst = [...declines].sort((a, b) => new Date(b.declinedAt).getTime() - new Date(a.declinedAt).getTime());
    const shown = new Set(newestFirst.slice(0, MAX_REVIEW_DECLINED_FINDINGS));
    const listed = declines.filter(decline => shown.has(decline)).map(formatDecline);
    const omitted = declines.length - shown.size;
    if (omitted > 0) listed.push(`[${omitted} older declined finding${omitted === 1 ? ' was' : 's were'} left out of this list.]`);
    return listed.join('\n');
}

/**
 * The review prompt's declined findings text for this PR, or undefined when
 * nothing was declined, logging which declines the review is shown.
 */
export function collectLoggedDeclinedFindings(
    comments: readonly DeclineSourceComment[],
    botLogin: string | undefined,
    pullRequestNumber: number,
    logger: Pick<Logger, 'info'>,
): string | undefined {
    const declines = collectReviewDeclinedFindings(comments, botLogin);
    if (declines.length === 0) return undefined;
    logger.info({ pullRequestNumber, declinedFindings: declines.map(decline => `${decline.findingId}@${decline.reviewCommentId}`) }, 'Including declined findings in the review prompt');
    return formatReviewDeclinedFindings(declines);
}
