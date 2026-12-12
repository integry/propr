/**
 * Prompt text of the changes-since-the-previous-review section (see
 * `reviewSinceLastReview.ts`). Pure, so prompt budgeting can be exercised
 * without @propr/core.
 */

import type { PreparedPRDiff } from './prDiffFormatting.js';

/**
 * Outcome when the pull request has an earlier review at another head:
 * `changes` holds the pull request files changed since that head, and
 * `unavailable` means they could not be isolated (the previous head is no
 * longer an ancestor of the current one, or the comparison failed).
 */
export type ChangesSinceLastReview =
    | {
        status: 'changes';
        previousHeadSha: string;
        /** Untrimmed diff of the pull request files changed since the previous review. */
        preparedDiff: PreparedPRDiff;
        /**
         * Files whose whole base-to-head change is shown by this section (the
         * patch since the previous review equals the pull request's patch), so
         * a trimmed full diff need not repeat them.
         */
        fullyShownFiles: ReadonlySet<string>;
        /**
         * Pull request files the base branch merged since the previous review
         * also changed: their own changes cannot be told apart from the merged
         * ones, so the section names them instead of showing them.
         */
        notIsolatedFiles: readonly string[];
    }
    | { status: 'unavailable'; previousHeadSha: string; reason: string };

/**
 * Pull request files changed since the previous review, whether the section
 * shows them or not; empty without isolated changes. A trimmed full diff keeps
 * them ahead of the other files of their tier (see `diffRetentionOrder`).
 */
export function filesChangedSinceReview(changes: ChangesSinceLastReview | null | undefined): Set<string> {
    if (!changes || changes.status !== 'changes') return new Set();
    const { preparedDiff } = changes;
    return new Set([
        ...preparedDiff.files.map(file => file.filename),
        ...preparedDiff.missingPatchFiles,
        ...preparedDiff.ioGuardOmittedFiles,
        ...changes.notIsolatedFiles,
    ]);
}

/** Rendered in place of the section body once the review budget emptied it. */
export const CHANGES_SINCE_REVIEW_TRUNCATION_MARKER = '[Changes since the previous review omitted to fit the PR review context budget.]';

/** Body when the head moved but none of the pull request's files changed (for example, only the base branch was merged). */
export const NO_CHANGES_SINCE_REVIEW_TEXT = 'None of the pull request\'s files changed since the previous review.';

export interface ChangesSinceReviewSectionInput {
    /** Head SHA of the previous review when its changes were isolated. */
    changesSinceReviewHead?: string;
    /** Diff of the pull request files changed since that head; possibly trimmed. */
    changesSinceReview?: string;
    /** Pull request files left out of the section because a merged base branch also changed them. */
    changesSinceReviewNotIsolatedFiles?: readonly string[];
    /** Head SHA of the previous review when the changes since it could not be isolated. */
    changesSinceReviewUnavailableHead?: string;
}

const shortSha = (sha: string): string => `\`${sha.slice(0, 12)}\``;

const MAX_LISTED_NOT_ISOLATED_FILES = 20;

function notIsolatedSentence(files: readonly string[]): string {
    const listed = files.slice(0, MAX_LISTED_NOT_ISOLATED_FILES).map(file => `\`${file}\``).join(', ');
    const more = files.length > MAX_LISTED_NOT_ISOLATED_FILES ? ` and ${files.length - MAX_LISTED_NOT_ISOLATED_FILES} more` : '';
    return ` The base branch merged since then also changed ${files.length === 1 ? 'this pull request file' : `these ${files.length} pull request files`}, so ${files.length === 1 ? 'its' : 'their'} changes since the previous review could not be separated from the merged ones and are not shown here; review them in the full PR diff: ${listed}${more}.`;
}

/** The section, the one-sentence notice when the changes could not be isolated, or nothing. */
export function buildChangesSinceReviewSection(input: ChangesSinceReviewSectionInput): string {
    if (input.changesSinceReviewHead) {
        const notIsolated = input.changesSinceReviewNotIsolatedFiles ?? [];
        let body = input.changesSinceReview || CHANGES_SINCE_REVIEW_TRUNCATION_MARKER;
        if (notIsolated.length > 0 && body === NO_CHANGES_SINCE_REVIEW_TEXT) body = 'No other pull request file changed since the previous review.';
        const scope = notIsolated.length > 0 ? 'the pull request\'s other files' : 'the pull request\'s files';
        return `\n**Changes since the previous review (head ${shortSha(input.changesSinceReviewHead)}):**\n`
            + `These are the complete changes to ${scope} since the previous review, so review them first; the full PR diff below may be shortened to fit the review budget.`
            + `${notIsolated.length > 0 ? notIsolatedSentence(notIsolated) : ''}\n\n`
            + `${body}\n`;
    }
    if (input.changesSinceReviewUnavailableHead) {
        return `\n**Note:** The changes since the previous review (head ${shortSha(input.changesSinceReviewUnavailableHead)}) could not be isolated, because that head is no longer part of this pull request's history or the comparison failed; review the full diff below.\n`;
    }
    return '';
}

/** The prompt options and budget input of the section; empty without an earlier review at another head. */
export function changesSinceReviewPromptInputs(changes: ChangesSinceLastReview | null | undefined): {
    options: { changesSinceReviewHead?: string; changesSinceReviewNotIsolatedFiles?: readonly string[]; changesSinceReviewUnavailableHead?: string };
    budget: { changesSinceReview?: { preparedDiff: PreparedPRDiff; fullyShownFiles: ReadonlySet<string> } };
} {
    if (!changes) return { options: {}, budget: {} };
    if (changes.status === 'unavailable') return { options: { changesSinceReviewUnavailableHead: changes.previousHeadSha }, budget: {} };
    return {
        options: {
            changesSinceReviewHead: changes.previousHeadSha,
            ...(changes.notIsolatedFiles.length > 0 ? { changesSinceReviewNotIsolatedFiles: changes.notIsolatedFiles } : {}),
        },
        budget: { changesSinceReview: { preparedDiff: changes.preparedDiff, fullyShownFiles: changes.fullyShownFiles } },
    };
}
