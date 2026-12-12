import { normalizeEpicSubPrCoverage, normalizeLegacyReviewMaxContextTokens, normalizeReviewContextBudgetPercent,
  normalizeReviewRepositoryAccess, type ReviewRepositoryAccessMode } from '@propr/shared';
import { ConfigRouteError } from './configHelpers.js';

/**
 * Review context budget fields for the settings response. A missing or legacy
 * `0` percentage reads as automatic (100%); a retained legacy absolute cap is
 * returned unchanged so clients can explain it (the lower of the two applies).
 */
export function reviewContextBudgetSettingsResponse(settings: Record<string, unknown>): {
  pr_review_max_context_tokens: number;
  pr_review_context_budget_percent: number;
  epic_review_sub_pr_coverage: 'on' | 'off';
  pr_review_repository_access: ReviewRepositoryAccessMode;
} {
  return {
    pr_review_max_context_tokens: normalizeLegacyReviewMaxContextTokens(settings.pr_review_max_context_tokens),
    pr_review_context_budget_percent: normalizeReviewContextBudgetPercent(settings.pr_review_context_budget_percent),
    // Missing or unreadable reads as `off`: one prompt, no repository checkout.
    epic_review_sub_pr_coverage: normalizeEpicSubPrCoverage(settings.epic_review_sub_pr_coverage),
    pr_review_repository_access: normalizeReviewRepositoryAccess(settings.pr_review_repository_access),
  };
}

export function validateEpicCoverageSetting(settings: Record<string, unknown>): void {
  if ('epic_review_sub_pr_coverage' in settings && settings.epic_review_sub_pr_coverage !== 'on' && settings.epic_review_sub_pr_coverage !== 'off') {
    throw new ConfigRouteError(400, { error: 'epic_review_sub_pr_coverage must be on or off' });
  }
}
