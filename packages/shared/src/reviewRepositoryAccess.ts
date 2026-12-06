// Optional read-only repository access for PR reviewers
// (`pr_review_repository_access`), shared by the worker, API validation, CLI,
// MCP and Settings UI.

/**
 * - `off`: the reviewer gets one prompt and no repository (the default).
 * - `partial`: a read-only checkout of the reviewed head only when the review
 *   would otherwise be partial (a changed file was omitted from the supplied diff).
 * - `always`: a read-only checkout for every review.
 */
export const REVIEW_REPOSITORY_ACCESS_MODES = ['off', 'partial', 'always'] as const;
export type ReviewRepositoryAccessMode = typeof REVIEW_REPOSITORY_ACCESS_MODES[number];
export const DEFAULT_REVIEW_REPOSITORY_ACCESS: ReviewRepositoryAccessMode = 'off';

export function isValidReviewRepositoryAccess(value: unknown): value is ReviewRepositoryAccessMode {
  return typeof value === 'string' && (REVIEW_REPOSITORY_ACCESS_MODES as readonly string[]).includes(value);
}

/** Missing and unreadable values mean `off`. */
export function normalizeReviewRepositoryAccess(value: unknown): ReviewRepositoryAccessMode {
  return isValidReviewRepositoryAccess(value) ? value : DEFAULT_REVIEW_REPOSITORY_ACCESS;
}
