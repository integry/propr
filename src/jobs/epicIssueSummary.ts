/**
 * Issue body summaries for the objective of an epic integration review.
 *
 * The summaries share a total character budget, divided across the merged
 * issues with a floor and a ceiling per issue; an issue shorter than its
 * share leaves the rest to the others. An issue body that fits its
 * allowance is carried exactly as written. A longer one keeps, in this order
 * of priority, its opening (the goal), its acceptance criteria and then the
 * rest of the body from the top, each cut at a sentence or list-item
 * boundary, and ends with a marker saying the summary is shortened. While a
 * summary is below the floor (or its allowance, when that is smaller), later
 * whole sentences and list items that still fit are added, in the same order
 * of priority, with `[…]` where text between them is left out.
 *
 * Source text is only ever kept whole, never cut inside a sentence or list
 * item. 50 long issues share the budget at exactly the floor each, and whole
 * sentences rarely end exactly there (a body with no sentence end in reach has
 * none to keep), so where the allowance holds the floor, blank space before
 * the marker makes up what whole units leave short of it. Below the floor (a
 * plan past 50 issues, where the budget cannot hold it) nothing is added, and
 * a body with no whole sentence or list item in reach is summarised by the
 * marker alone.
 */

import { extractAcceptanceCriteria } from '@propr/shared';
import { LIST_ITEM, boundaryUnits, closesFence, cutAtBoundary, headingAt, leavesFence, listContainment, readLine, splitBlocks, type Fence } from './epicIssueMarkdown.js';

export { cutAtBoundary } from './epicIssueMarkdown.js';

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

function isAcceptanceHeadingText(text: string): boolean {
    return text.replace(/[*_`]/g, '').replace(/:\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase() === 'acceptance criteria';
}

/**
 * The body without its "Acceptance criteria" section (ATX or setext), when one is found
 * outside code and HTML comments, and that section's content; `section` is null when there is
 * no such heading. A heading inside an HTML comment, such as a commented-out
 * old section, neither starts nor ends one. The section runs to the next heading of the same or a
 * higher level that is not nested deeper in list items than the section's
 * own heading: a heading inside one of the section's list items belongs to
 * that item, as `extractAcceptanceCriteria` reads it.
 */
function splitAcceptanceSection(body: string): { body: string; section: string | null } {
    const lines = body.split('\n');
    const lists = listContainment();
    let fence: Fence | null = null;
    let start = -1;
    let level = 0;
    let size = 1;
    let startDepth = 0;
    for (let index = 0; index < lines.length; index++) {
        if (fence !== null && leavesFence(lines[index], fence)) fence = null;
        if (fence !== null) {
            if (closesFence(lines[index], fence)) fence = null;
            continue;
        }
        if (!lines[index].trim()) {
            lists.markBlank();
            continue;
        }
        const { fence: opened, heading, depth, commentEnd } = readLine(lines, index, lists);
        // A heading in an HTML comment neither starts nor ends a section.
        if (commentEnd >= 0) index = commentEnd;
        fence = opened;
        if (!heading) continue;
        if (start < 0) {
            if (isAcceptanceHeadingText(heading.text)) {
                start = index;
                level = heading.level;
                size = heading.size;
                startDepth = depth;
            }
        } else if (heading.level <= level && depth <= startDepth) {
            return {
                body: [...lines.slice(0, start), ...lines.slice(index)].join('\n').trim(),
                section: lines.slice(start + size, index).join('\n').trim(),
            };
        }
        index += heading.size - 1;
    }
    if (start < 0) return { body, section: null };
    return { body: lines.slice(0, start).join('\n').trim(), section: lines.slice(start + size).join('\n').trim() };
}

/**
 * Whether a non-blank line outside fenced code goes on in the `current` block:
 * a list takes its items and the lines nested in them (`depth` > 0, indented
 * or lazily continuing an item's paragraph); other text takes the lines
 * straight after it that start no list item or fence.
 */
function continuesBlock(
    current: { list: boolean } | null,
    line: { startsItem: boolean; depth: number; afterBlank: boolean; fence: boolean },
): boolean {
    if (!current) return false;
    if (current.list) return line.startsItem || line.depth > 0;
    return !line.afterBlank && !line.startsItem && !line.fence;
}

/**
 * The criteria of an acceptance section, in source order: each list's items,
 * one `- ` line per top-level item worded as `extractAcceptanceCriteria`
 * reads it, and every other block (a standalone requirement paragraph, for
 * one) as written, so prose requirements beside a list are not lost. A list
 * ends where Markdown ends it: at a line outside its items that is not a lazy
 * continuation of an item's paragraph, such as a heading, a fence or a
 * paragraph after a heading, with or without a blank line before it. HTML
 * comment blocks are left out, with the headings and items in them.
 */
function acceptanceCriteriaBody(section: string): string {
    const blocks: Array<{ list: boolean; lines: string[] }> = [];
    let current: { list: boolean; lines: string[] } | null = null;
    let fence: Fence | null = null;
    let afterBlank = false;
    const lines = section.split('\n');
    const lists = listContainment();
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (fence !== null && leavesFence(line, fence)) fence = null;
        if (fence !== null && current) {
            current.lines.push(line);
            if (closesFence(line, fence)) fence = null;
            continue;
        }
        if (!line.trim()) {
            afterBlank = true;
            lists.markBlank();
            current?.lines.push(line);
            continue;
        }
        const read = readLine(lines, index, lists);
        if (read.commentEnd >= 0) {
            // Hidden text, as the extractor drops it; it ends a paragraph as a blank line would.
            index = read.commentEnd;
            afterBlank = true;
            continue;
        }
        // An item may open with a fence (`- ```text`): it is an item of the list all the same.
        const startsItem = LIST_ITEM.test(line);
        if (!continuesBlock(current, { startsItem, depth: read.depth, afterBlank, fence: !!read.fence })) {
            current = { list: startsItem, lines: [] };
            blocks.push(current);
        }
        current!.lines.push(line);
        fence = read.fence;
        afterBlank = false;
    }
    return blocks.map(block => {
        const text = block.lines.join('\n').trim();
        if (!block.list) return text;
        return extractAcceptanceCriteria(`## Acceptance criteria\n\n${text}`, { maxCriteria: Infinity, maxLength: Infinity })
            .map(criterion => `- ${criterion.text}`).join('\n');
    }).filter(Boolean).join(SEPARATOR);
}

const CRITERIA_HEADING = 'Acceptance criteria:';
/** Stands for whole sentences or list items left out between two kept ones. */
const GAP = '\n[…]\n';

/** A block that is one ATX or setext heading and nothing else. */
function isHeadingBlock(block: string): boolean {
    const lines = block.split('\n');
    const heading = headingAt(lines, 0);
    return heading !== null && heading.size === lines.length;
}

/** The leading headings plus the first paragraph or list of the body, and the blocks after it. */
function splitOpening(body: string): { opening: string; rest: string } {
    const blocks = splitBlocks(body);
    let end = 0;
    while (end < blocks.length && isHeadingBlock(blocks[end])) end++;
    end = Math.min(blocks.length, end + 1);
    return { opening: blocks.slice(0, end).join(SEPARATOR), rest: blocks.slice(end).join(SEPARATOR) };
}

/** A kept stretch of a piece's body: whole sentences and list items. */
interface Span {
    start: number;
    end: number;
}

/** One part of a shortened summary: the kept `spans` of `body`, in order, shown after `head`. */
interface SummaryPiece {
    head: string;
    body: string;
    spans: Span[];
}

function piece(head: string, body: string, kept: string): SummaryPiece {
    return { head, body, spans: kept ? [{ start: 0, end: kept.length }] : [] };
}

/** The kept text of `part`: its spans, with the text between two of them as written, or `[…]` where any is left out. */
function keptText(part: SummaryPiece): string {
    return part.spans.map((span, index) => {
        const previous = part.spans[index - 1];
        const between = previous ? part.body.slice(previous.end, span.start) : '';
        return `${between.trim() ? GAP : between}${part.body.slice(span.start, span.end)}`;
    }).join('');
}

/** The pieces with kept text, in `layout` order, followed by the truncation marker. */
function joinSummary(layout: readonly SummaryPiece[]): string {
    return [...layout.filter(part => part.spans.length > 0).map(part => `${part.head}${keptText(part)}`), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER]
        .join(SEPARATOR);
}

/**
 * The summary of one issue body within `allowance` characters: the body
 * exactly as written when it fits; otherwise, from its normalised text, the
 * opening, the acceptance criteria and the rest of the body from the top,
 * each cut at a sentence or list-item boundary, followed by the truncation
 * marker. The acceptance criteria are the section's list items and its other
 * blocks, such as requirement paragraphs, in source order (under an ATX or
 * setext heading). Criteria that fit whole beside the marker have their room
 * reserved before the opening is cut. While the summary is below the floor
 * (`EPIC_ISSUE_SUMMARY_MIN_CHARS`, or the allowance when smaller), later
 * whole sentences and list items that fit are added (see `fillToFloor`).
 * Source text is only ever kept whole, so the kept text ends at a sentence or
 * list-item boundary. When the allowance holds the floor and whole ones still
 * fall short of it, blank space before the marker makes up the shortfall (see
 * `padToFloor`). Below the floor, as in a plan past 50 issues, nothing is
 * added, and with not one sentence or list item in reach the summary is the
 * marker alone. It is empty when not even the marker fits.
 */
export function summarizeEpicIssueBody(body: string | null | undefined, allowance: number): string {
    const original = body ?? '';
    if (original.length <= allowance) return original;
    const text = normalizeIssueBody(original);
    // Only line endings and surrounding blank space differ, so nothing is omitted.
    if (text.length <= allowance) return text;

    const acceptance = splitAcceptanceSection(text);
    // Every criterion, whole: the summary allowance, not the extractor's reporting limits, bounds them.
    const criteria = acceptance.section === null ? extractAcceptanceCriteria(text, { maxCriteria: Infinity, maxLength: Infinity }) : [];
    const criteriaBody = acceptance.section !== null
        ? acceptanceCriteriaBody(acceptance.section)
        : criteria.map(criterion => `- ${criterion.text}`).join('\n');
    const { opening, rest } = splitOpening(criteria.length > 0 || acceptance.section !== null ? acceptance.body : text);
    const criteriaHead = `${CRITERIA_HEADING}\n`;
    const criteriaText = criteriaBody ? `${criteriaHead}${criteriaBody}` : '';

    // Characters left for the pieces, each of which takes a separator before the marker.
    let room = allowance - EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length;
    if (room < 0) return '';
    const fullCriteriaFits = !!criteriaText && criteriaText.length + SEPARATOR.length <= room;
    const reserved = fullCriteriaFits ? criteriaText.length + SEPARATOR.length : 0;

    const keptOpening = cutAtBoundary(opening, room - reserved - SEPARATOR.length);
    if (keptOpening) room -= keptOpening.length + SEPARATOR.length;

    // A heading without a single criterion under it says nothing, so the criteria are cut below their heading.
    const keptCriteria = fullCriteriaFits ? criteriaBody : criteriaBody ? cutAtBoundary(criteriaBody, room - SEPARATOR.length - criteriaHead.length) : '';
    if (keptCriteria) room -= criteriaHead.length + keptCriteria.length + SEPARATOR.length;

    const keptRest = rest ? cutAtBoundary(rest, room - SEPARATOR.length) : '';
    const openingPiece = piece('', opening, keptOpening);
    const criteriaPiece = piece(criteriaHead, criteriaBody, keptCriteria);
    const restPiece = piece('', rest, keptRest);
    const layout = [openingPiece, restPiece, criteriaPiece];
    const summary = fillToFloor(layout, [openingPiece, criteriaPiece, restPiece], allowance);
    return padToFloor(summary, allowance);
}

/**
 * The kept pieces, in `layout` order, followed by the truncation marker.
 * While that is shorter than the floor (or `allowance`, when smaller), each
 * piece in `priority` order takes the whole sentences and list items after
 * its kept text that still fit within `allowance`, skipping any that do not
 * and marking text left out between two kept ones with `[…]`. Nothing is cut
 * inside a sentence or list item here.
 */
function fillToFloor(layout: readonly SummaryPiece[], priority: readonly SummaryPiece[], allowance: number): string {
    const target = Math.min(allowance, EPIC_ISSUE_SUMMARY_MIN_CHARS);
    let summary = joinSummary(layout);
    for (const part of priority) {
        for (const unit of boundaryUnits(part.body)) {
            if (summary.length >= target) return summary;
            if (unit.start < (part.spans.at(-1)?.end ?? 0)) continue;
            part.spans.push({ start: unit.start, end: unit.end });
            const candidate = joinSummary(layout);
            if (candidate.length <= allowance) summary = candidate;
            else part.spans.pop();
        }
    }
    return summary;
}

/**
 * The summary taken to the floor when its allowance holds the floor (every
 * summary of a plan of up to 50 issues) and the whole sentences and list items
 * that fit fall short of it: blank space after the kept text, before the
 * truncation marker, makes up the shortfall. Whole units rarely end exactly at
 * the floor, and a body with no sentence end in reach has none to keep, so
 * the floor is met without cutting into a sentence or list item: no source
 * text is added, and the kept text still ends at a sentence or list-item
 * boundary. This holds for every shortened body, also one whose kept pieces
 * are all whole because the summary carries less than the body does (the
 * criteria as extracted, HTML comments removed). Unchanged at or above the
 * floor, or below an allowance smaller than it.
 */
function padToFloor(summary: string, allowance: number): string {
    const shortfall = EPIC_ISSUE_SUMMARY_MIN_CHARS - summary.length;
    if (allowance < EPIC_ISSUE_SUMMARY_MIN_CHARS || shortfall <= 0) return summary;
    const tail = summary === EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER ? summary : `${SEPARATOR}${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`;
    return `${summary.slice(0, summary.length - tail.length)}${' '.repeat(shortfall)}${tail}`;
}

/** The summary of each issue body, in the given order, within the shared budget. */
export function summarizeEpicIssueBodies(bodies: readonly (string | null | undefined)[]): string[] {
    const allowances = allocateEpicIssueSummaryAllowances(bodies.map(body => (body ?? '').length));
    return bodies.map((body, index) => summarizeEpicIssueBody(body, allowances[index]));
}
