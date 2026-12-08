/**
 * Prefix trimming for the text sections of a review prompt (everything that is
 * not trimmed by whole diff files, see `reviewDiffSelection.ts`).
 */

import { PR_DIFF_TRUNCATION_MARKER } from './reviewDiffSelection.js';
import type { ReviewTokenEstimator } from './reviewTokenEstimator.js';

const TRUNCATION_MARKER = '\n\n[Context truncated to fit the PR review context budget.]';
const EPIC_SCOPE_ISSUES_TRUNCATION_MARKER = '\n\n[Further plan issues omitted to fit the PR review context budget; the scope rules above still apply to them.]';

/** Longest chunk-aligned prefix of a text section that fits, with a truncation marker. */
function trimTextSection(key: string, current: string, allowance: number, estimator: ReviewTokenEstimator): string {
    const marker = key === 'prDiff' ? PR_DIFF_TRUNCATION_MARKER : key === 'epicScopeIssues' ? EPIC_SCOPE_ISSUES_TRUNCATION_MARKER : TRUNCATION_MARKER;
    const prefixLength = allowance > 0 ? estimator.fitPrefixLength(current, allowance - estimator.estimate(marker)) : 0;
    if (prefixLength > 0) return `${current.slice(0, prefixLength)}${marker}`;
    return key === 'prDiff' ? PR_DIFF_TRUNCATION_MARKER : '';
}

/**
 * A text section trimmed to `allowance`. When a compact form is supplied (an
 * epic scope's issue lists), the section shrinks to it before anything is cut.
 */
export function trimReviewTextSection(
    key: string,
    { current, compact }: { current: string; compact?: string },
    allowance: number,
    estimator: ReviewTokenEstimator,
): string {
    if (compact) {
        // Titles go first: the issue numbers alone keep every list whole, and only
        // when even those do not fit are the remaining entries omitted with a notice.
        return estimator.estimate(compact) <= allowance ? compact : trimTextSection(key, compact, allowance, estimator);
    }
    return trimTextSection(key, current, allowance, estimator);
}
