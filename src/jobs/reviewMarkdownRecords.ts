/**
 * Markdown section and record helpers shared by the review contracts, plus the
 * diagnostics that explain why a review response was rejected.
 */

/** Why a review response was rejected: the section, the record within it, and the rule it broke. */
export interface ReviewRejection {
    section: string;
    record?: string;
    rule: string;
}

/**
 * Collects the first rejection reason of a parse, plus the suggestions it
 * published verbatim because their bodies were malformed.
 */
export interface ParseDiagnostics {
    rejection?: ReviewRejection;
    degradedSuggestions: string[];
}

export function reject(diagnostics: ParseDiagnostics | undefined, rejection: ReviewRejection): null {
    if (diagnostics && !diagnostics.rejection) diagnostics.rejection = rejection;
    return null;
}

export function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractMarkdownSection(body: string, heading: string): string {
    const headingRe = new RegExp(`^##[ \\t]+${escapeRegExp(heading)}(?:[ \\t]+.*)?$`, 'im');
    const match = headingRe.exec(body);
    if (!match) return '';
    const contentStart = match.index + match[0].length;
    const rest = body.slice(contentStart);
    const nextHeading = /^##\s+/m.exec(rest);
    return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
}

export interface MarkdownRecord {
    id: string;
    title: string;
    body: string;
}

export function extractMarkdownRecords(section: string, prefix: 'F' | 'S'): MarkdownRecord[] {
    const headingRe = new RegExp(`^###[ \\t]+(${prefix}\\d+)[ \\t]*(?::|[-—])[ \\t]*(.+)$`, 'gim');
    const matches = [...section.matchAll(headingRe)];
    return matches.map((match, index) => ({
        id: match[1].toUpperCase(),
        title: match[2].trim(),
        body: section.slice(
            (match.index ?? 0) + match[0].length,
            matches[index + 1]?.index ?? section.length,
        ).trim(),
    }));
}

export function hasExactlyOneSection(body: string, heading: string): boolean {
    const headingRe = new RegExp(`^##[ \\t]+${escapeRegExp(heading)}[ \\t]*$`, 'gim');
    return [...body.matchAll(headingRe)].length === 1;
}

export function hasExpectedSections(body: string, headings: readonly string[]): boolean {
    const sectionMatches = headings.map(heading => {
        const headingRe = new RegExp(`^##[ \\t]+${escapeRegExp(heading)}[ \\t]*$`, 'im');
        return headingRe.exec(body);
    });
    const actualHeadings = [...body.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)]
        .map(match => match[1].trim());

    return sectionMatches.every((match): match is RegExpExecArray => match !== null)
        && sectionMatches.every((match, index) => index === 0 || match!.index > sectionMatches[index - 1]!.index)
        && headings.every(heading => hasExactlyOneSection(body, heading))
        && actualHeadings.length === headings.length
        && actualHeadings.every((heading, index) => heading === headings[index]);
}

export function hasSequentialRecordHeadings(
    section: string,
    records: MarkdownRecord[],
    prefix: 'F' | 'S',
    options: { requireFirstId?: number } = {},
): boolean {
    const allRecordHeadings = [
        ...section.matchAll(new RegExp(`^###[ \\t]+${prefix}\\d+\\b.*$`, 'gim')),
    ];
    const firstNumber = Number.parseInt(records[0]?.id.slice(1) ?? '', 10);
    return allRecordHeadings.length === records.length
        && Number.isInteger(firstNumber)
        && firstNumber >= 1
        && (options.requireFirstId === undefined || firstNumber === options.requireFirstId)
        && records.every((record, index) => record.id === `${prefix}${firstNumber + index}`);
}

// `category` is optional in both contracts so records written before it parse.
export const MACHINE_FINDING_FIELDS: ReadonlySet<string> = new Set([
    'category',
    'violatedrequirement',
    'evidence',
    'introducedbypr',
    'requiredformerge',
    'minimumcorrection',
    'reraises',
]);

export const PUBLIC_FINDING_FIELDS: ReadonlySet<string> = new Set(['category', 'requiredbehavior', 'evidence', 'minimumfix', 'reraises']);
