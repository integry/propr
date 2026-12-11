/**
 * Whole-file budget selection for the diff sections of a review prompt: the
 * full base-to-head diff and the changes since the previous review (see
 * `reviewSinceLastReview.ts`). Used by `selectWithinBudget` in
 * `reviewPromptBuilder.ts`.
 */

import { assemblePRDiff, diffRetentionOrder, type PreparedPRDiff } from './prDiffFormatting.js';
import { NO_CHANGES_SINCE_REVIEW_TEXT } from './reviewSinceLastReviewText.js';
import type { ReviewTokenEstimator } from './reviewTokenEstimator.js';

export const PR_DIFF_TRUNCATION_MARKER = '\n\n[PR diff truncated to fit the PR review context budget. Files or diff ranges were omitted by the review budget, so this review is partial.]';
/** Replaces the full diff when it cannot fit but every file it holds is shown in full by the changes since the previous review. */
export const PR_DIFF_SHOWN_ELSEWHERE_MARKER = '\n\n[PR diff not repeated to fit the PR review context budget: the changes since the previous review above show the whole change of every file in it.]';

// Slack per assembled section for tokenizer merges across section boundaries.
export const SECTION_BOUNDARY_SLACK_TOKENS = 4;

export interface ChangesSinceReviewBudgetInput {
    preparedDiff: PreparedPRDiff;
    /** Files whose whole change the section shows; a trimmed full diff need not repeat them. */
    fullyShownFiles: ReadonlySet<string>;
}

/**
 * Recent changes normally outlast the base-to-head diff. If that hid unreviewed
 * epic code behind a credited recent patch, try giving the full diff first
 * claim on the same budget. It ranks unreviewed paths first. Only switch if
 * that recovers coverage without losing any previously shown unreviewed path.
 * Both passes do their own whole-file and "shown elsewhere" accounting.
 */
export function prioritizeUnreviewedFiles<T extends { budgetOmittedFiles: readonly string[] }>(
    proven: ReadonlySet<string> | undefined,
    recent: ChangesSinceReviewBudgetInput | undefined,
    select: (trimRecentFirst: boolean) => T,
): T {
    const normal = select(false);
    if (!proven?.size || !recent?.preparedDiff.files.some(file => proven.has(file.filename))) return normal;
    const omitted = new Set(normal.budgetOmittedFiles.filter(file => !proven.has(file)));
    if (!omitted.size) return normal;
    const alternative = select(true);
    const remaining = alternative.budgetOmittedFiles.filter(file => !proven.has(file));
    return remaining.length < omitted.size && remaining.every(file => omitted.has(file)) ? alternative : normal;
}

interface SelectedDiff { diff: string; budgetOmittedFiles: string[]; includedFiles: string[]; shownElsewhereFiles: string[] }

/**
 * Whole diff files, in retention order (see `diffRetentionOrder`), whose
 * estimated cost fits `allowance`. Files in `shownElsewhere` (shown in full by
 * the changes since the previous review) are not repeated and do not count as
 * omitted; `emptyMarker` replaces the diff when not even its summary fits,
 * unless every file is shown elsewhere (then a marker saying so).
 */
export function selectDiffFiles(
    preparedDiff: PreparedPRDiff,
    allowance: number,
    estimator: ReviewTokenEstimator,
    { shownElsewhere, emptyMarker = PR_DIFF_TRUNCATION_MARKER }: { shownElsewhere?: ReadonlySet<string>; emptyMarker?: string } = {},
): SelectedDiff {
    const selected = new Set<string>();
    // Upper bound for the summary and omission note: every file omitted.
    let used = estimator.estimate(assemblePRDiff(preparedDiff, selected, shownElsewhere).diff, { cache: false });
    if (used > allowance) {
        // Files shown in full elsewhere stay covered even when not even the summary fits.
        const shownElsewhereFiles = preparedDiff.files.filter(file => shownElsewhere?.has(file.filename)).map(file => file.filename);
        const budgetOmittedFiles = preparedDiff.files.filter(file => !shownElsewhere?.has(file.filename)).map(file => file.filename);
        const fullyCovered = shownElsewhereFiles.length > 0 && budgetOmittedFiles.length === 0
            && preparedDiff.missingPatchFiles.length === 0 && preparedDiff.ioGuardOmittedFiles.length === 0;
        const omitted = [...budgetOmittedFiles, ...preparedDiff.missingPatchFiles, ...preparedDiff.ioGuardOmittedFiles];
        const credited = omitted.length > 0 && omitted.every(file => preparedDiff.subReviewFiles?.has(file));
        const marker = credited && emptyMarker === PR_DIFF_TRUNCATION_MARKER
            ? '[Diff omitted for budget. Passing sub-PR reviews cover every omitted file.]' : emptyMarker;
        return { diff: fullyCovered ? PR_DIFF_SHOWN_ELSEWHERE_MARKER : marker, budgetOmittedFiles, includedFiles: [], shownElsewhereFiles };
    }
    for (const file of diffRetentionOrder(preparedDiff)) {
        if (shownElsewhere?.has(file.filename)) continue;
        const cost = estimator.estimate(file.section) + SECTION_BOUNDARY_SLACK_TOKENS;
        if (used + cost > allowance) continue;
        selected.add(file.filename);
        used += cost;
    }
    const assembled = assemblePRDiff(preparedDiff, selected, shownElsewhere);
    const shownElsewhereFiles = preparedDiff.files.filter(file => !selected.has(file.filename) && shownElsewhere?.has(file.filename)).map(file => file.filename);
    return { diff: assembled.diff, budgetOmittedFiles: assembled.budgetOmittedFiles, includedFiles: assembled.includedFiles, shownElsewhereFiles };
}

/** The untrimmed changes since the previous review, or a sentence when none of the pull request's files changed. */
export function assembleChangesSinceReview(input: ChangesSinceReviewBudgetInput): string {
    const { preparedDiff } = input;
    return assemblePRDiff(preparedDiff, new Set(preparedDiff.files.map(file => file.filename))).diff || NO_CHANGES_SINCE_REVIEW_TEXT;
}

/**
 * Trims the two diff sections of one prompt by whole files and tracks the
 * full-diff files the budget omitted. The full diff is trimmed first and may
 * skip the files the changes since the previous review show in full; once that
 * section drops some of them too they count as omitted again, and the full
 * diff must be selected again (`prDiffStale`) so it no longer claims they are
 * shown above.
 */
export class DiffSectionTrimmer {
    budgetOmittedFiles: string[] = [];
    /** Set when the rendered full diff names files as shown in full that the changes since the previous review no longer show. */
    prDiffStale = false;
    private shownElsewhereFiles: string[] = [];
    /** Files the full diff may skip: those the changes since the previous review still show in full. */
    private coveredFiles: ReadonlySet<string> | undefined;

    constructor(
        private readonly estimator: ReviewTokenEstimator,
        private readonly preparedDiff: PreparedPRDiff | undefined,
        private readonly changesSinceReview: ChangesSinceReviewBudgetInput | undefined,
    ) {
        this.coveredFiles = changesSinceReview?.fullyShownFiles;
    }

    /** The trimmed section, or null when `key` is not a diff section with prepared files. */
    trim(key: string, allowance: number): string | null {
        if (key === 'prDiff' && this.preparedDiff) {
            const selected = selectDiffFiles(this.preparedDiff, allowance, this.estimator, { shownElsewhere: this.coveredFiles });
            this.budgetOmittedFiles = selected.budgetOmittedFiles;
            this.shownElsewhereFiles = selected.shownElsewhereFiles;
            this.prDiffStale = false;
            return selected.diff;
        }
        if (key === 'changesSinceReview' && this.changesSinceReview) {
            const selected = selectDiffFiles(this.changesSinceReview.preparedDiff, allowance, this.estimator, { emptyMarker: '' });
            const kept = new Set(selected.includedFiles);
            const dropped = this.shownElsewhereFiles.filter(file => !kept.has(file));
            this.coveredFiles = new Set([...this.changesSinceReview.fullyShownFiles].filter(file => kept.has(file)));
            if (dropped.length > 0) {
                this.budgetOmittedFiles = [...this.budgetOmittedFiles, ...dropped];
                this.shownElsewhereFiles = this.shownElsewhereFiles.filter(file => kept.has(file));
                this.prDiffStale = true;
            }
            return selected.diff;
        }
        return null;
    }
}
