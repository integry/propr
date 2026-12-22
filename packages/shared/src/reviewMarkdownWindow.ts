/** A line opening a fenced code block; its info string decides whether backticks qualify. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BLANK_LINE = /^[ \t]*$/;
/**
 * HTML blocks that, unlike other blocks, continue across blank lines until a
 * line contains one of their terminators (CommonMark types 1–5), matched
 * case-insensitively. These mirror the Markdown parser's block rules, not
 * browser HTML parsing: CommonMark ends a comment block only at `-->` (not
 * `--!>`), and ending a block earlier than the parser does could start a
 * parser window inside what the parser still reads as HTML.
 */
const HTML_BLOCKS: ReadonlyArray<[RegExp, readonly string[]]> = [
    [/^ {0,3}<(?:script|pre|style|textarea)(?=[\s>]|$)/i, ['</script>', '</pre>', '</style>', '</textarea>']],
    [/^ {0,3}<!--/, ['-->']],
    [/^ {0,3}<\?/, ['?>']],
    [/^ {0,3}<![A-Za-z]/, ['>']],
    [/^ {0,3}<!\[CDATA\[/, [']]>']],
];

function endsHtmlBlock(text: string, terminators: readonly string[]): boolean {
    const lower = text.toLowerCase();
    return terminators.some((terminator) => lower.includes(terminator));
}

export function isAcceptanceLabel(text: string): boolean {
    return text.replace(/:\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase() === 'acceptance criteria';
}

/**
 * A possible ATX marker or setext underline, including inside list items.
 * Inspect structure, not the source spelling of the rendered heading text.
 * False positives only select a bounded window; mdast decides what is a heading.
 */
const HEADING_MARKER = /#(?=[ \t]|$)|(?:^|[ \t>])(?:=+|-+)[ \t]*$/;
function mayMarkAcceptanceHeading(text: string): boolean {
    if (!HEADING_MARKER.test(text)) return false;
    // Plain ATX headings cannot depend on inline formatting or definitions.
    // Avoid spending one of the four windows on a known unrelated section.
    const opening = /^ {0,3}#{1,6}[ \t]+/.exec(text);
    if (!opening) return true;
    const label = text.slice(opening[0].length);
    return !/^[a-zA-Z0-9: \t]+$/.test(label) || isAcceptanceLabel(label);
}

export interface MarkdownLineScan {
    /**
     * Ascending offsets of lines that start a top-level block no earlier text
     * can change: an unindented line after a blank line, outside top-level
     * fences and multi-paragraph HTML blocks. After a blank line, only
     * indentation continues a list item, footnote or indented code, and no
     * paragraph or quote continues lazily, so such a line opens a new
     * top-level block (possibly a new list item or quote, read the same on
     * its own). Always starts with 0, the conservative fallback.
     */
    boundaries: number[];
    /** Ascending offsets of lines that may mark a heading. */
    candidates: number[];
    /** Ascending offsets of every line start, for line budgets. */
    lineStarts: number[];
}

/** One linear pass over `source`, whose bare CRs are already line breaks. */
export function scanMarkdownLines(source: string): MarkdownLineScan {
    const boundaries = [0];
    const candidates: number[] = [];
    const lineStarts: number[] = [];
    let fence: { marker: string; length: number } | null = null;
    let htmlEnd: readonly string[] | null = null;
    let previousBlank = true;
    for (let start = 0; start < source.length;) {
        const newline = source.indexOf('\n', start);
        const end = newline < 0 ? source.length : newline;
        const text = source.slice(start, source[end - 1] === '\r' ? end - 1 : end);
        lineStarts.push(start);
        if (mayMarkAcceptanceHeading(text)) candidates.push(start);
        const blank = BLANK_LINE.test(text);
        if (fence) {
            const closing = FENCE.exec(text);
            if (closing && closing[1][0] === fence.marker && closing[1].length >= fence.length
                && BLANK_LINE.test(text.slice(closing[0].length))) fence = null;
        } else if (htmlEnd) {
            if (endsHtmlBlock(text, htmlEnd)) htmlEnd = null;
        } else if (!blank) {
            if (previousBlank && start > 0 && !/^[ \t]/.test(text)) boundaries.push(start);
            const opening = FENCE.exec(text);
            if (opening && (opening[1][0] === '~' || !text.slice(opening[0].length).includes('`'))) {
                fence = { marker: opening[1][0], length: opening[1].length };
            } else {
                for (const [open, close] of HTML_BLOCKS) {
                    const match = open.exec(text);
                    if (match) {
                        if (!endsHtmlBlock(text.slice(match[0].length), close)) htmlEnd = close;
                        break;
                    }
                }
            }
        }
        previousBlank = blank;
        start = newline < 0 ? source.length : newline + 1;
    }
    return { boundaries, candidates, lineStarts };
}

/** The index of the last of the ascending `offsets` at or before `offset`, or 0. */
export function indexAtOrBefore(offsets: readonly number[], offset: number): number {
    let low = 0;
    let high = offsets.length - 1;
    while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (offsets[middle] <= offset) low = middle;
        else high = middle - 1;
    }
    return low;
}

export const MAX_ACCEPTANCE_MARKDOWN_CHARS = 16_384;
export const MAX_ACCEPTANCE_MARKDOWN_LINES = 400;
export const MAX_ACCEPTANCE_MARKDOWN_LINE_CHARS = 4_096;

/** Limit the input sent to the Markdown library, at complete physical lines only. */
export function boundedAcceptanceMarkdown(markdown: string): { source: string; cut: boolean } {
    const prefix = markdown.slice(0, MAX_ACCEPTANCE_MARKDOWN_CHARS + 1);
    const lineBreak = /\r\n|[\r\n]/g;
    let start = 0;
    for (let count = 0; start < markdown.length; count++) {
        const match = lineBreak.exec(prefix);
        const end = match?.index ?? prefix.length;
        const next = match ? lineBreak.lastIndex : markdown.length;
        if (count >= MAX_ACCEPTANCE_MARKDOWN_LINES || end - start > MAX_ACCEPTANCE_MARKDOWN_LINE_CHARS
            || next > MAX_ACCEPTANCE_MARKDOWN_CHARS) return { source: markdown.slice(0, start), cut: true };
        start = next;
    }
    return { source: markdown, cut: false };
}

/**
 * The earliest safe boundary from which the rest of `source` fits the parse
 * budget, so the window ends where the text does (an agent's report closes
 * with its acceptance list); null when no boundary leaves a tail that fits.
 */
export function trailingAcceptanceStart(source: string, scan: MarkdownLineScan): number | null {
    const { lineStarts, boundaries } = scan;
    let earliest = Math.max(0, source.length - MAX_ACCEPTANCE_MARKDOWN_CHARS);
    if (lineStarts.length > MAX_ACCEPTANCE_MARKDOWN_LINES) {
        earliest = Math.max(earliest, lineStarts[lineStarts.length - MAX_ACCEPTANCE_MARKDOWN_LINES]);
    }
    // Only lines ending inside the tail matter; a longer one moves the start past it.
    for (let index = lineStarts.length - 1; index >= 0; index--) {
        const next = lineStarts[index + 1] ?? source.length;
        if (next <= earliest) break;
        const end = source[next - 1] === '\n' ? (source[next - 2] === '\r' ? next - 2 : next - 1) : next;
        if (end - lineStarts[index] > MAX_ACCEPTANCE_MARKDOWN_LINE_CHARS) {
            earliest = Math.max(earliest, next);
            break;
        }
    }
    let low = 0;
    let high = boundaries.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (boundaries[middle] < earliest) low = middle + 1;
        else high = middle;
    }
    return low < boundaries.length ? boundaries[low] : null;
}
