/**
 * Pure PR diff formatting for review prompts. Kept free of runtime
 * dependencies so prompt budgeting can be exercised without @propr/core.
 */

import { isBinaryFile, isDocumentationFile, isGeneratedOrVendorFile, isLockfile, isTestFile } from '@propr/shared';

export interface PRFile {
    filename: string;
    /** GitHub's blob id and original path, used to recover omitted patches. */
    sha?: string;
    previous_filename?: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
}

export interface FormattedPRDiff {
    diff: string;
    omittedFiles: string[];
}

/**
 * Formats PR files into a diff string for inclusion in review prompts.
 * Prioritizes concise, reviewable text diffs so the prompt budget is used on
 * changes the reviewer can act on before large/generated/binary artifacts.
 */
export function formatPRDiff(files: PRFile[], maxChars: number = 100000): string {
    return formatPRDiffWithMetadata(files, maxChars).diff;
}

export function formatPRDiffWithMetadata(files: PRFile[], maxChars: number = 100000): FormattedPRDiff {
    if (files.length === 0) return { diff: '', omittedFiles: [] };

    const prepared = preparePRDiff(files, Number.POSITIVE_INFINITY);
    const included = new Set<string>();
    let currentSize = 0;
    for (const file of prepared.files) {
        if (currentSize + file.section.length > maxChars) continue;
        included.add(file.filename);
        currentSize += file.section.length;
    }
    const assembled = assemblePRDiff(prepared, included);
    return { diff: assembled.diff, omittedFiles: assembled.omittedFiles };
}

export interface PreparedPRDiffFile {
    filename: string;
    section: string;
    /** Review-priority tier (lower is reviewed first); files are already sorted by it. */
    tier?: number;
}

/**
 * Untrimmed review diff shared by every reviewer of one job. Files appear in
 * review priority order; per-reviewer budgeting later selects which of them
 * fit. Only the bounded I/O guard and GitHub itself can drop files here.
 */
export interface PRDiffStats {
    filesChanged: number;
    additions: number;
    deletions: number;
}

export interface PreparedPRDiff {
    summary: string;
    /** Size of every changed file, including files later omitted from the diff text. */
    stats?: PRDiffStats;
    files: PreparedPRDiffFile[];
    /** Text changes GitHub returned without patch content. */
    missingPatchFiles: string[];
    /** Files dropped by the in-memory diff size guard, not by token capacity. */
    ioGuardOmittedFiles: string[];
    /**
     * Files a reviewer's budget keeps ahead of the other files of their tier
     * (an epic review's seam and unreviewed files). Changes only which files
     * are kept, never the order of the diff text.
     */
    priorityFiles?: ReadonlySet<string>;
    /** Already proven by complete passing reviews at the merged issue heads. */
    subReviewFiles?: ReadonlySet<string>;
    /**
     * Files changed since the previous review. A reviewer's budget keeps them
     * ahead of the other files of their tier and priority; like
     * `priorityFiles`, this never changes the order of the diff text.
     */
    recentFiles?: ReadonlySet<string>;
}

/**
 * The order in which a reviewer's budget retains files: the prepared order,
 * with priority files (an epic review's seam and unreviewed files) moved ahead
 * of the other files of their tier, then files changed since the previous
 * review ahead of the rest of their tier and priority.
 */
export function diffRetentionOrder(prepared: PreparedPRDiff): PreparedPRDiffFile[] {
    const priority = prepared.priorityFiles;
    const recent = prepared.recentFiles;
    if (!prepared.subReviewFiles?.size && (!priority || priority.size === 0) && (!recent || recent.size === 0)) return prepared.files;
    const rank = (file: PreparedPRDiffFile): number => (priority?.has(file.filename) ? 0 : 1);
    const recency = (file: PreparedPRDiffFile): number => (recent?.has(file.filename) ? 0 : 1);
    // Stable: within a tier, priority and recency, the size order of `preparePRDiff` holds.
    return [...prepared.files].sort((a, b) => Number(!!prepared.subReviewFiles?.has(a.filename)) - Number(!!prepared.subReviewFiles?.has(b.filename))
        || (a.tier ?? 0) - (b.tier ?? 0) || rank(a) - rank(b) || recency(a) - recency(b));
}

export interface AssembledPRDiff {
    diff: string;
    includedFiles: string[];
    /** Files that had patch content but did not fit the reviewer's budget. */
    budgetOmittedFiles: string[];
    missingPatchFiles: string[];
    ioGuardOmittedFiles: string[];
    /** Every file absent from the diff, for partial-review marking. */
    omittedFiles: string[];
}

/**
 * Prepare every patch that fits the in-memory I/O guard. Patches are selected
 * for the guard in retention order (see `diffRetentionOrder`), so a priority
 * file of an epic review is kept ahead of the other files of its tier; the
 * diff text and the omission list keep the size order either way. Files
 * changed since the previous review (`recentFiles`) are likewise kept ahead
 * of the other files of their tier and priority.
 */
export function preparePRDiff(
    files: PRFile[], ioGuardMaxChars: number, priorityFiles?: ReadonlySet<string>, recentFiles?: ReadonlySet<string>,
): PreparedPRDiff {
    return preparePRDiffWithOrder(files, ioGuardMaxChars, { priorityFiles, recentFiles });
}

export function preparePRDiffWithOrder(files: PRFile[], ioGuardMaxChars: number, {
    priorityFiles, recentFiles, subReviewFiles,
}: Pick<PreparedPRDiff, 'priorityFiles' | 'recentFiles' | 'subReviewFiles'>): PreparedPRDiff {
    const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
    const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
    const prepared: PreparedPRDiff = {
        summary: files.length > 0 ? `**${files.length} files changed** (+${totalAdditions}/-${totalDeletions})` : '',
        stats: { filesChanged: files.length, additions: totalAdditions, deletions: totalDeletions },
        files: [],
        missingPatchFiles: [],
        ioGuardOmittedFiles: [],
        ...(subReviewFiles?.size && { subReviewFiles }),
        ...(priorityFiles && priorityFiles.size > 0 && { priorityFiles }),
        ...(recentFiles && recentFiles.size > 0 && { recentFiles }),
    };

    const candidates: PreparedPRDiffFile[] = [];
    for (const file of [...files].sort(comparePRFilesForReview)) {
        // GitHub omits `patch` for text diffs that exceed its per-file limit.
        // A placeholder is not review coverage: fail closed by reporting the
        // file as omitted so downstream review/Ultrafix logic stays partial.
        if (!file.patch && !isBinaryFile(file.filename) && changedLineCount(file) > 0) {
            prepared.missingPatchFiles.push(file.filename);
            continue;
        }
        candidates.push({ filename: file.filename, section: formatPRFileDiffSection(file), tier: reviewPriority(file) });
    }

    const kept = new Set<PreparedPRDiffFile>();
    let currentSize = 0;
    for (const candidate of diffRetentionOrder({ ...prepared, files: candidates })) {
        if (currentSize + candidate.section.length > ioGuardMaxChars) continue;
        kept.add(candidate);
        currentSize += candidate.section.length;
    }
    for (const candidate of candidates) {
        if (kept.has(candidate)) prepared.files.push(candidate);
        else prepared.ioGuardOmittedFiles.push(candidate.filename);
    }

    return prepared;
}

/**
 * Build the diff text for the files a reviewer's budget selected. Files in
 * `shownElsewhere` (shown in full by the changes-since-the-previous-review
 * section) are left out of the text without counting as omitted, and named.
 */
export function assemblePRDiff(prepared: PreparedPRDiff, includedFilenames: ReadonlySet<string>, shownElsewhere?: ReadonlySet<string>): AssembledPRDiff {
    const isShownElsewhere = (file: PreparedPRDiffFile) => !includedFilenames.has(file.filename) && !!shownElsewhere?.has(file.filename);
    const included = prepared.files.filter(file => includedFilenames.has(file.filename));
    const budgetOmittedFiles = prepared.files.filter(file => !includedFilenames.has(file.filename) && !isShownElsewhere(file)).map(file => file.filename);
    const shownAbove = prepared.files.filter(isShownElsewhere).map(file => file.filename);
    const omittedFiles = [...prepared.missingPatchFiles, ...prepared.ioGuardOmittedFiles, ...budgetOmittedFiles];
    const note = buildOmittedFilesNote({
        missingPatchFiles: prepared.missingPatchFiles,
        ioGuardOmittedFiles: prepared.ioGuardOmittedFiles,
        budgetOmittedFiles,
    }, prepared.subReviewFiles);
    return {
        diff: prepared.summary ? `${prepared.summary}\n\n${included.map(file => file.section).join('\n')}${shownAboveNote(shownAbove)}${note}` : '',
        includedFiles: included.map(file => file.filename),
        budgetOmittedFiles,
        missingPatchFiles: [...prepared.missingPatchFiles],
        ioGuardOmittedFiles: [...prepared.ioGuardOmittedFiles],
        omittedFiles,
    };
}

const MAX_LISTED_OMITTED_FILES = 50;

function shownAboveNote(filenames: string[]): string {
    if (filenames.length === 0) return '';
    return ['', '', `*${filenames.length} ${filenames.length === 1 ? 'file is' : 'files are'} not repeated here: the changes since the previous review above show their whole change.*`,
        ...listOmittedFiles('Shown in full in the changes since the previous review', filenames)].join('\n');
}

function listOmittedFiles(heading: string, filenames: string[]): string[] {
    if (filenames.length === 0) return [];
    const listed = filenames.slice(0, MAX_LISTED_OMITTED_FILES).map(filename => `  - ${filename}`);
    const remaining = filenames.length - MAX_LISTED_OMITTED_FILES;
    return [`- ${heading} (${filenames.length}):`, ...listed, ...(remaining > 0 ? [`  - ...and ${remaining} more`] : [])];
}

function buildOmittedFilesNote(groups: { missingPatchFiles: string[]; ioGuardOmittedFiles: string[]; budgetOmittedFiles: string[] }, proven?: ReadonlySet<string>): string {
    const total = groups.missingPatchFiles.length + groups.ioGuardOmittedFiles.length + groups.budgetOmittedFiles.length;
    if (total === 0) return '';
    const credited = [...groups.missingPatchFiles, ...groups.ioGuardOmittedFiles, ...groups.budgetOmittedFiles].filter(file => proven?.has(file)).length;

    return [
        '',
        '',
        credited ? `*Note: ${credited} of ${total} omitted files have passing sub-PR review coverage; ${total - credited} remain uncovered by those reviews.*` : `*Note: Review diff is partial. ${total} ${total === 1 ? 'file was' : 'files were'} omitted from this diff. Large, binary, generated, and lockfile changes are deprioritized so smaller source changes fit first.*`,
        '',
        '**Files omitted from review diff:**',
        ...listOmittedFiles('GitHub supplied no patch content; a larger review budget cannot recover these', groups.missingPatchFiles),
        ...listOmittedFiles('Did not fit the review context budget', groups.budgetOmittedFiles),
        ...listOmittedFiles('Exceeded the diff size safety guard', groups.ioGuardOmittedFiles),
    ].join('\n');
}

function formatPRFileDiffSection(file: PRFile): string {
    const header = `## ${file.filename} (${file.status}, +${file.additions}/-${file.deletions})`;
    const patch = file.patch || '(binary or too large to display)';
    return `${header}\n\`\`\`diff\n${patch}\n\`\`\`\n`;
}

function comparePRFilesForReview(a: PRFile, b: PRFile): number {
    return reviewPriority(a) - reviewPriority(b)
        || patchSize(a) - patchSize(b)
        || changedLineCount(a) - changedLineCount(b)
        || a.filename.localeCompare(b.filename);
}

/**
 * Review-priority tier, lower first: runtime source, then tests, fixtures and
 * snapshots, then docs, generated/vendored files, lockfiles and binaries.
 * Generated (`.snap`) and docs checks run first, so those files keep their
 * lower tier even inside a test directory.
 */
function reviewPriority(file: PRFile): number {
    return file.patch ? patchPriority(file) : 50;
}

/** Recovery spends its bounded reads on the same tiers as prompt selection. */
export function patchPriority(file: PRFile): number {
    if (isBinaryFile(file.filename)) return 50;
    if (isLockfile(file.filename)) return 40;
    if (isGeneratedOrVendorFile(file.filename)) return 35;
    if (isDocumentationFile(file.filename)) return 20;
    if (isTestFile(file.filename)) return 10;
    return 0;
}

function patchSize(file: PRFile): number {
    return formatPRFileDiffSection(file).length;
}

function changedLineCount(file: PRFile): number {
    return file.additions + file.deletions;
}
