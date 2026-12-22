/**
 * Scope exclusions read from an issue body or a plan brief by heading only:
 * no model call classifies or summarises them, and nothing is stored. Reviews,
 * finding validation and fix runs read them each time their prompt is built.
 *
 * - An issue's exclusions are its sections headed "Out of scope" or "Non-goals".
 * - A plan's constraints are the sections of its brief headed "Constraints",
 *   "Out of scope" or "Non-goals". The rest of the brief is never used.
 *
 * A heading matches at any ATX level (`#` to `######`), case-insensitively,
 * ignoring emphasis, a trailing colon and the difference between spaces and
 * hyphens. A section runs to the next heading of the same or a higher level;
 * headings inside fenced code blocks are not headings.
 */

import { trimTrailing } from './reviewMarkdownText.js';

/** Heading texts of an issue's scope exclusions, normalized. */
const ISSUE_EXCLUSION_HEADINGS = ['out of scope', 'non goals', 'non goal', 'nongoals'];
/** Heading texts of a plan brief's constraints, normalized. */
const PLAN_CONSTRAINT_HEADINGS = ['constraints', 'constraint', ...ISSUE_EXCLUSION_HEADINGS];

/** Bounds a single section, so a brief made of one huge section cannot crowd the prompt. */
export const MAX_SCOPE_SECTION_LENGTH = 4000;

export interface ScopeSection {
    /** The heading as written, without its `#` markers. */
    heading: string;
    /** The section's text below the heading, trimmed; never empty. */
    text: string;
}

const ATX_OPEN = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Read the opener first, then strip only a whitespace-separated closing run of hashes. */
function readHeading(line: string): { level: number; text: string } | null {
    const open = ATX_OPEN.exec(line);
    if (!open || /[\u2028\u2029]/.test(line)) return null;
    const content = trimTrailing(line.slice(open[0].length), ' \t');
    const beforeHashes = trimTrailing(content, '#');
    const closing = beforeHashes.length < content.length && /[ \t]$/.test(beforeHashes);
    return { level: open[1].length, text: (closing ? beforeHashes : content).trim() };
}

function normalizeHeading(text: string): string {
    return trimTrailing(text.replace(/[*_`]/g, '').trimEnd(), ':.')
        .replace(/[\s-]+/g, ' ')
        .trim()
        .toLowerCase();
}

function bound(text: string): string {
    return text.length <= MAX_SCOPE_SECTION_LENGTH ? text : `${text.slice(0, MAX_SCOPE_SECTION_LENGTH - 1).trimEnd()}…`;
}

/** The sections of `markdown` whose heading, normalized, is one of `headings`, in document order. */
export function extractHeadedSections(markdown: string | null | undefined, headings: readonly string[]): ScopeSection[] {
    if (!markdown) return [];
    const wanted = new Set(headings);
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const sections: ScopeSection[] = [];
    let current: { heading: string; level: number; lines: string[] } | null = null;
    let fence: string | null = null;
    const finish = () => {
        const text = current?.lines.join('\n').trim();
        if (current && text) sections.push({ heading: current.heading, text: bound(text) });
        current = null;
    };
    for (const line of lines) {
        const fenceMatch = FENCE.exec(line);
        if (fence) {
            if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !line.slice(fenceMatch[0].length).trim()) fence = null;
            current?.lines.push(line);
            continue;
        }
        if (fenceMatch) {
            fence = fenceMatch[1];
            current?.lines.push(line);
            continue;
        }
        const heading = readHeading(line);
        if (heading) {
            const { level, text } = heading;
            if (current && level <= current.level) finish();
            if (!current) {
                if (wanted.has(normalizeHeading(text))) current = { heading: text.replace(/[*_`]/g, '').trim(), level, lines: [] };
                continue;
            }
        }
        current?.lines.push(line);
    }
    finish();
    return sections;
}

/** An issue body's "Out of scope" and "Non-goals" sections. */
export function extractIssueScopeExclusions(body: string | null | undefined): ScopeSection[] {
    return extractHeadedSections(body, ISSUE_EXCLUSION_HEADINGS);
}

/** A plan brief's "Constraints", "Out of scope" and "Non-goals" sections. */
export function extractPlanScopeConstraints(brief: string | null | undefined): ScopeSection[] {
    return extractHeadedSections(brief, PLAN_CONSTRAINT_HEADINGS);
}

/** The exclusions one issue or plan brief contributes. */
export interface ScopeExclusionSource {
    /** Where the sections were read, e.g. `issue #12` or `plan "Billing" brief`. */
    origin: string;
    sections: ScopeSection[];
}

/**
 * The exclusions of several sources as prompt text, one block per section,
 * each naming its heading and origin so a finding can name the exclusion it
 * falls under. Empty when no source has a section.
 */
export function formatScopeExclusionSources(sources: readonly ScopeExclusionSource[]): string {
    return sources
        .flatMap(source => source.sections.map(section => `---\n**${section.heading}** (${source.origin})\n${section.text}\n---\n`))
        .join('');
}

/**
 * What an exclusion never covers: these findings stay merge blockers. Shared
 * by the review, validation and fix prompts so they state the same rule.
 */
export const SCOPE_EXCLUSION_EXCEPTIONS = 'An exclusion never covers: a failure of an acceptance criterion; a security or authorization defect; '
    + 'data loss or corruption on the normal, single-process path; a regression in behaviour that existed before this pull request.';
