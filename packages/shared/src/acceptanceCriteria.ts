/**
 * Acceptance criteria as a checklist. Pure: parses the criteria list out of an
 * issue or plan-item body, and the agent's per-criterion statements out of its
 * final report. Both are read from a CommonMark/GFM syntax tree, so code, HTML
 * and block quotes are told apart by the parser. No heading means no criteria.
 */

import type { Heading, List, ListItem, Nodes, Parent, Root, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString } from 'mdast-util-to-string';
import { gfm } from 'micromark-extension-gfm';
import { trimHorizontal, trimTrailing } from './reviewMarkdownText.js';
import { boundedAcceptanceMarkdown, indexAtOrBefore, isAcceptanceLabel, scanMarkdownLines, trailingAcceptanceStart } from './reviewMarkdownWindow.js';

export interface AcceptanceCriterion {
    /** Stable id by position: AC1, AC2, ...; prefixed with the issue number (`#12-AC2`) when several issues contribute. */
    id: string;
    text: string;
}

export type AcceptanceCriterionStatus = 'met' | 'not_met' | 'not_applicable' | 'not_addressed';

export interface AcceptanceCriterionResult extends AcceptanceCriterion {
    status: AcceptanceCriterionStatus;
    /** The agent's file, test or reason for its statement; absent when not addressed. */
    evidence?: string;
}

export const MAX_ACCEPTANCE_CRITERIA = 20;
/** The most criteria listed for a pull request linking several issues, across all of them. */
export const MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA = 60;
export const MAX_ACCEPTANCE_CRITERION_LENGTH = 300;
export const MAX_ACCEPTANCE_EVIDENCE_LENGTH = 300;
/**
 * Input bounds that keep parsing fast: micromark is quadratic in some inputs,
 * such as many lazy continuation lines or table rows, and in containers nested
 * on one line (`- - - …`, `> > …`), whose cost grows with the depth of every
 * such line and which overflow the stack when deep enough. Only the text
 * before the first line past the length or line bound is parsed. A line nested
 * too deep is read with its containers capped at MAX_LINE_CONTAINERS instead,
 * never as blank: a blank line would end the block it is in, so a quote's lazy
 * continuation, or the rest of an HTML block, would read as the report's own
 * text. Capped, the line still continues the containers around it (so literal
 * fenced-code content stays code and hides nothing after it), and its text,
 * with the lines continuing it, stays quoted when any dropped marker was a
 * block quote.
 * 65,536 characters is GitHub's limit for an issue body.
 */
const MAX_PARSED_LENGTH = 65_536;
const MAX_PARSED_LINES = 2_000;
/** Charge the real input to each parser call, including overlap and the optional re-anchor.
 * One pass covers disjoint windows; allow two more passes' worth for clipped block boundaries. */
const ACCEPTANCE_SEARCH_PASSES = 3;
/** The most block quotes and list items one line may open, as in `- > - > …`. */
const MAX_LINE_CONTAINERS = 8;
/** Sticky: read each successive marker at the cursor, never search ahead. */
const CONTAINER_MARKER = /(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)/y;

export const ACCEPTANCE_CRITERION_STATUS_LABEL: Record<AcceptanceCriterionStatus, string> = {
    met: 'met',
    not_met: 'not met',
    not_applicable: 'not applicable',
    not_addressed: 'not addressed',
};

/** Nodes that are never a source of criteria or statements. */
const HIDDEN = new Set<string>(['code', 'html', 'blockquote']);

/** A parsed document with its source, which node positions index into; `cut` when the parse bounds left text out. */
interface Document { source: string; tree: Root; cut: boolean }

/**
 * `line` with the containers it opens beyond MAX_LINE_CONTAINERS dropped, so its
 * text is the content of the last kept container. That container is a block
 * quote when any dropped marker was one: the text, and the lines lazily
 * continuing it, are quoted in the source, so they stay quoted. The leading
 * markers are kept as written, so the line still continues the containers of
 * the lines before it, such as a fenced code block in a quote or a list item.
 */
function capContainers(line: string): string {
    const indent = /^[ \t]*/.exec(line)![0].length;
    CONTAINER_MARKER.lastIndex = indent;
    let count = 0;
    let keepEnd = indent;
    let last = '';
    let end = indent;
    let quoted = false;
    for (let match = CONTAINER_MARKER.exec(line); match; match = CONTAINER_MARKER.exec(line)) {
        count++;
        end = CONTAINER_MARKER.lastIndex;
        if (count < MAX_LINE_CONTAINERS) keepEnd = end;
        else {
            if (count === MAX_LINE_CONTAINERS) last = match[0];
            if (match[0][0] === '>') quoted = true;
        }
    }
    if (count <= MAX_LINE_CONTAINERS) return line;
    // A thematic break looks like repeated list markers. Keep it as a break.
    const marker = line[indent];
    if (marker === '-' || marker === '*') {
        let i = indent;
        while (i < line.length && (line[i] === marker || line[i] === ' ' || line[i] === '\t')) i++;
        if (i === line.length) return line;
    }
    return line.slice(0, keepEnd) + (quoted ? '> ' : last) + line.slice(end);
}

/** CommonMark treats a bare CR as a line break too; preserve UTF-16 offsets. */
function normalizeBareCarriageReturns(text: string): string {
    return text.replace(/\r(?!\n)/g, '\n');
}

/** `markdown` up to the first line past the parse bounds, with each line nested too deep capped, and whether the bounds left text out. */
function parsedSource(markdown: string): { source: string; cut: boolean } {
    const source = normalizeBareCarriageReturns(markdown.slice(0, MAX_PARSED_LENGTH));
    let cut = source.length < markdown.length;
    let parsed = '';
    let start = 0;
    for (let line = 0; start < source.length; line++) {
        const newline = source.indexOf('\n', start);
        const end = newline < 0 ? source.length : newline;
        if (line >= MAX_PARSED_LINES) {
            cut = true;
            break;
        }
        const contentEnd = newline >= 0 && source[end - 1] === '\r' ? end - 1 : end;
        parsed += capContainers(source.slice(start, contentEnd));
        parsed += newline < 0 ? '' : source.slice(contentEnd, end + 1);
        start = end + 1;
    }
    return { source: parsed, cut };
}

function parse(markdown: string): Document {
    const { source, cut } = parsedSource(markdown);
    return { source, cut, tree: fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) };
}

function bound(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function hasChildren(node: Nodes): node is Nodes & Parent {
    return 'children' in node;
}

/**
 * The source of `node`'s inline content, as written, without its inline HTML
 * (such as `<!-- comments -->`): from its first child to its last, so a
 * heading's `#`s and a task item's checkbox are not part of it.
 */
function inlineSource(document: Document, node: Parent): string {
    const first = node.children[0]?.position?.start.offset;
    const last = node.children.at(-1)?.position?.end.offset;
    if (first === undefined || last === undefined) return '';
    const cuts: Array<[number, number]> = [];
    const collectHtml = (parent: Parent) => {
        for (const child of parent.children) {
            if (child.type === 'html' && child.position?.start.offset !== undefined && child.position.end.offset !== undefined) {
                cuts.push([child.position.start.offset, child.position.end.offset]);
            } else if (hasChildren(child)) collectHtml(child);
        }
    };
    collectHtml(node);
    const pieces: string[] = [];
    let position = first;
    for (const [start, end] of cuts) {
        pieces.push(document.source.slice(position, start));
        position = end;
    }
    pieces.push(document.source.slice(position, last));
    // Each comment reads as one space, with the spaces beside it, so the text around it is neither joined nor
    // spread; the spaces within the text, such as in a literal, and its line breaks stay as written.
    return pieces.map(trimHorizontal).filter(Boolean).join(' ');
}

/** `Acceptance criteria`, optionally emphasised and followed by a colon. */
function isAcceptanceHeading(heading: Heading): boolean {
    return isAcceptanceLabel(toString(heading));
}

/** The first "Acceptance criteria" heading in document order, at top level or in a list item, with the parent holding it. */
function findAcceptanceHeading(parent: Parent, matches = isAcceptanceHeading): { parent: Parent; index: number } | null {
    for (let index = 0; index < parent.children.length; index++) {
        const child = parent.children[index] as Nodes;
        if (child.type === 'heading' && matches(child)) return { parent, index };
        if (child.type === 'list' || child.type === 'listItem') {
            const found = findAcceptanceHeading(child, matches);
            if (found) return found;
        }
    }
    return null;
}

/** The nodes after the heading, up to the next heading of the same or a higher level among them. */
function criteriaSection(parent: Parent, index: number): { nodes: RootContent[]; closed: boolean } {
    const level = (parent.children[index] as Heading).depth;
    const nodes: RootContent[] = [];
    for (const node of parent.children.slice(index + 1)) {
        if (node.type === 'heading' && node.depth <= level) return { nodes, closed: true };
        nodes.push(node);
    }
    return { nodes, closed: false };
}

/** The text of an item's paragraphs and headings, including those of nested items, in order. */
function itemParts(document: Document, item: ListItem | List, parts: string[] = []): string[] {
    for (const child of item.children as Nodes[]) {
        if (child.type === 'paragraph' || child.type === 'heading') parts.push(inlineSource(document, child));
        else if (child.type === 'list' || child.type === 'listItem') itemParts(document, child, parts);
    }
    return parts;
}

const EMPTY_TASK = /^\[[ xX]\]$/;

/** Line breaks and the indentation of continuation lines read as one space; the spaces within a line, such as in a literal, stay as written. */
function joinParts(parts: readonly string[]): string {
    const pieces: string[] = [];
    let separator = '';
    for (const part of parts) {
        const text = part.split(/\r?\n/).map(trimHorizontal).join(' ').trim();
        if (!text) continue;
        pieces.push(separator, text);
        separator = /[:;,.]$/.test(text) ? ' ' : '; ';
    }
    return pieces.join('');
}

/**
 * The top-level list items under the first heading matching "Acceptance
 * criteria" (case-insensitive, any ATX or setext level), up to the next heading
 * of the same or a higher level. Each item is one criterion, worded as in the
 * source; nested items and headings inside the item are folded into it. Code,
 * HTML (including comments) and block quotes are dropped. At most
 * MAX_ACCEPTANCE_CRITERIA criteria of at most MAX_ACCEPTANCE_CRITERION_LENGTH
 * characters each.
 */
export function inspectAcceptanceCriteria(body: string | null | undefined): {
    criteria: AcceptanceCriterion[];
    incomplete: boolean;
} {
    if (!body) return { criteria: [], incomplete: false };
    const issue = normalizeBareCarriageReturns(body.slice(0, MAX_PARSED_LENGTH));
    const truncated = body.length > issue.length;
    // A complete document may define reference links anywhere. Let mdast resolve
    // them and render inline formatting before deciding whether a heading matches.
    if (!truncated && !boundedAcceptanceMarkdown(issue).cut) {
        const document = parse(issue);
        const heading = findAcceptanceHeading(document.tree);
        const nodes = heading ? criteriaSection(heading.parent, heading.index).nodes : [];
        return { criteria: sectionCriteria(document, nodes), incomplete: false };
    }
    const { boundaries, candidates, lineStarts } = scanMarkdownLines(issue);
    let remainingChars = ACCEPTANCE_SEARCH_PASSES * issue.length;
    let remainingLines = ACCEPTANCE_SEARCH_PASSES * Math.min(lineStarts.length, MAX_PARSED_LINES);
    const at = (start: number) => {
        const window = boundedAcceptanceMarkdown(issue.slice(start));
        remainingChars -= window.source.length;
        remainingLines -= window.lines;
        if (remainingChars < 0 || remainingLines < 0) return null;
        const cut = window.cut || truncated;
        const document = parse(window.source);
        // With clipped input the last top-level block may be incomplete. A
        // top-level criterion section is usable only if its end is also visible.
        const tree = cut ? { ...document.tree, children: document.tree.children.slice(0, -1) } : document.tree;
        const heading = findAcceptanceHeading(tree, node => mayRenderAsAcceptanceLabel(toString(node)));
        return { start, length: window.source.length, cut, document, tree, heading };
    };
    // The offset in `issue` of 1-based `line` of a window starting at `start`.
    // Capping deep containers changes line lengths, not line numbers, so measure by line.
    const lineOffset = (start: number, line: number) => lineStarts[indexAtOrBefore(lineStarts, start) + line - 1] ?? issue.length;
    const isOpen = (view: NonNullable<ReturnType<typeof at>>) => view.cut && view.heading?.parent === view.tree
        && !criteriaSection(view.heading.parent, view.heading.index).closed;
    // A section the window ends in may fit one parsed from the boundary just before its heading.
    const fromCandidate = (offset: number) => {
        const view = at(boundaries[indexAtOrBefore(boundaries, offset)]);
        if (!view?.heading || !isOpen(view)) return view;
        const line = view.heading.parent.children[view.heading.index].position?.start.line;
        const anchor = line === undefined ? view.start : boundaries[indexAtOrBefore(boundaries, lineOffset(view.start, line))];
        return anchor > view.start ? at(anchor) : view;
    };
    // Parse a bounded window from the safe block boundary before the first
    // line that may mark a heading. A window without the heading moves on to
    // the next such line past its complete blocks, which hold none.
    let candidate = 0;
    while (candidate < candidates.length) {
        const view = fromCandidate(candidates[candidate]);
        if (!view) break;
        const { heading, tree, cut, document, start } = view;
        if (heading) {
            if (!isAcceptanceHeading(heading.parent.children[heading.index] as Heading)) return { criteria: [], incomplete: true };
            if (isOpen(view)) return { criteria: [], incomplete: true };
            return { criteria: sectionCriteria(document, criteriaSection(heading.parent, heading.index).nodes), incomplete: false };
        }
        if (!cut) return { criteria: [], incomplete: false };
        const lastLine = tree.children.at(-1)?.position?.end.line;
        let covered = lastLine === undefined ? start : lineOffset(start, lastLine + 1);
        if (covered <= start) {
            // One block fills the window. Unless a heading or a list item, it
            // holds no heading this search reads, so its lines may be skipped.
            const only = document.tree.children[0];
            if (!only || only.type === 'list' || only.type === 'heading') break;
            covered = start + view.length;
        }
        while (candidate < candidates.length && candidates[candidate] < covered) candidate++;
        if (candidate < candidates.length && boundaries[indexAtOrBefore(boundaries, candidates[candidate])] <= start) break;
    }
    return { criteria: [], incomplete: truncated || candidate < candidates.length };
}

/**
 * Whether a heading's rendered text could be "Acceptance criteria" once its
 * reference links resolve. Their definitions could be outside a window, so
 * an unresolved one cannot rule out an earlier acceptance heading. A resolved
 * `[text][label]`, `[text][]` or `[text]` renders as `text`.
 */
function mayRenderAsAcceptanceLabel(label: string): boolean {
    if (isAcceptanceLabel(label)) return true;
    return label.includes('[') && isAcceptanceLabel(label.replace(/\]\[[^\]]*\]/g, ']').replace(/!?\[|\]/g, ''));
}

function sectionCriteria(document: Document, nodes: readonly RootContent[]): AcceptanceCriterion[] {
    return nodes
        .flatMap(node => (node.type === 'list' ? node.children : []))
        .map(item => joinParts(itemParts(document, item)))
        // GitHub renders `- [ ]` alone as an empty checkbox; micromark reads it as the text `[ ]`.
        .filter(text => !EMPTY_TASK.test(text))
        .filter(Boolean)
        .slice(0, MAX_ACCEPTANCE_CRITERIA)
        .map((text, index) => ({ id: `AC${index + 1}`, text: bound(text, MAX_ACCEPTANCE_CRITERION_LENGTH) }));
}

/** For callers that only show evidence for known criteria, where absence is not a pass. */
export function extractAcceptanceCriteria(body: string | null | undefined): AcceptanceCriterion[] {
    return inspectAcceptanceCriteria(body).criteria;
}

export interface LinkedIssueAcceptanceCriteria {
    criteria: AcceptanceCriterion[];
    /** Issues, in link order, some or all of whose criteria the total cap left out. */
    omittedIssueNumbers: number[];
    /** Issues for which the parser could not determine the complete first checklist. */
    unparsedIssueNumbers?: number[];
}

/**
 * The criteria of every linked issue, in link order. One issue keeps the plain
 * `AC1`, `AC2`, … ids; with several, each id is prefixed with its issue number
 * (`#12-AC2`), each issue keeps its own limit of MAX_ACCEPTANCE_CRITERIA, and at
 * most MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA are listed in total.
 */
export function extractLinkedIssuesAcceptanceCriteria(
    issues: ReadonlyArray<{ number: number; body: string | null | undefined }>,
): LinkedIssueAcceptanceCriteria {
    const criteria: AcceptanceCriterion[] = [];
    const omittedIssueNumbers: number[] = [];
    const unparsedIssueNumbers: number[] = [];
    for (const issue of issues) {
        const { criteria: own, incomplete } = inspectAcceptanceCriteria(issue.body);
        if (incomplete) unparsedIssueNumbers.push(issue.number);
        const room = MAX_LINKED_ISSUES_ACCEPTANCE_CRITERIA - criteria.length;
        if (own.length > room) omittedIssueNumbers.push(issue.number);
        criteria.push(...own.slice(0, room).map(criterion => issues.length > 1
            ? { ...criterion, id: `#${issue.number}-${criterion.id}` }
            : criterion));
    }
    return { criteria, omittedIssueNumbers, ...(unparsedIssueNumbers.length && { unparsedIssueNumbers }) };
}

/** `- AC1: text` lines for prompts; empty without criteria. */
export function formatAcceptanceCriteriaList(criteria: readonly AcceptanceCriterion[]): string {
    return criteria.map(criterion => `- ${criterion.id}: ${criterion.text}`).join('\n');
}

const STATUS_PATTERNS: ReadonlyArray<[AcceptanceCriterionStatus, RegExp]> = [
    ['not_applicable', /^(?:not[ \t]+applicable|n\/a|na)\b/i],
    ['not_met', /^(?:not[ \t]+met|unmet|partially[ \t]+met|partial)\b/i],
    ['met', /^met\b/i],
];

/**
 * One per-criterion statement, e.g. `**AC2:** met — \`src/a.ts\``,
 * `AC2 - not met: reason` or `| AC2 | met | test/a.test.ts |`.
 */
function parseStatementLine(line: string): { id: string; status: AcceptanceCriterionStatus; evidence: string } | null {
    const idMatch = /(?:#(\d{1,9})-)?\bAC(\d{1,3})\b/.exec(line);
    if (!idMatch) return null;
    // Only list markers, emphasis, brackets, checkboxes and table pipes may precede the id.
    if (!/^[\s\-*+>|#_[\]x\d.)]*$/i.test(line.slice(0, idMatch.index))) return null;
    const id = `${idMatch[1] ? `#${Number(idMatch[1])}-` : ''}AC${Number(idMatch[2])}`;
    let rest = line.slice(idMatch.index + idMatch[0].length).replace(/^[\s*_\]`)]*[:\-–—|.]?[\s*_`|]*/, '');
    let found: [AcceptanceCriterionStatus, string] | null = null;
    for (const [status, pattern] of STATUS_PATTERNS) {
        const match = pattern.exec(rest);
        if (match) {
            found = [status, rest.slice(match[0].length)];
            break;
        }
    }
    if (!found) return null;
    rest = trimTrailing(found[1].replace(/^[\s*_`]*(?:[:\-–—|,;.(]\s*)?/, ''), ' \t|*_').trim();
    // `line` is one line, so the evidence is kept as written, including the spaces within a literal.
    return { id, status: found[0], evidence: bound(rest, MAX_ACCEPTANCE_EVIDENCE_LENGTH) };
}

/**
 * The report's visible text lines in document order: each line of each
 * paragraph and heading, and each table row, outside code, HTML and block quotes.
 */
function statementLines(document: Document, parent: Parent, lines: string[] = []): string[] {
    for (const child of parent.children as Nodes[]) {
        if (HIDDEN.has(child.type)) continue;
        if (child.type === 'paragraph' || child.type === 'heading') lines.push(...inlineSource(document, child).split(/\r?\n/));
        else if (child.type === 'tableRow') {
            const { start, end } = child.position ?? {};
            if (start?.offset !== undefined && end?.offset !== undefined) lines.push(document.source.slice(start.offset, end.offset));
        } else if (hasChildren(child)) statementLines(document, child, lines);
    }
    return lines;
}

/**
 * Pair each criterion with the agent's last statement about it. A criterion
 * without a statement is `not_addressed`. Statements in code (such as a format
 * example), HTML comments or block quotes are not the agent's report and are
 * ignored.
 */
export function inspectAcceptanceReport(
    criteria: readonly AcceptanceCriterion[],
    agentReport: string | null | undefined,
): { results: AcceptanceCriterionResult[]; incomplete: boolean } {
    const statements = new Map<string, { status: AcceptanceCriterionStatus; evidence: string }>();
    const known = new Set(criteria.map(criterion => criterion.id));
    let incomplete = false;
    if (agentReport && known.size) {
        // The report ends with its acceptance list, and a later statement
        // overrides an earlier one, so parse the longest tail that fits the
        // budget, from a safe block boundary.
        const report = normalizeBareCarriageReturns(agentReport);
        const start = trailingAcceptanceStart(report, scanMarkdownLines(report));
        const window = start === null ? null : boundedAcceptanceMarkdown(report.slice(start));
        if (start !== null && window && !window.cut) {
            const document = parse(window.source);
            for (const line of statementLines(document, document.tree)) {
                const statement = parseStatementLine(line);
                if (statement && known.has(statement.id)) statements.set(statement.id, statement);
            }
        }
        // A criterion the tail does not mention may have a statement in the
        // omitted opening. Never treat that as resolved either way.
        incomplete = start === null || !window || window.cut || (start > 0 && statements.size < known.size);
    }
    const results = criteria.map((criterion): AcceptanceCriterionResult => {
        const statement = statements.get(criterion.id);
        if (!statement) return { ...criterion, status: 'not_addressed' };
        return { ...criterion, status: statement.status, ...(statement.evidence && { evidence: statement.evidence }) };
    });
    return { results, incomplete };
}

/** For callers that treat unavailable evidence as unverified, never as passed. */
export function evaluateAcceptanceCriteria(
    criteria: readonly AcceptanceCriterion[],
    agentReport: string | null | undefined,
): AcceptanceCriterionResult[] {
    return inspectAcceptanceReport(criteria, agentReport).results;
}

/** One top-level block of a Markdown text, as `[start, end)` offsets into that text. */
export interface MarkdownBlock {
    /** The mdast node type: `paragraph`, `heading`, `list`, `code`, `html`, `table`, … */
    type: string;
    start: number;
    end: number;
    /** The level of a heading; 0 for other blocks. */
    depth: number;
    /**
     * Whether the block holds the "Acceptance criteria" heading
     * `extractAcceptanceCriteria` reads: the heading itself at top level, or
     * the block (such as a list) it is nested in.
     */
    acceptanceHeading: boolean;
}

/** Offset in `markdown` of a point of the parsed source, whose lines match it one to one (a capped line ends where the original ends). */
function sourceOffset(markdown: string, parsedLines: readonly string[], starts: readonly number[], point: { line: number; column: number }): number {
    const index = point.line - 1;
    const end = markdown.indexOf('\n', starts[index]);
    const lineEnd = end < 0 ? markdown.length : end;
    if (point.column - 1 >= parsedLines[index].length) return lineEnd;
    return Math.min(lineEnd, starts[index] + point.column - 1);
}

/**
 * The top-level blocks of `markdown` as the GFM parser reads them, in order,
 * with offsets into `markdown` itself, so slicing it gives the author's text
 * unchanged. When the parse bounds leave text out, the last block parsed may
 * be incomplete, so it is left out too, with the text past the bounds.
 */
export function markdownBlocks(markdown: string): MarkdownBlock[] {
    const originalOffsets = normalizeBareCarriageReturns(markdown.slice(0, MAX_PARSED_LENGTH));
    const document = parse(originalOffsets);
    const cut = document.cut || markdown.length > originalOffsets.length;
    const parsedLines = document.source.split('\n');
    const starts: number[] = [];
    for (let offset = 0, line = 0; line < parsedLines.length; line++) {
        starts.push(offset);
        const newline = originalOffsets.indexOf('\n', offset);
        offset = newline < 0 ? originalOffsets.length : newline + 1;
    }
    const found = findAcceptanceHeading(document.tree);
    const criteriaOffset = found ? (found.parent.children[found.index] as Heading).position?.start.offset : undefined;
    const nodes = cut ? document.tree.children.slice(0, -1) : document.tree.children;
    return nodes.flatMap(node => {
        if (!node.position) return [];
        const { start, end } = node.position;
        return [{
            type: node.type,
            start: sourceOffset(originalOffsets, parsedLines, starts, start),
            end: sourceOffset(originalOffsets, parsedLines, starts, end),
            depth: node.type === 'heading' ? node.depth : 0,
            acceptanceHeading: criteriaOffset !== undefined && start.offset !== undefined && end.offset !== undefined
                && start.offset <= criteriaOffset && criteriaOffset < end.offset,
        }];
    });
}
