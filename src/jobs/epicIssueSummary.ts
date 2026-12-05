/**
 * Issue body summaries for the objective of an epic integration review.
 *
 * The summaries share a total character budget, divided across the merged
 * issues with a floor and a ceiling per issue; an issue shorter than its
 * share leaves the rest to the others. An issue body that fits its
 * allowance is carried exactly as written. A longer one is read as Markdown
 * and keeps whole top-level blocks, sliced from the body as written, in this
 * order of priority: the opening paragraph, the acceptance criteria section,
 * then the rest from the top. A block that does not fit is left out whole,
 * except an opening paragraph larger than the whole allowance, which is cut.
 * The kept blocks appear in their original order, followed by a marker saying
 * the summary is shortened. A summary may be
 * shorter than its allowance: the floor bounds the allowance, not the text.
 */

import { markdownBlocks, type MarkdownBlock } from '@propr/shared';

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

/**
 * The blocks to keep, by index, in order of priority: the opening paragraph,
 * the acceptance criteria section (the heading and the blocks up to the next
 * heading of its level, or the whole block the heading is nested in), then
 * every block from the top.
 */
function priorityGroups(blocks: readonly MarkdownBlock[]): number[][] {
    const opening = blocks.findIndex(block => block.type === 'paragraph');
    const heading = blocks.findIndex(block => block.acceptanceHeading);
    const criteria: number[] = [];
    if (heading >= 0) criteria.push(heading);
    if (heading >= 0 && blocks[heading].type === 'heading') {
        for (let index = heading + 1; index < blocks.length; index++) {
            if (blocks[index].type === 'heading' && blocks[index].depth <= blocks[heading].depth) break;
            criteria.push(index);
        }
    }
    return [opening >= 0 ? [opening] : [], criteria, blocks.map((_, index) => index)];
}

/**
 * The kept blocks of `text` in their original order: as written between
 * neighbours, separated by a blank line where blocks are left out or cut.
 * A block in `cuts` is replaced by its cut text.
 */
function joinBlocks(text: string, blocks: readonly MarkdownBlock[], kept: ReadonlySet<number>, cuts: ReadonlyMap<number, string>): string {
    let joined = '';
    let previous = -1;
    for (const index of [...kept].sort((a, b) => a - b)) {
        if (previous >= 0) {
            const between = previous === index - 1 && !cuts.has(previous) ? text.slice(blocks[previous].end, blocks[index].start) : '';
            joined += between && !between.trim() ? between : SEPARATOR;
        }
        joined += cuts.get(index) ?? text.slice(blocks[index].start, blocks[index].end);
        previous = index;
    }
    return joined;
}

/**
 * A paragraph cut to at most `room` characters: at the last line break that
 * fits, or at `room` when none does. Empty when nothing fits.
 */
function cutParagraph(paragraph: string, room: number): string {
    const newline = paragraph.lastIndexOf('\n', room);
    let end = newline > 0 ? newline : room;
    // Not between the two halves of a surrogate pair.
    if (end === room && /[\uD800-\uDBFF]/.test(paragraph[end - 1] ?? '')) end--;
    return paragraph.slice(0, end).trimEnd();
}

/**
 * The summary of one issue body within `allowance` characters: the body
 * exactly as written when it fits; otherwise whole top-level blocks of its
 * normalised text, kept in priority order (see `priorityGroups`) while they
 * fit, emitted in their original order and followed by the truncation
 * marker. A block that does not fit is left out whole and selection goes on
 * with the next. The opening paragraph, considered first, is the exception:
 * when it is larger than the whole allowance it is cut (see `cutParagraph`)
 * and selection goes on with the room it leaves. After selection, an
 * acceptance heading kept without any block of its section is dropped. A
 * summary that keeps nothing is the marker alone; empty when not even the
 * marker fits.
 */
export function summarizeEpicIssueBody(body: string | null | undefined, allowance: number): string {
    const original = body ?? '';
    if (original.length <= allowance) return original;
    const text = normalizeIssueBody(original);
    // Only line endings and surrounding blank space differ, so nothing is omitted.
    if (text.length <= allowance) return text;

    // Characters left for the kept text, which takes a separator before the marker.
    const room = allowance - EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length - SEPARATOR.length;
    if (room < 0) return allowance >= EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length ? EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER : '';
    const blocks = markdownBlocks(text);
    const groups = priorityGroups(blocks);
    const kept = new Set<number>();
    const cuts = new Map<number, string>();
    const [openingGroup, criteria] = groups;
    for (const group of groups) {
        for (const index of group) {
            if (kept.has(index)) continue;
            kept.add(index);
            if (joinBlocks(text, blocks, kept, cuts).length <= room) continue;
            kept.delete(index);
            // The opening paragraph is considered first, so nothing else is kept yet.
            if (group === openingGroup && kept.size === 0) {
                const cut = cutParagraph(text.slice(blocks[index].start, blocks[index].end), room);
                if (cut) {
                    cuts.set(index, cut);
                    kept.add(index);
                }
            }
        }
    }
    // A criteria heading alone says nothing, whichever pass kept it.
    const heading = criteria[0];
    if (heading !== undefined && blocks[heading].type === 'heading' && kept.has(heading)
        && criteria.slice(1).every(index => !kept.has(index))) kept.delete(heading);
    const summary = joinBlocks(text, blocks, kept, cuts);
    return summary ? `${summary}${SEPARATOR}${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}` : EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER;
}

/** The summary of each issue body, in the given order, within the shared budget. */
export function summarizeEpicIssueBodies(bodies: readonly (string | null | undefined)[]): string[] {
    const allowances = allocateEpicIssueSummaryAllowances(bodies.map(body => (body ?? '').length));
    return bodies.map((body, index) => summarizeEpicIssueBody(body, allowances[index]));
}
