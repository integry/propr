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
 * The floor and whole-unit cutting conflict: 50 long issues share the budget
 * at exactly the floor each, and whole sentences rarely end exactly there (a
 * body with no sentence end in reach has none to keep). Where the allowance
 * holds the floor, the floor wins for the shortfall only: the first text left
 * out is excerpted up to the floor, cut inside its sentence or list item and
 * marked with `…`, so it reads as unfinished. Everything else is kept whole.
 * Below the floor (a plan past 50 issues, where the budget cannot hold it)
 * text is only kept whole, and a body with no whole sentence or list item in
 * reach is summarised by the marker alone.
 */

import { extractAcceptanceCriteria } from '@propr/shared';
import { FENCE, LIST_ITEM, boundaryUnits, cutAtBoundary, headingAt, listContainment, readLine, splitBlocks } from './epicIssueMarkdown.js';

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
        const read = readLine(lines, index, lists);
        if (read.commentEnd >= 0) {
            // Hidden text, as the extractor drops it; it ends a paragraph as a blank line would.
            index = read.commentEnd;
            afterBlank = true;
            continue;
        }
        const startsItem = !read.fence && LIST_ITEM.test(line);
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

/** Ends the excerpt that takes a summary up to the floor, cut inside a sentence or list item. */
const CUT = '…';

/**
 * A kept stretch of a piece's body: whole sentences and list items or, with
 * `cut`, the start of one ended by that mark. `joiner`, when set, is written
 * before it in place of the text between it and the stretch before.
 */
interface Span {
    start: number;
    end: number;
    cut?: string;
    joiner?: string;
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
        const lead = previous ? span.joiner ?? (between.trim() ? GAP : between) : '';
        return `${lead}${part.body.slice(span.start, span.end)}${span.cut ?? ''}`;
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
 * When the allowance holds the floor and whole ones still fall short of it,
 * the first text left out is excerpted up to the floor, cut inside its
 * sentence or list item and marked with `…` (see `excerptToFloor`): the floor
 * wins over whole-unit cutting for that shortfall only. Below the floor, as in
 * a plan past 50 issues, text is kept only whole, and with not one sentence or
 * list item in reach the summary is the marker alone. It is empty when not
 * even the marker fits.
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
    // A cut criterion is the likeliest to be misread, so criteria are excerpted only when nothing else is left out.
    return excerptToFloor(layout, [[openingPiece, restPiece], [criteriaPiece]], allowance, summary);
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

/** Where text of a piece is left out: the first sentence or list item there, the span index an excerpt of it takes, and whether it follows kept text. */
interface Omission {
    part: SummaryPiece;
    index: number;
    start: number;
    /** The longest excerpt of the unit that is still not all of it. */
    max: number;
    continues: boolean;
}

function omissions(part: SummaryPiece): Omission[] {
    const units = boundaryUnits(part.body);
    const found: Omission[] = [];
    let from = 0;
    [...part.spans, { start: part.body.length, end: part.body.length }].forEach((span, index) => {
        const unit = units.find(candidate => candidate.start >= from && candidate.start < span.start);
        if (unit) found.push({ part, index, start: unit.start, max: unit.end - unit.start - 1, continues: index > 0 });
        from = span.end;
    });
    return found;
}

function isHighSurrogate(code: number): boolean {
    return code >= 0xd800 && code <= 0xdbff;
}

/**
 * The excerpt of `body` from `start`: at least `need` and at most `max`
 * characters long, at the end of a word when there is one in that range, else
 * exactly `need`, with the mark that ends it. A surrogate pair is never split:
 * the excerpt takes the whole pair when `max` allows, else drops it and the
 * mark takes a space before `…`, so the length is the same.
 */
function excerptEnd(body: string, start: number, { need, max }: { need: number; max: number }): { end: number; cut: string } {
    for (let length = Math.max(need, 1); length <= max; length++) {
        if (/\s/.test(body[start + length]) && !/\s/.test(body[start + length - 1])) return { end: start + length, cut: CUT };
    }
    if (need === 0 || !isHighSurrogate(body.charCodeAt(start + need - 1))) return { end: start + need, cut: CUT };
    return need + 1 <= max ? { end: start + need + 1, cut: CUT } : { end: start + need - 1, cut: ` ${CUT}` };
}

/**
 * The excerpt of `omission` placed in its piece, when its length can take the
 * summary to exactly the floor (or past it to the end of a word, within the
 * allowance); null when it cannot. Written as in the source, after the kept
 * text it continues, or as a new piece. `compact` tries the forms with less
 * around the excerpt, for a shortfall too small for the others: a shorter
 * joiner, no `[…]` after a leading excerpt, no criteria heading.
 */
function placeExcerpt(layout: readonly SummaryPiece[], omission: Omission, compact: boolean, allowance: number): string | null {
    const { part, index, start } = omission;
    const next = part.spans[index];
    const variants: Array<{ joiner?: string; nextJoiner?: string; headless?: boolean }> = !compact
        ? [{}]
        : omission.continues ? [{ joiner: ' ' }, { joiner: '' }] : next ? [{ nextJoiner: '\n' }] : part.head ? [{ headless: true }] : [];
    for (const variant of variants) {
        const saved = { head: part.head, nextJoiner: next?.joiner };
        const span: Span = { start, end: start, cut: CUT, joiner: variant.joiner };
        part.spans.splice(index, 0, span);
        if (variant.headless) part.head = '';
        if (next && variant.nextJoiner !== undefined) next.joiner = variant.nextJoiner;
        const base = joinSummary(layout).length;
        const need = EPIC_ISSUE_SUMMARY_MIN_CHARS - base;
        const max = Math.min(omission.max, allowance - base);
        if (need >= 0 && need <= max) {
            Object.assign(span, excerptEnd(part.body, start, { need, max }));
            return joinSummary(layout);
        }
        part.spans.splice(index, 1);
        part.head = saved.head;
        if (next) next.joiner = saved.nextJoiner;
    }
    return null;
}

/**
 * The summary taken up to the floor when its allowance holds the floor and
 * whole sentences and list items fall short of it (every summary of a plan of
 * up to 50 issues has at least the floor): the first text left out, by `tiers` of pieces
 * and in layout order within one, preferring text that continues kept text,
 * is excerpted from the start of its sentence or list item, cut inside it and
 * ended with `…`, so the shortfall reads as unfinished text, never as a whole
 * sentence or requirement. Kept whole text is untouched, so a summary still
 * ends at a sentence or list-item boundary whenever kept text follows the
 * excerpt. A shortfall of one or two characters that no excerpt fits is made
 * up with `…` after the kept text. Unchanged at or above the floor, below an
 * allowance smaller than it, or with nothing left out.
 */
function excerptToFloor(layout: readonly SummaryPiece[], tiers: readonly (readonly SummaryPiece[])[], allowance: number, summary: string): string {
    const shortfall = EPIC_ISSUE_SUMMARY_MIN_CHARS - summary.length;
    if (allowance < EPIC_ISSUE_SUMMARY_MIN_CHARS || shortfall <= 0) return summary;
    const ordered = tiers.flatMap(tier => {
        const found = tier.flatMap(omissions);
        return [...found.filter(omission => omission.continues), ...found.filter(omission => !omission.continues)];
    });
    if (ordered.length === 0) return summary;
    for (const compact of [false, true]) {
        for (const omission of ordered) {
            const excerpt = placeExcerpt(layout, omission, compact, allowance);
            if (excerpt !== null) return excerpt;
        }
    }
    const last = [...layout].reverse().find(part => part.spans.length > 0);
    if (!last || shortfall > 2) return summary;
    const end = last.spans[last.spans.length - 1].end;
    last.spans.push({ start: end, end, cut: CUT, joiner: shortfall === 2 ? ' ' : '' });
    return joinSummary(layout);
}

/** The summary of each issue body, in the given order, within the shared budget. */
export function summarizeEpicIssueBodies(bodies: readonly (string | null | undefined)[]): string[] {
    const allowances = allocateEpicIssueSummaryAllowances(bodies.map(body => (body ?? '').length));
    return bodies.map((body, index) => summarizeEpicIssueBody(body, allowances[index]));
}
