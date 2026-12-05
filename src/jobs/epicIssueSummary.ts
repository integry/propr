/**
 * Issue body summaries for the objective of an epic integration review.
 *
 * The summaries share a total character budget, divided across the merged
 * issues with a floor and a ceiling per issue; an issue shorter than its
 * share leaves the rest to the others. An issue body that fits its
 * allowance is carried exactly as written. A longer one keeps, in this order
 * of priority, its opening (the goal), its acceptance criteria and then the
 * rest of the body from the top, each cut at a sentence or list-item
 * boundary, and ends with a marker saying the summary is shortened.
 */

import { extractAcceptanceCriteria } from '@propr/shared';

/** Total characters of issue summaries in one epic objective. */
export const EPIC_ISSUE_SUMMARIES_TOTAL_CHARS = 30_000;
/**
 * Smallest allowance of one issue summary while the total budget can hold it,
 * i.e. for up to TOTAL / MIN (50) issues; larger plans split the total evenly.
 */
export const EPIC_ISSUE_SUMMARY_MIN_CHARS = 600;
/** Largest allowance of one issue summary, however few issues the plan has. */
export const EPIC_ISSUE_SUMMARY_MAX_CHARS = 4_000;

/** Ends a shortened summary; counted in its allowance. */
export const EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER = '[Summary shortened to fit the epic review objective; the rest of the issue body is omitted.]';

const SEPARATOR = '\n\n';

/** The body with line endings normalised and surrounding blank space trimmed. */
export function normalizeIssueBody(body: string | null | undefined): string {
    return (body ?? '').replace(/\r\n?/g, '\n').trim();
}

/**
 * Per-issue allowances for bodies of the given lengths: the total budget is
 * shared out evenly, an issue shorter than its share takes only its length,
 * and no allowance exceeds the ceiling. The total is never exceeded: every
 * allowance reaches the floor whenever the plan is small enough for the
 * budget to hold it (50 long issues at the default constants); past that, the
 * budget is split evenly below the floor rather than overrun.
 */
export function allocateEpicIssueSummaryAllowances(
    lengths: readonly number[],
    total = EPIC_ISSUE_SUMMARIES_TOTAL_CHARS,
    max = EPIC_ISSUE_SUMMARY_MAX_CHARS,
): number[] {
    const allowances = new Array<number>(lengths.length).fill(0);
    const order = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length);
    let remaining = total;
    order.forEach(({ length, index }, position) => {
        const share = Math.min(max, Math.floor(remaining / (order.length - position)));
        allowances[index] = Math.min(length, share);
        remaining -= allowances[index];
    });
    return allowances;
}

const BLOCK_START = /^\s*(?:$|[-*+]\s|\d{1,9}[.)]\s|#{1,6}(?:\s|$)|\||>|```|~~~)/;
const SENTENCE_END = /[.!?]["')\]`*_]*(?=\s|$)/g;

/**
 * The longest prefix of `text`, at most `max` characters, that ends at a
 * sentence end or at the end of a line followed by a blank line, a new block
 * or a list item, so a list item ends only where all its lines end. Empty
 * when there is no such boundary.
 */
export function cutAtBoundary(text: string, max: number): string {
    if (text.length <= max) return text;
    if (max <= 0) return '';
    let best = 0;
    for (const match of text.matchAll(SENTENCE_END)) {
        const end = match.index + match[0].length;
        if (end > max) break;
        best = Math.max(best, end);
    }
    const lines = text.split('\n');
    let offset = 0;
    for (let index = 0; index < lines.length - 1; index++) {
        const end = offset + lines[index].length;
        if (end > max) break;
        if (lines[index].trim() && BLOCK_START.test(lines[index + 1])) best = Math.max(best, end);
        offset = end + 1;
    }
    return text.slice(0, best).trimEnd();
}

/** Fenced code opener or closer. */
const FENCE = /^\s{0,3}(```|~~~)/;
const ATX_HEADING = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;

function isAcceptanceHeadingText(text: string): boolean {
    return text.replace(/[*_`]/g, '').replace(/:\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase() === 'acceptance criteria';
}

/** The body without its ATX "Acceptance criteria" section, when one is found outside code. */
function withoutAcceptanceSection(body: string): string {
    const lines = body.split('\n');
    let fence: string | null = null;
    let start = -1;
    let level = 0;
    for (let index = 0; index < lines.length; index++) {
        const fenceMatch = FENCE.exec(lines[index]);
        if (fenceMatch) {
            if (fence === null) fence = fenceMatch[1];
            else if (fence === fenceMatch[1]) fence = null;
            continue;
        }
        if (fence !== null) continue;
        const heading = ATX_HEADING.exec(lines[index]);
        if (!heading) continue;
        if (start < 0) {
            if (isAcceptanceHeadingText(heading[2] ?? '')) {
                start = index;
                level = heading[1].length;
            }
        } else if (heading[1].length <= level) {
            return [...lines.slice(0, start), ...lines.slice(index)].join('\n').trim();
        }
    }
    return start < 0 ? body : lines.slice(0, start).join('\n').trim();
}

/** The leading headings plus the first paragraph or list of the body, and the blocks after it. */
function splitOpening(body: string): { opening: string; rest: string } {
    const blocks = body.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean);
    let end = 0;
    while (end < blocks.length && /^#{1,6}\s/.test(blocks[end]) && !blocks[end].includes('\n')) end++;
    end = Math.min(blocks.length, end + 1);
    return { opening: blocks.slice(0, end).join(SEPARATOR), rest: blocks.slice(end).join(SEPARATOR) };
}

/**
 * The summary of one issue body within `allowance` characters: the body
 * exactly as written when it fits; otherwise, from its normalised text, the
 * opening, the acceptance criteria and the rest of the body from the top,
 * each cut at a sentence or list-item boundary, followed by the truncation
 * marker. Criteria that fit whole beside the marker have their room reserved
 * before the opening is cut. A piece with no complete sentence or list item
 * within its room is left out, never cut mid-sentence; when nothing fits, the
 * summary is the marker alone, and empty when not even the marker fits.
 */
export function summarizeEpicIssueBody(body: string | null | undefined, allowance: number): string {
    const original = body ?? '';
    if (original.length <= allowance) return original;
    const text = normalizeIssueBody(original);
    // Only line endings and surrounding blank space differ, so nothing is omitted.
    if (text.length <= allowance) return text;

    // Every criterion, whole: the summary allowance, not the extractor's reporting limits, bounds them.
    const criteria = extractAcceptanceCriteria(text, { maxCriteria: Infinity, maxLength: Infinity });
    const { opening, rest } = splitOpening(criteria.length > 0 ? withoutAcceptanceSection(text) : text);
    const criteriaText = criteria.length > 0 ? `Acceptance criteria:\n${criteria.map(criterion => `- ${criterion.text}`).join('\n')}` : '';

    // Characters left for the pieces, each of which takes a separator before the marker.
    let room = allowance - EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length;
    if (room < 0) return '';
    const fullCriteriaFits = !!criteriaText && criteriaText.length + SEPARATOR.length <= room;
    const reserved = fullCriteriaFits ? criteriaText.length + SEPARATOR.length : 0;

    const keptOpening = cutAtBoundary(opening, room - reserved - SEPARATOR.length);
    if (keptOpening) room -= keptOpening.length + SEPARATOR.length;

    let keptCriteria = '';
    if (fullCriteriaFits) keptCriteria = criteriaText;
    else if (criteriaText) {
        keptCriteria = cutAtBoundary(criteriaText, room - SEPARATOR.length);
        // A heading without a single criterion under it says nothing.
        if (!keptCriteria.includes('\n- ')) keptCriteria = '';
    }
    if (keptCriteria) room -= keptCriteria.length + SEPARATOR.length;

    const keptRest = rest ? cutAtBoundary(rest, room - SEPARATOR.length) : '';
    const pieces = [keptOpening, keptRest, keptCriteria].filter(Boolean);
    return [...pieces, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER].join(SEPARATOR);
}

/** The summary of each issue body, in the given order, within the shared budget. */
export function summarizeEpicIssueBodies(bodies: readonly (string | null | undefined)[]): string[] {
    const allowances = allocateEpicIssueSummaryAllowances(bodies.map(body => (body ?? '').length));
    return bodies.map((body, index) => summarizeEpicIssueBody(body, allowances[index]));
}
