/**
 * S# suggestion records. A suggestion body is free-form Markdown prose; only
 * reserved record field lines and headings break it, and the machine contract
 * shows such a body verbatim rather than discarding the whole review.
 */

import {
    extractMarkdownRecords, hasSequentialRecordHeadings, MACHINE_FINDING_FIELDS, PUBLIC_FINDING_FIELDS, reject,
    type ParseDiagnostics,
} from './reviewMarkdownRecords.js';
import { hasRecordFieldHeader } from './reviewRecordFields.js';

export interface ReviewSuggestion {
    id: string;
    title: string;
    description: string;
}

/**
 * Field names a suggestion body cannot use as `- **name:**` lines: every
 * merge-blocker field in either contract, plus the retired `autoFix`
 * suggestion metadata. Any other bold label is ordinary prose.
 */
const RESERVED_SUGGESTION_FIELD_NAMES: ReadonlySet<string> = new Set([
    ...MACHINE_FINDING_FIELDS, ...PUBLIC_FINDING_FIELDS, 'autofix',
]);

const MALFORMED_SUGGESTION_NOTE = '_This suggestion used record fields or headings, which suggestions cannot contain, so it is shown verbatim:_';

/** Why a suggestion body cannot be published as written, or null when it can. */
function malformedSuggestionRule(body: string): string | null {
    if (hasRecordFieldHeader(body, RESERVED_SUGGESTION_FIELD_NAMES)) return 'body contains a reserved record field line';
    if (/^#{1,6}[ \t]+/m.test(body)) return 'body contains a Markdown heading';
    return null;
}

/**
 * Show a malformed suggestion body as an indented code block. Indented lines
 * are never field lines or headings, so the published comment still parses.
 */
function verbatimSuggestionDescription(body: string): string {
    const code = body.split('\n').map(line => (line.trim() === '' ? '' : `    ${line}`)).join('\n');
    return `${MALFORMED_SUGGESTION_NOTE}\n\n${code}`;
}

export function parseSuggestionRecords(
    section: string,
    options: {
        requireDescription: boolean;
        requireFirstId?: number;
        /** Publish malformed suggestion bodies verbatim instead of rejecting the section. */
        degradeMalformed?: boolean;
        sectionName: string;
        diagnostics?: ParseDiagnostics;
    },
): ReviewSuggestion[] | null {
    if (section.trim() === 'No suggestions.') return [];

    const { diagnostics, sectionName } = options;
    const records = extractMarkdownRecords(section, 'S');
    if (records.length === 0) {
        return reject(diagnostics, { section: sectionName, rule: 'expected `No suggestions.` or `### S#:` records' });
    }
    if (!hasSequentialRecordHeadings(section, records, 'S', { requireFirstId: options.requireFirstId })) {
        return reject(diagnostics, { section: sectionName, rule: 'S# headings must be well formed and numbered sequentially' });
    }
    const suggestions: ReviewSuggestion[] = [];
    for (const record of records) {
        if (options.requireDescription && record.body === '') {
            return reject(diagnostics, { section: sectionName, record: record.id, rule: 'suggestion has no description' });
        }
        const malformed = malformedSuggestionRule(record.body);
        if (malformed && !options.degradeMalformed) {
            return reject(diagnostics, { section: sectionName, record: record.id, rule: malformed });
        }
        if (malformed) diagnostics?.degradedSuggestions.push(record.id);
        suggestions.push({
            id: record.id,
            title: record.title,
            description: malformed ? verbatimSuggestionDescription(record.body) : record.body,
        });
    }
    return suggestions;
}
