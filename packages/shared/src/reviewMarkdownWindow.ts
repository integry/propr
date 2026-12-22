import { trimTrailing } from './reviewMarkdownText.js';

/** Only ordinary, context-free prose is safe to omit before locating a Markdown section. */
const PLAIN_LINE = /^[\p{L}\p{N}]/u;
const INLINE_SYNTAX = /[&<>*_~`[\]\\|\r]/;
const ORDERED_ITEM = /^\d{1,9}[.)](?:[ \t]|$)/;
const ATX = /^ {0,3}#{1,6}[ \t]+/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BLANK_LINE = /^[ \t]*$/;

function isPlain(text: string): boolean {
    return PLAIN_LINE.test(text) && !INLINE_SYNTAX.test(text) && !ORDERED_ITEM.test(text);
}

export function isAcceptanceLabel(text: string): boolean {
    return text.replace(/:\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase() === 'acceptance criteria';
}

function lineAt(source: string, start: number): { text: string; next: number } {
    const newline = source.indexOf('\n', start);
    const end = newline < 0 ? source.length : newline;
    const textEnd = newline >= 0 && source[end - 1] === '\r' ? end - 1 : end;
    return { text: source.slice(start, textEnd), next: newline < 0 ? end : end + 1 };
}

/**
 * Skip complete top-level text blocks and closed fences, but never guess
 * about a container, HTML block, definition, or formatting we cannot prove.
 * The Markdown parser still owns the meaning of that retained context. In
 * particular, an indented heading must not become top level by slicing.
 */
export function acceptancePrefixEnd(source: string): number {
    let start = 0;
    while (start < source.length) {
        const first = lineAt(source, start);
        if (BLANK_LINE.test(first.text)) {
            start = first.next;
            continue;
        }
        const fence = FENCE.exec(first.text);
        if (fence && !first.text.includes('\r') && (fence[1][0] === '~' || !first.text.slice(fence[0].length).includes('`'))) {
            const marker = fence[1][0];
            let lineStart = first.next;
            let closed = false;
            while (lineStart < source.length) {
                const line = lineAt(source, lineStart);
                const markerLine = FENCE.exec(line.text);
                if (markerLine && markerLine[1][0] === marker && markerLine[1].length >= fence[1].length
                    && BLANK_LINE.test(line.text.slice(markerLine[0].length))) {
                    start = line.next;
                    closed = true;
                    break;
                }
                lineStart = line.next;
            }
            if (!closed) return start;
            continue;
        }
        const atx = ATX.exec(first.text);
        if (atx) {
            const content = trimTrailing(first.text.slice(atx[0].length), ' \t');
            const beforeHashes = trimTrailing(content, '#');
            const title = /[ \t]$/.test(beforeHashes) ? beforeHashes : content;
            if (!isPlain(title) || isAcceptanceLabel(title)) return start;
        }
        if (!atx && !isPlain(first.text)) return start;
        let current = first.next;
        let paragraph = atx ? '' : first.text;
        while (current < source.length) {
            const line = lineAt(source, current);
            if (BLANK_LINE.test(line.text)) break;
            if (ATX.test(line.text) || FENCE.test(line.text)) break;
            // Keep a possible Setext heading and its entire paragraph together.
            if (SETEXT.test(line.text) && paragraph) return start;
            if (!isPlain(line.text)) return start;
            paragraph = line.text;
            current = line.next;
        }
        start = current;
    }
    return start;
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
