/**
 * The Markdown structure an epic issue summary is cut along (see
 * `epicIssueSummary.ts`): where sentences, list items and blocks end, ATX and
 * setext headings, the list items open at each line, fenced code and HTML
 * comment blocks. Line-based, so it stays cheap on long issue bodies; the
 * syntax-tree reading of acceptance criteria is `extractAcceptanceCriteria`.
 */

export const BLOCK_START = /^\s*(?:$|[-*+]\s|\d{1,9}[.)]\s|#{1,6}(?:\s|$)|\||>|```|~~~)/;
/**
 * Sentence punctuation followed by blank space. The period of an ordered-list
 * marker (`1. `, also after quote or bullet markers) is not a sentence end.
 */
const SENTENCE_END = /(?<!^[ \t>]*(?:[-*+][ \t]+)*\d{1,9})[.!?]["')\]`*_]*(?=\s|$)/gm;

/** Abbreviations whose period ends no sentence: text always follows them (`e.g. GitHub`, `Dr. Lee`). Titles and labels only as capitalised. */
const ABBREVIATION = /(?<![\p{L}\p{N}.])(?:(?:e\.g|i\.e|cf|vs|viz|approx|incl|excl)\.$|(?:Mr|Mrs|Ms|Dr|Prof|Fig|Eq)\.$)/u;
const ABBREVIATION_ANY_CASE = /(?<![\p{L}\p{N}.])(?:e\.g|i\.e|cf|vs|viz|approx|incl|excl)\.$/iu;
/** Abbreviations that may also close a sentence: their period ends one unless the text goes on in lower case (`etc. and so on`). */
const CLOSING_ABBREVIATION = /(?<![\p{L}\p{N}.])(?:etc|et al|Inc|Ltd|Co|Corp|[ap]\.m|U\.S|U\.K|Jr|Sr|St)\.$/u;
const GOES_ON_LOWER_CASE = /^[ \t]*\n?[ \t]*\p{Ll}/u;
/** Longest abbreviation above, with the character before it. */
const ABBREVIATION_REACH = 8;

/**
 * Whether the sentence punctuation at `index` of `text`, with `after` the
 * offset just past it and its closing quotes, is the period of an
 * abbreviation rather than a sentence end.
 */
function endsAbbreviation(text: string, index: number, after: number): boolean {
    if (text[index] !== '.') return false;
    const before = text.slice(Math.max(0, index - ABBREVIATION_REACH), index + 1);
    if (ABBREVIATION.test(before) || ABBREVIATION_ANY_CASE.test(before)) return true;
    return CLOSING_ABBREVIATION.test(before) && GOES_ON_LOWER_CASE.test(text.slice(after, after + 80));
}

/**
 * Per line: `goesOn`, whether the next non-blank line after it goes on inside
 * a list item open at it (a nested child item, or a paragraph or block
 * indented into the item, after a blank line or not), so the item does not end
 * there and its parent text is not cut off from its children; and
 * `commentEnd`, for a line in an HTML comment block, the index of the block's
 * last line (-1 elsewhere).
 */
function lineStructure(lines: readonly string[]): { goesOn: boolean[]; commentEnd: number[] } {
    const nextText = new Array<number>(lines.length).fill(-1);
    for (let index = lines.length - 2; index >= 0; index--) nextText[index] = lines[index + 1].trim() ? index + 1 : nextText[index + 1];
    const goesOn = new Array<boolean>(lines.length).fill(false);
    const inComment = new Array<number>(lines.length).fill(-1);
    const lists = listContainment();
    let fence: Fence | null = null;
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (fence !== null && leavesFence(line, fence)) fence = null;
        if (fence !== null) {
            // Code lines open no item; the lines of a fence inside an item stay in it.
            if (closesFence(line, fence)) fence = null;
        } else if (!line.trim()) {
            lists.markBlank();
            continue;
        } else {
            const read = readLine(lines, index, lists);
            if (read.commentEnd >= 0) {
                inComment.fill(read.commentEnd, index, read.commentEnd + 1);
                index = read.commentEnd;
            }
            fence = read.fence;
        }
        goesOn[index] = nextText[index] >= 0 && lists.nests(lines[nextText[index]]);
    }
    return { goesOn, commentEnd: inComment };
}

/**
 * The offsets in `text` where a sentence or list item ends, ascending: each
 * sentence end, and the end of a line followed by a blank line, a new block or
 * a list item, so a list item ends only where all its lines end. A line whose
 * item goes on below it, in a nested child item or a block indented into the
 * item, is not such an end: `- Deploy only if` is no whole item while its
 * nested condition follows. An HTML comment block is one unit, ending with its
 * last line: nothing in it, such as a commented-out heading, is cut at. The
 * period of a common abbreviation (`e.g.`, `i.e.`, `etc.` before lower-case
 * text) ends no sentence. The end of the text is always one.
 */
function boundaries(text: string): number[] {
    const lines = text.split('\n');
    const { goesOn, commentEnd: inComment } = lineStructure(lines);
    const starts: number[] = [];
    let offset = 0;
    for (const line of lines) {
        starts.push(offset);
        offset += line.length + 1;
    }
    const comments: Array<[number, number]> = [];
    inComment.forEach((end, index) => {
        if (end >= 0 && inComment[index - 1] !== end) comments.push([starts[index], starts[end] + lines[end].length]);
    });
    const ends = new Set<number>([text.length]);
    for (const match of text.matchAll(SENTENCE_END)) {
        const end = match.index + match[0].length;
        if (endsAbbreviation(text, match.index, end)) continue;
        if (!comments.some(([start, stop]) => start < end && end < stop)) ends.add(end);
    }
    for (let index = 0; index < lines.length - 1; index++) {
        if (!lines[index].trim() || goesOn[index]) continue;
        const end = starts[index] + lines[index].length;
        // A comment block ends at its last line; a line opening one ends the block before it.
        if (inComment[index] >= 0 ? inComment[index] === index : BLOCK_START.test(lines[index + 1]) || inComment[index + 1] >= 0) ends.add(end);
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
export function boundaryUnits(text: string): Array<{ start: number; end: number }> {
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

/** A fenced code delimiter run opening a line's content: three or more backticks or tildes. */
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
/** Content that is a fence delimiter run and nothing else but blank space. */
const FENCE_CLOSE = /^[ \t]{0,3}(`{3,}|~{3,})\s*$/;
/** What may precede a line's content in its list items: indentation and the markers of items the line opens. */
const CONTAINER_PREFIX = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]*)*$/;

/**
 * An open fenced code block: its delimiter character, how many of it opened
 * the block, and the column its list item's content starts at (0 outside
 * lists), which its delimiters are read from.
 */
export interface Fence {
    char: string;
    length: number;
    column: number;
}

/**
 * The fence `line`, outside fenced code, opens; null when it opens none. The
 * delimiter run is read from `column`, where the content of the innermost
 * list item open at the line starts (0 outside lists), so a run after an item
 * marker (`- \`\`\`text`) or indented into an item opens one. Text after the
 * run is its info string.
 */
function fenceOpenedBy(line: string, column: number): Fence | null {
    if (!CONTAINER_PREFIX.test(line.slice(0, column))) return null;
    const match = FENCE.exec(line.slice(column));
    return match ? { char: match[1][0], length: match[1].length, column } : null;
}

/**
 * Whether `line` closes `fence`: a run of the same character at least as long
 * as the one that opened it, read from the fence's list item column, with
 * nothing but blank space after it. Anything else, such as
 * ```` ``` example ```` or a shorter run, is a code line.
 */
export function closesFence(line: string, fence: Fence): boolean {
    const match = FENCE_CLOSE.exec(line.slice(fence.column));
    return !!match && match[1][0] === fence.char && match[1].length >= fence.length;
}

/**
 * Whether non-blank `line` is outside the list item `fence` was opened in,
 * being less indented than the item's content: the item ends there and its
 * unclosed fence with it, so the line is read as any line outside code.
 */
export function leavesFence(line: string, fence: Fence): boolean {
    return !!line.trim() && indentOf(line) < fence.column;
}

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
export function headingAt(lines: readonly string[], index: number): { level: number; text: string; size: number } | null {
    const atx = ATX_HEADING.exec(lines[index]);
    if (atx) return { level: atx[1].length, text: atx[2] ?? '', size: 1 };
    const underline = index + 1 < lines.length ? SETEXT_UNDERLINE.exec(lines[index + 1]) : null;
    if (!underline || NOT_PARAGRAPH.test(lines[index])) return null;
    if (index > 0 && lines[index - 1].trim() && !ATX_HEADING.test(lines[index - 1])) return null;
    return { level: underline[1][0] === '=' ? 1 : 2, text: lines[index].trim(), size: 2 };
}

/** A list item marker with the indentation before it and the blank space after it. */
const LIST_MARKER = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+(?=\S)|[ \t]*$)/;
/** `---`, `* * *` and the like: a thematic break, not a list item. */
const THEMATIC_BREAK = /^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** A line that may open an HTML comment block, depending on its indentation. */
const COMMENT_OPEN = /^[ \t]*<!--/;

function indentOf(line: string): number {
    return /^[ \t]*/.exec(line)![0].length;
}

/**
 * Whether `line`, outside fenced code, opens an HTML comment block: `<!--`
 * indented at most three columns past the content of the innermost open list
 * item (`column`, 0 outside lists); indented further, it is code or paragraph
 * text. Such a block hides everything in it, headings and list items
 * included, as GitHub and `extractAcceptanceCriteria` read it.
 */
function opensComment(line: string, column: number): boolean {
    return COMMENT_OPEN.test(line) && indentOf(line) - column <= 3;
}

/** The index of the line ending the HTML comment block opened at line `index`: the first one from it containing `-->`, else the last. */
function commentEnd(lines: readonly string[], index: number): number {
    for (let end = index; end < lines.length; end++) if (lines[end].includes('-->')) return end;
    return lines.length - 1;
}

/**
 * Tracks the list items open at each line, by the column their content starts
 * at, so a line indented into an item (a heading in it, say) is told apart
 * from one that ends the list. A line less indented than an item's content
 * closes it, unless it lazily continues the item's paragraph; nothing
 * continues a heading or another block lazily.
 */
export function listContainment(): {
    depth(line: string, startsBlock: boolean): number;
    markParagraph(paragraph: boolean): void;
    markBlank(): void;
    nests(line: string): boolean;
    column(): number;
} {
    const contentColumns: number[] = [];
    let paragraph = false;
    let afterBlank = false;
    return {
        /**
         * Whether `line`, a block start or a line after a blank one, goes on inside the innermost item
         * open now: a nested child item, or a paragraph or block indented into the item.
         */
        nests(line) {
            return contentColumns.length > 0 && indentOf(line) >= contentColumns[contentColumns.length - 1];
        },
        /** The column the innermost open item's content starts at; 0 outside lists. */
        column() {
            return contentColumns.at(-1) ?? 0;
        },
        /**
         * How many list items `line` is nested in (0 outside lists); `startsBlock` says it cannot continue
         * a paragraph lazily. Opens the items the markers on the line start (`- 1. text` opens two), which
         * count for later lines only.
         */
        depth(line, startsBlock) {
            const indent = indentOf(line);
            const lazy = paragraph && !afterBlank && !startsBlock;
            if (!lazy) while (contentColumns.length > 0 && indent < contentColumns[contentColumns.length - 1]) contentColumns.pop();
            const depth = contentColumns.length;
            let content = line;
            let column = 0;
            while (!lazy) {
                const marker = THEMATIC_BREAK.test(content) ? null : LIST_MARKER.exec(content);
                // A marker after another one starts the outer item's content; indented there, it is code.
                if (!marker || (column > 0 && marker[1].length > 0)) break;
                const spaces = marker[3].length;
                // An empty item, or one whose text is indented as code, has its content one space after the marker.
                const gap = spaces === 0 || spaces > 4 || marker[0].length === content.length ? 1 : spaces;
                const width = marker[1].length + marker[2].length + gap;
                column += width;
                contentColumns.push(column);
                content = content.slice(width);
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

/** How `readLine` reads a line. */
export interface LineReading {
    /** The fence the line opens, closed only by `closesFence`. */
    fence: Fence | null;
    heading: { level: number; text: string; size: number } | null;
    /** How many list items the line is nested in. */
    depth: number;
    /** When the line opens an HTML comment block, the index of the block's last line; -1 otherwise. */
    commentEnd: number;
}

/**
 * Reads the non-blank line `index` of `lines`, outside fenced code, into
 * `lists`: the fence it opens (in a list item or not), the heading it starts, the list items it is
 * nested in and the HTML comment block it opens, which hides its headings
 * and list items and which nothing continues lazily.
 */
export function readLine(lines: readonly string[], index: number, lists: ReturnType<typeof listContainment>): LineReading {
    const line = lines[index];
    const comment = COMMENT_OPEN.test(line);
    const heading = comment ? null : headingAt(lines, index);
    // A fence starts a block wherever it is indented (`BLOCK_START`), so it never continues a paragraph lazily.
    const depth = lists.depth(line, comment || !!heading || BLOCK_START.test(line));
    // Read from the content of the items open at the line, the ones its own markers open included.
    const fence = comment || heading ? null : fenceOpenedBy(line, lists.column());
    if (comment && opensComment(line, lists.column())) {
        lists.markBlank();
        return { fence: null, heading: null, depth, commentEnd: commentEnd(lines, index) };
    }
    lists.markParagraph(!fence && !heading);
    return { fence, heading, depth, commentEnd: -1 };
}

/** A list item marker opening a line. */
export const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

/**
 * The blocks of `body`, split at blank lines, trimmed: a blank line inside a
 * list item, before a nested child or a paragraph indented into the item,
 * does not split it, nor does one inside an HTML comment block, which would
 * leave a `<!--` without its `-->`.
 */
export function splitBlocks(body: string): string[] {
    const lines = body.split('\n');
    const { goesOn, commentEnd: inComment } = lineStructure(lines);
    const blocks: string[][] = [];
    let current: string[] = [];
    let last = -1;
    lines.forEach((line, index) => {
        if (!line.trim()) {
            current.push(line);
            return;
        }
        if (last < 0 || (index > last + 1 && !goesOn[last] && inComment[last] <= last)) {
            current = [];
            blocks.push(current);
        }
        current.push(line);
        last = index;
    });
    return blocks.map(block => block.join('\n').trim()).filter(Boolean);
}
