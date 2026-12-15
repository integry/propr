/**
 * Parsing and rendering for the structured review contract.
 *
 * Reviewing agents return a machine-oriented record with explicit policy
 * fields. GitHub comments use a smaller public contract whose section and F#
 * heading carry those policy meanings. Both forms remain parseable so /fix can
 * consume new comments while older comments continue to work.
 *
 * Record fields may span several lines using the continuation grammar in
 * `reviewRecordFields.ts`; older single-line records parse unchanged.
 */

import { extractRecordFields, formatRecordFields } from './reviewRecordFields.js';
import { parseReviewFindingCategory, type ReviewFindingCategory } from './reviewFindingCategory.js';
import { stripAiReviewMarkers } from './aiReviewMarkerStrip.js';
import {
    escapeRegExp, extractMarkdownRecords, extractMarkdownSection, hasExpectedSections, hasSequentialRecordHeadings,
    MACHINE_FINDING_FIELDS, PUBLIC_FINDING_FIELDS, reject, type ParseDiagnostics, type ReviewRejection,
} from './reviewMarkdownRecords.js';
import { parseSuggestionRecords, type ReviewSuggestion } from './reviewSuggestionRecords.js';

export type { ReviewRejection } from './reviewMarkdownRecords.js';
export type { ReviewSuggestion } from './reviewSuggestionRecords.js';

export type ReviewOutputStatus = 'valid_with_blockers' | 'valid_clean' | 'invalid';

export interface ActionableFinding {
    id: string;
    title: string;
    /** What kind of problem the blocker is; `correctness` for records that predate categories. */
    category: ReviewFindingCategory;
    violatedRequirement: string;
    evidence: string;
    introducedByPR: true;
    introducedByPRExplanation: string;
    requiredForMerge: true;
    minimumCorrection: string;
    /** The declined finding (e.g. `F3`) this record raises again with new evidence; absent on ordinary records. */
    reraises?: string;
}

export interface StructuredReviewResult {
    status: ReviewOutputStatus;
    actionableFindings: ActionableFinding[];
    suggestions: ReviewSuggestion[];
    score: number | null;
}

export const MERGE_BLOCKERS_INTRODUCTION = 'Every finding below was introduced by this PR and must be resolved before merging.';
export const SUGGESTIONS_INTRODUCTION = 'These are optional follow-ups and are not sent to `/fix`.';
export const FIX_COMMAND_COPY_LABEL = '**Copy and edit to choose records from this review:**';

const MACHINE_SECTION_HEADINGS = [
    'Overall Evaluation',
    'Actionable Findings',
    'Suggestions and Follow-ups',
    'Score',
] as const;

const PUBLIC_SECTION_HEADINGS = [
    'Overall Evaluation',
    'Merge blockers',
    'Suggestions',
    'Score',
] as const;

/** Error reviews are diagnostic comments and must never satisfy the review contract. */
const ERROR_REVIEW_MARKER_RE = /<!--\s*propr:ai-review\b[^>]*\berror\s*=\s*["']true["'][^>]*-->/i;

/** Accept the literal score line plus harmless symmetric Markdown emphasis. */
const SCORE_LINE_RE = /^(\*\*)?Score:[ \t]*(\d{1,2})[ \t]*\/[ \t]*10\1[ \t]*$/gm;

/** The only level-two heading added outside the model's review response. */
const REVIEW_TITLE_WRAPPER_RE = /^##[ \t]+🔍[ \t]+AI Code Review[ \t]+—[ \t]+[^\r\n]+[ \t]*\r?\n(?:\r?\n)?/;

function invalidReview(): StructuredReviewResult {
    return { status: 'invalid', actionableFindings: [], suggestions: [], score: null };
}

/**
 * The optional `reraises` field: the id of a declined finding this record
 * raises again. `undefined` when absent, `null` when present but not a single
 * F# id (backticks and bold around the id are accepted).
 */
function parseReraises(value: string | undefined): string | undefined | null {
    if (value === undefined) return undefined;
    const match = /^[`*]*(F[1-9]\d*)[`*]*\.?$/i.exec(value.trim());
    return match ? match[1].toUpperCase() : null;
}

function parseMachineActionableRecords(section: string, diagnostics?: ParseDiagnostics): ActionableFinding[] | null {
    const sectionName = 'Actionable Findings';
    const records = extractMarkdownRecords(section, 'F');
    if (records.length === 0) {
        return reject(diagnostics, { section: sectionName, rule: 'expected `No actionable findings.` or `### F1:` records' });
    }
    if (!hasSequentialRecordHeadings(section, records, 'F', { requireFirstId: 1 })) {
        return reject(diagnostics, { section: sectionName, rule: 'F# headings must be well formed and numbered sequentially from F1' });
    }

    const findings: ActionableFinding[] = [];
    for (const record of records) {
        const fields = extractRecordFields(record.body, MACHINE_FINDING_FIELDS);
        if (!fields) {
            return reject(diagnostics, {
                section: sectionName, record: record.id,
                rule: 'record contains unsupported formatting, an unknown field, or a duplicate field',
            });
        }
        const violatedRequirement = fields.get('violatedrequirement') ?? '';
        const evidence = fields.get('evidence') ?? '';
        const introducedByPR = fields.get('introducedbypr') ?? '';
        const requiredForMerge = fields.get('requiredformerge') ?? '';
        const minimumCorrection = fields.get('minimumcorrection') ?? '';
        const introducedByPRExplanation = introducedByPR.replace(/^true\b\s*(?:[-—:]\s*)?/i, '').trim();
        const category = parseReviewFindingCategory(fields.get('category'));
        if (!category || !violatedRequirement || !evidence || !introducedByPRExplanation || !minimumCorrection) {
            return reject(diagnostics, {
                section: sectionName, record: record.id,
                rule: 'record is missing a required field or has an unknown category',
            });
        }
        if (!/^true\b/i.test(introducedByPR) || !/^true\b/i.test(requiredForMerge)) {
            return reject(diagnostics, {
                section: sectionName, record: record.id,
                rule: '`introducedByPR` and `requiredForMerge` must both be true',
            });
        }
        const reraises = parseReraises(fields.get('reraises'));
        if (reraises === null) {
            return reject(diagnostics, { section: sectionName, record: record.id, rule: '`reraises` must name one finding id such as `F3`' });
        }
        findings.push({
            id: record.id,
            title: record.title,
            category,
            violatedRequirement,
            evidence,
            introducedByPR: true,
            introducedByPRExplanation,
            requiredForMerge: true,
            minimumCorrection,
            ...(reraises && { reraises }),
        });
    }
    return findings;
}

function parsePublicActionableRecords(section: string): ActionableFinding[] | null {
    if (section.trim() === 'No merge blockers.') return [];
    if (!section.startsWith(`${MERGE_BLOCKERS_INTRODUCTION}\n`)) return null;
    const recordsSection = section.slice(MERGE_BLOCKERS_INTRODUCTION.length).trim();
    // Continue accepting comments published before clean reviews stopped
    // including the merge-blocker policy preamble.
    if (recordsSection === 'No merge blockers.') return [];
    if (!/^### F\d+\b/.test(recordsSection)) return null;

    const records = extractMarkdownRecords(recordsSection, 'F');
    if (records.length === 0 || !hasSequentialRecordHeadings(recordsSection, records, 'F')) return null;

    const findings: ActionableFinding[] = [];
    for (const record of records) {
        const fields = extractRecordFields(record.body, PUBLIC_FINDING_FIELDS);
        if (!fields) return null;
        const violatedRequirement = fields.get('requiredbehavior') ?? '';
        const evidence = fields.get('evidence') ?? '';
        const minimumCorrection = fields.get('minimumfix') ?? '';
        const category = parseReviewFindingCategory(fields.get('category'));
        const reraises = parseReraises(fields.get('reraises'));
        if (fields.size !== 3 + Number(fields.has('category')) + Number(fields.has('reraises')) || !category || reraises === null) return null;
        if (!violatedRequirement || !evidence || !minimumCorrection) return null;
        findings.push({
            id: record.id,
            title: record.title.replace(/^🔴[ \t]+/, ''),
            category,
            violatedRequirement,
            evidence,
            introducedByPR: true,
            introducedByPRExplanation: 'Classified as introduced by this PR in the Merge blockers section.',
            requiredForMerge: true,
            minimumCorrection,
            ...(reraises && { reraises }),
        });
    }
    return findings;
}

function parsePublicSuggestionRecords(section: string): ReviewSuggestion[] | null {
    if (!section.startsWith(`${SUGGESTIONS_INTRODUCTION}\n`)) return null;
    const recordsSection = section.slice(SUGGESTIONS_INTRODUCTION.length).trim();
    // Published S# identifiers continue the PR-wide sequence exactly as F# does,
    // so a later review comment opens at S7 rather than S1.
    if (recordsSection !== 'No suggestions.' && !/^### S\d+\b/.test(recordsSection)) return null;
    // Description-less S# headings were used by older public comments. Keep
    // them parseable even though new machine output requires an explanation.
    const suggestions = parseSuggestionRecords(recordsSection, { requireDescription: false, sectionName: 'Suggestions' });
    return suggestions?.map(suggestion => ({
        ...suggestion,
        title: suggestion.title.replace(/^🟢[ \t]+/, ''),
    })) ?? null;
}

interface ReviewContract {
    headings: readonly [string, string, string, string];
    cleanSentinel: string;
    parseFindings(section: string, diagnostics?: ParseDiagnostics): ActionableFinding[] | null;
    parseSuggestions(section: string, diagnostics?: ParseDiagnostics): ReviewSuggestion[] | null;
}

const MACHINE_CONTRACT: ReviewContract = {
    headings: MACHINE_SECTION_HEADINGS,
    cleanSentinel: 'No actionable findings.',
    parseFindings: parseMachineActionableRecords,
    // Reviewers number their own output from S1; publishing renumbers it PR-wide.
    // A suggestion body is free-form prose, so one that breaks the record
    // grammar is shown verbatim rather than discarding the whole review.
    parseSuggestions: (section, diagnostics) => parseSuggestionRecords(section, {
        requireDescription: true, requireFirstId: 1, degradeMalformed: true,
        sectionName: 'Suggestions and Follow-ups', diagnostics,
    }),
};

const PUBLIC_CONTRACT: ReviewContract = {
    headings: PUBLIC_SECTION_HEADINGS,
    cleanSentinel: '',
    parseFindings: parsePublicActionableRecords,
    parseSuggestions: parsePublicSuggestionRecords,
};

function parseContract(body: string, contract: ReviewContract, diagnostics?: ParseDiagnostics): StructuredReviewResult {
    if (!hasExpectedSections(body, contract.headings)) {
        reject(diagnostics, {
            section: 'review',
            rule: `expected exactly the sections ${contract.headings.map(heading => `\`## ${heading}\``).join(', ')} in that order`,
        });
        return invalidReview();
    }

    const [overallHeading, findingsHeading, suggestionsHeading, scoreHeading] = contract.headings;
    const overallSection = extractMarkdownSection(body, overallHeading);
    const findingsSection = extractMarkdownSection(body, findingsHeading);
    const suggestionSection = extractMarkdownSection(body, suggestionsHeading);
    const scoreSection = extractMarkdownSection(body, scoreHeading);
    const scoreMatches = [...scoreSection.matchAll(SCORE_LINE_RE)];
    const score = scoreMatches.length === 1 ? Number.parseInt(scoreMatches[0][2], 10) : null;
    if (!overallSection) {
        reject(diagnostics, { section: overallHeading, rule: 'section is empty' });
        return invalidReview();
    }
    const suggestions = contract.parseSuggestions(suggestionSection, diagnostics);
    if (suggestions === null) return invalidReview();
    if (score === null || score < 1 || score > 10) {
        reject(diagnostics, { section: scoreHeading, rule: 'expected exactly one `Score: N/10` line with N from 1 to 10' });
        return invalidReview();
    }

    if (contract.cleanSentinel && findingsSection.trim() === contract.cleanSentinel) {
        return { status: 'valid_clean', actionableFindings: [], suggestions, score };
    }

    const actionableFindings = contract.parseFindings(findingsSection, diagnostics);
    if (actionableFindings === null) return invalidReview();
    return {
        status: actionableFindings.length === 0 ? 'valid_clean' : 'valid_with_blockers',
        actionableFindings,
        suggestions,
        score: actionableFindings.length > 0 ? Math.min(score, 6) : score,
    };
}

function prepareReviewBody(body: string): string {
    return stripReviewBoilerplate(body).replace(REVIEW_TITLE_WRAPPER_RE, '');
}

/**
 * Restore a dropped `## Overall Evaluation` heading in a reviewer response.
 * Models sometimes open with the evaluation prose (for example the
 * `Partial epic review: N of M issues merged` line a partial epic review must
 * start with) and leave out the heading above it. When the response has no
 * level-two heading before `## Actionable Findings`, no Overall Evaluation
 * heading anywhere, and prose before the first heading, that prose is the
 * evaluation, so the heading is put back instead of discarding the review.
 * Any other shape is returned unchanged and validated as before.
 */
export function restoreMissingOverallHeading(body: string): string {
    if (/^##[ \t]+Overall Evaluation[ \t]*$/im.test(body)) return body;
    const firstHeading = /^##[ \t]+(.+?)[ \t]*$/m.exec(body);
    if (!firstHeading || firstHeading[1] !== MACHINE_SECTION_HEADINGS[1]) return body;
    const preamble = body.slice(0, firstHeading.index).trim();
    if (!preamble || /^#[ \t]/m.test(preamble)) return body;
    return `## ${MACHINE_SECTION_HEADINGS[0]}\n\n${preamble}\n\n${body.slice(firstHeading.index)}`;
}

function prepareMachineReviewBody(body: string): string {
    return restoreMissingOverallHeading(prepareReviewBody(body));
}

/**
 * Parse either the private reviewer contract or the normalized public comment
 * contract. The private form is checked first for backwards compatibility.
 */
export function parseStructuredReview(body: string): StructuredReviewResult {
    if (ERROR_REVIEW_MARKER_RE.test(body)) return invalidReview();
    const cleaned = prepareReviewBody(body);
    const machineResult = parseContract(restoreMissingOverallHeading(cleaned), MACHINE_CONTRACT);
    return machineResult.status !== 'invalid'
        ? machineResult
        : parseContract(cleaned, PUBLIC_CONTRACT);
}

/** Parse only blocker records from either supported review representation. */
export function extractActionableFindings(body: string): ActionableFinding[] {
    const machineSection = extractMarkdownSection(body, 'Actionable Findings');
    if (machineSection) return parseMachineActionableRecords(machineSection) ?? [];
    return parsePublicActionableRecords(extractMarkdownSection(body, 'Merge blockers')) ?? [];
}

/** Parse suggestion headings from either supported review representation. */
export function extractReviewSuggestions(body: string): ReviewSuggestion[] {
    const machineSection = extractMarkdownSection(body, 'Suggestions and Follow-ups');
    const section = machineSection
        ? machineSection
        : extractMarkdownSection(body, 'Suggestions').slice(SUGGESTIONS_INTRODUCTION.length).trim();
    return extractMarkdownRecords(section, 'S').map(record => ({
        id: record.id,
        title: machineSection ? record.title : record.title.replace(/^🟢[ \t]+/, ''),
        description: record.body,
    }));
}

function formatPublicFindings(findings: ActionableFinding[]): string {
    if (findings.length === 0) return 'No merge blockers.';
    return findings.map(finding => [
        `### ${finding.id}: 🔴 ${finding.title}`,
        formatRecordFields([
            ['Category', finding.category],
            ['Required behavior', finding.violatedRequirement],
            ['Evidence', finding.evidence],
            ['Minimum fix', finding.minimumCorrection],
            ...(finding.reraises ? [['Reraises', finding.reraises] as [string, string]] : []),
        ]),
    ].join('\n')).join('\n\n');
}

/** Publish a contiguous block of PR-wide identifiers, e.g. `F9`, `F10`, ... . */
function renumberRecords<T extends { id: string }>(records: T[], prefix: 'F' | 'S', firstNumber: number): T[] {
    return records.map((record, index) => ({ ...record, id: `${prefix}${Math.max(1, firstNumber) + index}` }));
}

function evidenceReferencesChangedFile(evidence: string, changedFilePaths: readonly string[]): boolean {
    const normalizedEvidence = evidence.replace(/\\/g, '/');
    return changedFilePaths.some(rawPath => {
        const path = rawPath.replace(/\\/g, '/');
        const escapedPath = escapeRegExp(path);
        return new RegExp(`(?:^|[\\s\`'"(\\[])${escapedPath}(?=[:#\\s\`'",)\\]]|$)`).test(normalizedEvidence);
    });
}

/**
 * Highest number published across `records`, e.g. `F3` and `F11` give 11. A
 * number whose successor is not a safe integer is ignored: it cannot seed an
 * allocator that has to hand out the next identifier.
 */
export function highestReviewRecordNumber(records: readonly { id: string }[]): number {
    let highest = 0;
    for (const record of records) {
        const number = Number.parseInt(record.id.slice(1), 10);
        if (!Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(number + 1)) continue;
        highest = Math.max(highest, number);
    }
    return highest;
}

export interface PublicReviewRenderOptions {
    /** First PR-wide public F# identifier assigned to this review comment. */
    firstFindingNumber?: number;
    /** First PR-wide public S# identifier assigned to this review comment. */
    firstSuggestionNumber?: number;
    /** Base-to-head changed paths that every blocker must cite in its evidence. */
    changedFilePaths?: readonly string[];
}

function formatPublicSuggestions(suggestions: ReviewSuggestion[]): string {
    if (suggestions.length === 0) return 'No suggestions.';
    return suggestions.map(suggestion => [
        `### ${suggestion.id}: 🟢 ${suggestion.title}`,
        suggestion.description,
    ].filter(Boolean).join('\n\n')).join('\n\n');
}

export interface PublishableReviewAnalysis {
    publishable: { cleaned: string; parsed: StructuredReviewResult } | null;
    /** Why nothing is published; set exactly when `publishable` is null. */
    rejection?: ReviewRejection;
    /** Suggestions published verbatim because their bodies broke the record grammar. */
    degradedSuggestions: string[];
}

/** Validate a machine-oriented reviewer response and explain any rejection. */
export function analyzePublishableReview(
    body: string, options: Pick<PublicReviewRenderOptions, 'changedFilePaths'> = {},
): PublishableReviewAnalysis {
    const diagnostics: ParseDiagnostics = { degradedSuggestions: [] };
    const rejected = (rejection: ReviewRejection): PublishableReviewAnalysis =>
        ({ publishable: null, rejection, degradedSuggestions: diagnostics.degradedSuggestions });
    if (ERROR_REVIEW_MARKER_RE.test(body)) return rejected({ section: 'review', rule: 'response is an error review' });
    const cleaned = prepareMachineReviewBody(body);
    const parsed = parseContract(cleaned, MACHINE_CONTRACT, diagnostics);
    if (parsed.status === 'invalid') {
        return rejected(diagnostics.rejection ?? { section: 'review', rule: 'response does not follow the review contract' });
    }
    const uncited = options.changedFilePaths
        ? parsed.actionableFindings.find(finding =>
            !evidenceReferencesChangedFile(finding.evidence, options.changedFilePaths!),
        )
        : undefined;
    if (uncited) {
        return rejected({
            section: 'Actionable Findings', record: uncited.id,
            rule: 'evidence does not cite a file this pull request changes',
        });
    }
    return { publishable: { cleaned, parsed }, degradedSuggestions: diagnostics.degradedSuggestions };
}

/** The validated review `renderPublicReview` publishes, or null when it publishes none. */
export function parsePublishableReview(
    body: string, options: Pick<PublicReviewRenderOptions, 'changedFilePaths'> = {},
): { cleaned: string; parsed: StructuredReviewResult } | null {
    return analyzePublishableReview(body, options).publishable;
}

/** The score a published review shows: the parsed score under any external cap. */
export const publishedReviewScore = (score: number, scoreCap?: { maximum: number }): number =>
    Math.min(score, scoreCap?.maximum ?? 10);

/**
 * Validate a machine-oriented reviewer response, then render the normalized
 * Markdown that is safe to publish. Invalid responses return null so callers
 * can preserve the original diagnostic output and fail closed downstream.
 */
export function renderPublicReview(
    body: string,
    scoreCap?: { maximum: number; reason: string },
    options: PublicReviewRenderOptions = {},
): string | null {
    const publishable = parsePublishableReview(body, options);
    if (!publishable) return null;
    const { cleaned, parsed } = publishable;

    const publicFindings = renumberRecords(parsed.actionableFindings, 'F', options.firstFindingNumber ?? 1);
    const publicSuggestions = renumberRecords(parsed.suggestions, 'S', options.firstSuggestionNumber ?? 1);

    const overallSection = extractMarkdownSection(cleaned, 'Overall Evaluation');
    const originalScoreSection = extractMarkdownSection(cleaned, 'Score');
    const publishedScore = publishedReviewScore(parsed.score ?? 10, scoreCap);
    const scoreSection = originalScoreSection.replace(
        /^(\*\*)?Score:[ \t]*\d{1,2}[ \t]*\/[ \t]*10\1[ \t]*$/m,
        (_line, emphasis: string | undefined) => `${emphasis ?? ''}Score: ${publishedScore}/10${emphasis ?? ''}`,
    );
    const originalScore = Number.parseInt(
        originalScoreSection.match(/^(\*\*)?Score:[ \t]*(\d{1,2})[ \t]*\/[ \t]*10\1[ \t]*$/m)?.[2] ?? '',
        10,
    );
    const scoreCapNote = originalScore > publishedScore
        ? `\n\n_${parsed.actionableFindings.length > 0
            ? `Score capped at ${publishedScore} because merge blockers remain.`
            : scoreCap?.reason}_`
        : '';
    const mergeBlockersSection = parsed.actionableFindings.length === 0
        ? 'No merge blockers.'
        : `${MERGE_BLOCKERS_INTRODUCTION}\n\n${formatPublicFindings(publicFindings)}`;
    return [
        '## Overall Evaluation',
        overallSection,
        '## Merge blockers',
        mergeBlockersSection,
        '## Suggestions',
        SUGGESTIONS_INTRODUCTION,
        formatPublicSuggestions(publicSuggestions),
        '## Score',
        `${scoreSection}${scoreCapNote}`,
    ].join('\n\n');
}

/**
 * Strip machine-readable markers, the /fix tip and copyable command from a review
 * comment body before validating its review sections.
 */
export function stripReviewBoilerplate(body: string): string {
    let cleaned = stripAiReviewMarkers(body);
    cleaned = cleaned.replace(/\n?---\n> 💡 \*\*(?:Tip|Next step):\*\* Comment `\/fix`[^\n]*(?:\n>[^\n]*)*/g, '');
    cleaned = cleaned.replace(new RegExp(
        `^${escapeRegExp(FIX_COMMAND_COPY_LABEL)}\\r?\\n\\r?\\n` +
        '```text\\r?\\n/fix[^\\r\\n]*\\r?\\n```[ \\t]*(?:\\r?\\n|$)',
        'gm',
    ), '');
    return cleaned.trimEnd();
}
