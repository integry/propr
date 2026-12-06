/**
 * Findings addressed since the previous review of a pull request.
 *
 * A completed `/fix` run writes the findings it addressed into the host-generated
 * outcome line of its completion comment (`> Addressed findings F3, F5 ·
 * declined F4`, see `describeReviewFeedbackOutcome`). The next review is shown
 * the findings addressed by the fix runs posted after the previous review, each
 * with the title and required behavior of the review comment that raised it, and
 * must give a verdict on each one.
 *
 * Only comments authored by the authenticated ProPR identity count, and only
 * the outcome line and the headline above the comment's first section heading:
 * text in the agent's summary is never evidence. The previous review is the
 * newest ProPR comment that parses as a structured review. Only completed runs
 * count: a committed run with a clean headline, or a run that found nothing to
 * change; partial, unfinished and blocked runs are left out. A finding the same
 * run declined (in its outcome line or its footer markers) is left out, and so
 * is any finding the declined findings section lists (`collectReviewDeclinedFindings`),
 * whichever comment declined it and whenever: that section covers it.
 */

import type { Logger } from 'pino';
import { footerMarkerLines } from './reviewFollowupRequests.js';
import { parseStructuredReview } from './reviewOutputParser.js';
import { collectReviewDeclinedFindings, type DeclineSourceComment } from './reviewDeclinedFindings.js';

export interface ReviewAddressedFinding {
    findingId: string;
    /** The fix summary comment that reported the finding as addressed. */
    summaryCommentId: number;
    addressedAt: string;
    /** Short hash of the fix run's commit; absent when the run committed nothing. */
    commit?: string;
    /** The review comment that raised the finding; absent when no earlier ProPR review names it. */
    reviewCommentId?: number;
    title?: string;
    requiredBehavior?: string;
}

/** At most this many addressed findings are shown; the rest are counted. */
export const MAX_REVIEW_ADDRESSED_FINDINGS = 30;
const MAX_TITLE_CHARS = 200;
const MAX_REQUIRED_BEHAVIOR_CHARS = 600;

const COMMITTED_HEADLINE = /^✅ \*\*Applied the requested follow-up changes\*\* in commit ([0-9a-f]{7,40})\b/;
const NO_CHANGE_HEADLINE = /^ℹ️ \*\*Analyzed the follow-up request\*\*/;
// The outcome line of `describeReviewFeedbackOutcome`: `Addressed findings F1, F2 · declined F3 · suggestions S4`, or
// `Declined F3`. The review-count line above it (`> Addressed 2 AI review comments (IDs: …)`) is not an outcome line.
const ADDRESSED_OUTCOME_LINE = /^> Addressed ((?:findings?|declined|suggestions?) .+)$/;
const DECLINED_OUTCOME_LINE = /^> Declined (F[1-9]\d*(?:, F[1-9]\d*)*)$/;
const FINDING_ID = /\bF[1-9]\d*\b/g;
const DECLINE_MARKER = /^<!-- propr:declined-finding finding-id=(F[1-9]\d*) /;

interface FixRunOutcome { addressed: string[]; declined: Set<string>; commit?: string }
type ReviewFindings = Map<string, { title: string; requiredBehavior: string }>;

/** The lines above the comment's first section heading, where ProPR writes the headline and outcome line. */
function preambleLines(body: string): string[] {
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    const end = lines.findIndex(line => /^#{1,6}[ \t]/.test(line));
    return end === -1 ? lines : lines.slice(0, end);
}

/** Addressed and declined finding ids of a completed fix summary; undefined for any other comment. */
function parseFixRun(body: string): FixRunOutcome | undefined {
    const lines = preambleLines(body);
    const headline = lines[0]?.trim() ?? '';
    const committed = COMMITTED_HEADLINE.exec(headline);
    if (!committed && !NO_CHANGE_HEADLINE.test(headline)) return undefined;
    // An unfinished run says so in a warning above its outcome line.
    if (lines.some(line => line.startsWith('> [!WARNING]'))) return undefined;
    const outcome = lines
        .map(line => line.trim())
        .map(line => ADDRESSED_OUTCOME_LINE.exec(line) ?? DECLINED_OUTCOME_LINE.exec(line))
        .find(Boolean);
    if (!outcome) return undefined;
    const addressed: string[] = [];
    const declined = new Set<string>();
    const declinedOnly = outcome[0].startsWith('> Declined');
    for (const part of outcome[1].split(' · ')) {
        const ids = part.match(FINDING_ID) ?? [];
        if (declinedOnly || part.startsWith('declined')) ids.forEach(id => declined.add(id));
        else if (/^findings? /.test(part)) addressed.push(...ids);
    }
    for (const line of footerMarkerLines(body)) {
        const marker = DECLINE_MARKER.exec(line);
        if (marker) declined.add(marker[1]);
    }
    return { addressed: addressed.filter(id => !declined.has(id)), declined, ...(committed && { commit: committed[1] }) };
}

/** Title and required behavior of each finding of a ProPR review comment; undefined when it is not a review. */
function reviewFindings(body: string): ReviewFindings | undefined {
    const review = parseStructuredReview(body);
    if (review.status === 'invalid') return undefined;
    return new Map(review.actionableFindings.map(finding => [finding.id.toUpperCase(), { title: finding.title, requiredBehavior: finding.violatedRequirement }]));
}

/** The newest review before `index` that raised `findingId`. */
function raisingReview(reviews: ReadonlyArray<{ index: number; id: number; findings: ReviewFindings }>, index: number, findingId: string) {
    for (let at = reviews.length - 1; at >= 0; at--) {
        const review = reviews[at];
        if (review.index < index && review.findings.has(findingId)) return { id: review.id, ...review.findings.get(findingId)! };
    }
    return undefined;
}

/**
 * The findings completed fix runs addressed since the previous review, newest
 * first. `botLogin` must be the authenticated ProPR identity; any other
 * author's comment is ignored. A finding addressed more than once keeps its
 * latest run; one declined by a later run, or listed in the declined findings
 * section, is left out.
 */
export function collectReviewAddressedFindings(
    comments: readonly DeclineSourceComment[],
    botLogin: string | undefined,
): ReviewAddressedFinding[] {
    if (!botLogin) return [];
    const chronological = comments
        .filter(comment => comment.user?.login === botLogin && comment.body)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime() || a.id - b.id);
    const reviews: Array<{ index: number; id: number; findings: ReviewFindings }> = [];
    const runs: Array<{ index: number; comment: DeclineSourceComment; outcome: FixRunOutcome }> = [];
    chronological.forEach((comment, index) => {
        const outcome = parseFixRun(comment.body!);
        if (outcome) {
            runs.push({ index, comment, outcome });
            return;
        }
        const findings = reviewFindings(comment.body!);
        if (findings) reviews.push({ index, id: comment.id, findings });
    });
    if (reviews.length === 0) return [];
    const since = reviews[reviews.length - 1].index;
    const addressed = new Map<string, ReviewAddressedFinding>();
    for (const { index, comment, outcome } of runs) {
        if (index < since) continue;
        for (const id of outcome.declined) addressed.delete(id);
        for (const findingId of outcome.addressed) {
            const original = raisingReview(reviews, index, findingId);
            addressed.set(findingId, {
                findingId,
                summaryCommentId: comment.id,
                addressedAt: comment.created_at,
                ...(outcome.commit && { commit: outcome.commit }),
                ...(original && { reviewCommentId: original.id, title: original.title, requiredBehavior: original.requiredBehavior }),
            });
        }
    }
    // A finding the declined findings section lists is left out here, whichever comment declined it, so the
    // review is never told to treat one finding both as declined and as addressed.
    const inDeclinedSection = new Set(collectReviewDeclinedFindings(comments, botLogin).map(decline => decline.findingId));
    // Newest run first; one run's findings in finding order.
    return [...addressed.values()].filter(finding => !inDeclinedSection.has(finding.findingId)).sort((a, b) => b.summaryCommentId - a.summaryCommentId || Number(a.findingId.slice(1)) - Number(b.findingId.slice(1)));
}

function bound(text: string, max: number): string {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

function formatAddressed(finding: ReviewAddressedFinding): string {
    const heading = finding.title ? `**${finding.findingId}: ${bound(finding.title, MAX_TITLE_CHARS)}**` : `**${finding.findingId}**`;
    const commit = finding.commit ? `commit ${finding.commit}` : 'no commit; the fix run found nothing to change';
    const source = finding.reviewCommentId !== undefined
        ? `review comment ${finding.reviewCommentId}`
        : 'the review comment that raised it is no longer available';
    const lines = [`- ${heading} — addressed in ${commit} (${source}; fix summary comment ${finding.summaryCommentId})`];
    if (finding.requiredBehavior) lines.push(`  - Required behavior: ${bound(finding.requiredBehavior, MAX_REQUIRED_BEHAVIOR_CHARS)}`);
    return lines.join('\n');
}

/**
 * Prompt text for the review's addressed findings section, newest first;
 * empty without any. At most {@link MAX_REVIEW_ADDRESSED_FINDINGS} are listed,
 * with a count of the rest.
 */
export function formatReviewAddressedFindings(findings: readonly ReviewAddressedFinding[]): string {
    if (findings.length === 0) return '';
    const newestFirst = [...findings].sort((a, b) => new Date(b.addressedAt).getTime() - new Date(a.addressedAt).getTime());
    const listed = newestFirst.slice(0, MAX_REVIEW_ADDRESSED_FINDINGS).map(formatAddressed);
    const omitted = findings.length - MAX_REVIEW_ADDRESSED_FINDINGS;
    if (omitted > 0) listed.push(`[${omitted} older addressed finding${omitted === 1 ? ' was' : 's were'} left out of this list.]`);
    return listed.join('\n');
}

/**
 * The review prompt's addressed findings text for this PR, or undefined when
 * no completed fix run addressed a finding since the previous review, logging
 * which findings the review is asked to verify.
 */
export function collectLoggedAddressedFindings(
    comments: readonly DeclineSourceComment[],
    botLogin: string | undefined,
    pullRequestNumber: number,
    logger: Pick<Logger, 'info'>,
): string | undefined {
    const findings = collectReviewAddressedFindings(comments, botLogin);
    if (findings.length === 0) return undefined;
    logger.info({ pullRequestNumber, addressedFindings: findings.map(finding => `${finding.findingId}@${finding.commit ?? 'no-commit'}`) }, 'Including addressed findings in the review prompt');
    return formatReviewAddressedFindings(findings);
}
