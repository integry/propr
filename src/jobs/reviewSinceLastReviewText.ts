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
    }
    | { status: 'unavailable'; previousHeadSha: string; reason: string };

/** Rendered in place of the section body once the review budget emptied it. */
export const CHANGES_SINCE_REVIEW_TRUNCATION_MARKER = '[Changes since the previous review omitted to fit the PR review context budget.]';

/** Body when the head moved but none of the pull request's files changed (for example, only the base branch was merged). */
export const NO_CHANGES_SINCE_REVIEW_TEXT = 'None of the pull request\'s files changed since the previous review.';

export interface ChangesSinceReviewSectionInput {
    /** Head SHA of the previous review when its changes were isolated. */
    changesSinceReviewHead?: string;
    /** Diff of the pull request files changed since that head; possibly trimmed. */
    changesSinceReview?: string;
    /** Head SHA of the previous review when the changes since it could not be isolated. */
    changesSinceReviewUnavailableHead?: string;
}

const shortSha = (sha: string): string => `\`${sha.slice(0, 12)}\``;

/** The section, the one-sentence notice when the changes could not be isolated, or nothing. */
export function buildChangesSinceReviewSection(input: ChangesSinceReviewSectionInput): string {
    if (input.changesSinceReviewHead) {
        const body = input.changesSinceReview || CHANGES_SINCE_REVIEW_TRUNCATION_MARKER;
        return `\n**Changes since the previous review (head ${shortSha(input.changesSinceReviewHead)}):**\n`
            + 'These are the complete changes to the pull request\'s files since the previous review, so review them first; the full PR diff below may be shortened to fit the review budget.\n\n'
            + `${body}\n`;
    }
    if (input.changesSinceReviewUnavailableHead) {
        return `\n**Note:** The changes since the previous review (head ${shortSha(input.changesSinceReviewUnavailableHead)}) could not be isolated, because that head is no longer part of this pull request's history or the comparison failed; review the full diff below.\n`;
    }
    return '';
}

/** The prompt options and budget input of the section; empty without an earlier review at another head. */
export function changesSinceReviewPromptInputs(changes: ChangesSinceLastReview | null | undefined): {
    options: { changesSinceReviewHead?: string; changesSinceReviewUnavailableHead?: string };
    budget: { changesSinceReview?: { preparedDiff: PreparedPRDiff; fullyShownFiles: ReadonlySet<string> } };
} {
    if (!changes) return { options: {}, budget: {} };
    if (changes.status === 'unavailable') return { options: { changesSinceReviewUnavailableHead: changes.previousHeadSha }, budget: {} };
    return {
        options: { changesSinceReviewHead: changes.previousHeadSha },
        budget: { changesSinceReview: { preparedDiff: changes.preparedDiff, fullyShownFiles: changes.fullyShownFiles } },
    };
}
