/**
 * Issue body summaries for the objective of an epic integration review.
 *
 * The summaries share a total character budget, divided across the merged
 * issues with a floor and a ceiling per issue; an issue shorter than its
 * share leaves the rest to the others. An issue body that fits its
 * allowance is carried exactly as written. A longer one keeps, in this order
 * of priority, its opening (the goal), its acceptance criteria and then the
 * rest of the body from the top, each cut at a sentence or list-item
 * boundary, and ends with a marker saying the summary is shortened. Text is
 * only ever kept in whole sentences or list items. While a summary is below
 * the floor (or its allowance, when that is smaller), later whole sentences
 * and list items that still fit are added, in the same order of priority,
 * with `[…]` where text between them is left out. A summary can still end
 * below the floor when no further whole sentence or list item fits; a body
 * with none in reach is summarised by the marker alone.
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
/**
 * Sentence punctuation followed by blank space. The period of an ordered-list
 * marker (`1. `, also after quote or bullet markers) is not a sentence end.
 */
const SENTENCE_END = /(?<!^[ \t>]*(?:[-*+][ \t]+)*\d{1,9})[.!?]["')\]`*_]*(?=\s|$)/gm;

/**
 * The offsets in `text` where a sentence or list item ends, ascending: each
 * sentence end, and the end of a line followed by a blank line, a new block or
 * a list item, so a list item ends only where all its lines end. The end of
 * the text is always one.
 */
function boundaries(text: string): number[] {
    const ends = new Set<number>([text.length]);
    for (const match of text.matchAll(SENTENCE_END)) ends.add(match.index + match[0].length);
    const lines = text.split('\n');
    let offset = 0;
    for (let index = 0; index < lines.length - 1; index++) {
        const end = offset + lines[index].length;
        if (lines[index].trim() && BLOCK_START.test(lines[index + 1])) ends.add(end);
        offset = end + 1;
    }
    return [...ends].sort((a, b) => a - b);
}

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
    for (const end of boundaries(text)) {
        if (end > max) break;
        best = end;
    }
    return text.slice(0, best).trimEnd();
}

/** The whole sentences and list items of `text`, in order, with their offsets, surrounding blank space trimmed. */
function boundaryUnits(text: string): Array<{ start: number; end: number }> {
    const units: Array<{ start: number; end: number }> = [];
    let previous = 0;
    for (const boundary of boundaries(text)) {
        const slice = text.slice(previous, boundary);
        const start = previous + (slice.length - slice.trimStart().length);
        const end = previous + slice.trimEnd().length;
        if (end > start) units.push({ start, end });
        previous = boundary;
    }
    return units;
}

/** Fenced code opener or closer. */
const FENCE = /^\s{0,3}(```|~~~)/;
const ATX_HEADING = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
/** Setext underline: `=` for level 1, `-` for level 2. */
const SETEXT_UNDERLINE = /^\s{0,3}(=+|-+)\s*$/;
/** Lines that cannot be the text of a setext heading. */
const NOT_PARAGRAPH = /^\s*(?:$|[-*+]\s|\d{1,9}[.)]\s|#{1,6}(?:\s|$)|>|```|~~~|<)|^\s{4}/;

/**
 * The heading starting at line `index`, ATX or setext, with its level, text
 * and number of lines; null when the line starts none. A setext heading's text
 * is one paragraph line not continuing a paragraph above it.
 */
function headingAt(lines: readonly string[], index: number): { level: number; text: string; size: number } | null {
    const atx = ATX_HEADING.exec(lines[index]);
    if (atx) return { level: atx[1].length, text: atx[2] ?? '', size: 1 };
    const underline = index + 1 < lines.length ? SETEXT_UNDERLINE.exec(lines[index + 1]) : null;
    if (!underline || NOT_PARAGRAPH.test(lines[index])) return null;
    if (index > 0 && lines[index - 1].trim() && !ATX_HEADING.test(lines[index - 1])) return null;
    return { level: underline[1][0] === '=' ? 1 : 2, text: lines[index].trim(), size: 2 };
}

function isAcceptanceHeadingText(text: string): boolean {
    return text.replace(/[*_`]/g, '').replace(/:\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase() === 'acceptance criteria';
}

/** A list item marker with the indentation before it and the blank space after it. */
const LIST_MARKER = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+(?=\S)|[ \t]*$)/;
/** `---`, `* * *` and the like: a thematic break, not a list item. */
const THEMATIC_BREAK = /^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/**
 * Tracks the list items open at each line, by the column their content starts
 * at, so a line indented into an item (a heading in it, say) is told apart
 * from one that ends the list. A line less indented than an item's content
 * closes it, unless it lazily continues the item's paragraph; nothing
 * continues a heading or another block lazily.
 */
function listContainment(): { depth(line: string, startsBlock: boolean): number; markParagraph(paragraph: boolean): void; markBlank(): void } {
    const contentColumns: number[] = [];
    let paragraph = false;
    let afterBlank = false;
    return {
        /**
         * How many list items `line` is nested in (0 outside lists); `startsBlock` says it cannot continue
         * a paragraph lazily. Opens the item a marker on the line starts, which counts for later lines only.
         */
        depth(line, startsBlock) {
            const indent = /^[ \t]*/.exec(line)![0].length;
            const lazy = paragraph && !afterBlank && !startsBlock;
            if (!lazy) while (contentColumns.length > 0 && indent < contentColumns[contentColumns.length - 1]) contentColumns.pop();
            const depth = contentColumns.length;
            const marker = THEMATIC_BREAK.test(line) ? null : LIST_MARKER.exec(line);
            if (marker && !lazy) {
                const spaces = marker[3].length;
                // An empty item, or one whose text is indented as code, has its content one space after the marker.
                const gap = spaces === 0 || spaces > 4 || marker[0].length === line.length ? 1 : spaces;
                contentColumns.push(marker[1].length + marker[2].length + gap);
            }
            afterBlank = false;
            return depth;
        },
        markParagraph(value) {
            paragraph = value;
        },
        markBlank() {
            afterBlank = true;
            paragraph = false;
        },
    };
}

/**
 * The body without its "Acceptance criteria" section (ATX or setext), when one is found
 * outside code, and that section's content; `section` is null when there is
 * no such heading. The section runs to the next heading of the same or a
 * higher level that is not nested deeper in list items than the section's
 * own heading: a heading inside one of the section's list items belongs to
 * that item, as `extractAcceptanceCriteria` reads it.
 */
function splitAcceptanceSection(body: string): { body: string; section: string | null } {
    const lines = body.split('\n');
    const lists = listContainment();
    let fence: string | null = null;
    let start = -1;
    let level = 0;
    let size = 1;
    let startDepth = 0;
    for (let index = 0; index < lines.length; index++) {
        const fenceMatch = FENCE.exec(lines[index]);
        if (fence !== null) {
            if (fenceMatch && fence === fenceMatch[1]) fence = null;
            continue;
        }
        if (!lines[index].trim()) {
            lists.markBlank();
            continue;
        }
        const heading = fenceMatch ? null : headingAt(lines, index);
        const depth = lists.depth(lines[index], !!fenceMatch || !!heading || BLOCK_START.test(lines[index]));
        lists.markParagraph(!fenceMatch && !heading);
        if (fenceMatch) {
            fence = fenceMatch[1];
            continue;
        }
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

/** A list item marker opening a line. */
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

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
 * paragraph after a heading, with or without a blank line before it.
 */
function acceptanceCriteriaBody(section: string): string {
    const blocks: Array<{ list: boolean; lines: string[] }> = [];
    let current: { list: boolean; lines: string[] } | null = null;
    let fence: string | null = null;
    let afterBlank = false;
    const lines = section.split('\n');
    const lists = listContainment();
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (fence !== null && current) {
            current.lines.push(line);
            const close = FENCE.exec(line);
            if (close && close[1] === fence) fence = null;
            continue;
        }
        if (!line.trim()) {
            afterBlank = true;
            lists.markBlank();
            current?.lines.push(line);
            continue;
        }
        const fenceMatch = FENCE.exec(line);
        const heading = fenceMatch ? null : headingAt(lines, index);
        const startsItem = !fenceMatch && LIST_ITEM.test(line);
        const depth = lists.depth(line, !!fenceMatch || !!heading || BLOCK_START.test(line));
        lists.markParagraph(!fenceMatch && !heading);
        if (!continuesBlock(current, { startsItem, depth, afterBlank, fence: !!fenceMatch })) {
            current = { list: startsItem, lines: [] };
            blocks.push(current);
        }
        current!.lines.push(line);
        if (fenceMatch) fence = fenceMatch[1];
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
    const blocks = body.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean);
    let end = 0;
    while (end < blocks.length && isHeadingBlock(blocks[end])) end++;
    end = Math.min(blocks.length, end + 1);
    return { opening: blocks.slice(0, end).join(SEPARATOR), rest: blocks.slice(end).join(SEPARATOR) };
}

/** One part of a shortened summary: `body` cut to `kept`, which ends at offset `end` of it, shown after `head`. */
interface SummaryPiece {
    head: string;
    body: string;
    kept: string;
    end: number;
}

function piece(head: string, body: string, kept: string): SummaryPiece {
    return { head, body, kept, end: kept.length };
}

/**
 * The summary of one issue body within `allowance` characters: the body
 * exactly as written when it fits; otherwise, from its normalised text, the
 * opening, the acceptance criteria and the rest of the body from the top,
 * each cut at a sentence or list-item boundary, followed by the truncation
 * marker. The acceptance criteria are the section's list items and its other
 * blocks, such as requirement paragraphs, in source order (under an ATX or
 * setext heading). Criteria that fit whole beside the marker have their room
 * reserved before the opening is cut. Text is kept only in whole sentences
 * and list items, never cut inside one; while the summary is below the floor
 * (`EPIC_ISSUE_SUMMARY_MIN_CHARS`, or the allowance when smaller), later
 * whole ones that fit are added (see `fillToFloor`). With not one in reach
 * the summary is the marker alone. It is empty when not even the marker fits.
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
    return fillToFloor([openingPiece, restPiece, criteriaPiece], [openingPiece, criteriaPiece, restPiece], allowance);
}

/**
 * The kept pieces, in `layout` order, followed by the truncation marker.
 * While that is shorter than the floor (or `allowance`, when smaller), each
 * piece in `priority` order takes the whole sentences and list items after
 * its kept text that still fit within `allowance`, skipping any that do not
 * and marking text left out between two kept ones with `[…]`. Nothing is ever
 * cut inside a sentence or list item, so the summary may stay below the floor
 * when no further whole one fits.
 */
function fillToFloor(layout: readonly SummaryPiece[], priority: readonly SummaryPiece[], allowance: number): string {
    const join = () => [...layout.filter(part => part.kept).map(part => `${part.head}${part.kept}`), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER].join(SEPARATOR);
    const target = Math.min(allowance, EPIC_ISSUE_SUMMARY_MIN_CHARS);
    let summary = join();
    for (const part of priority) {
        if (summary.length >= target) break;
        for (const unit of boundaryUnits(part.body)) {
            if (summary.length >= target) break;
            if (unit.start < part.end) continue;
            const between = part.body.slice(part.end, unit.start);
            const kept = !part.kept
                ? part.body.slice(unit.start, unit.end)
                : `${part.kept}${between.trim() ? GAP : between}${part.body.slice(unit.start, unit.end)}`;
            const previous = { kept: part.kept, end: part.end };
            part.kept = kept;
            part.end = unit.end;
            const candidate = join();
            if (candidate.length <= allowance) summary = candidate;
            else {
                part.kept = previous.kept;
                part.end = previous.end;
            }
        }
    }
    return summary;
}

/** The summary of each issue body, in the given order, within the shared budget. */
export function summarizeEpicIssueBodies(bodies: readonly (string | null | undefined)[]): string[] {
    const allowances = allocateEpicIssueSummaryAllowances(bodies.map(body => (body ?? '').length));
    return bodies.map((body, index) => summarizeEpicIssueBody(body, allowances[index]));
}
