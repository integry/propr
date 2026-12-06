/**
 * Recognizing ProPR's own `ProPR review` status (see @propr/shared
 * proprReviewCheck for why it is never CI). Check runs and status contexts are
 * recognized by name and external id; check suites by the App that created
 * them.
 */
export {
    PROPR_REVIEW_CHECK_NAME,
    PROPR_REVIEW_EXTERNAL_ID_PREFIX,
    combinedStatusState,
    isProprReviewCheckName,
    isProprReviewCheckRun,
    isProprReviewStatusContext,
    withoutProprReviewCheckRuns,
    withoutProprReviewCheckRunListing,
    withoutProprReviewStatuses,
    type ProprReviewCheckRunLike,
} from '@propr/shared';

let knownAppIds = new Set<number>();
const configuredAppId = (): number | null => {
    const value = Number(process.env.GH_APP_ID);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
};

/**
 * Record the App that created a ProPR review check run (read from GitHub's
 * create response), so check suites of that App are recognized in relay mode
 * too, where GH_APP_ID is not set.
 */
export function rememberProprReviewApp(appId: unknown): void {
    if (typeof appId === 'number' && Number.isSafeInteger(appId) && appId > 0) knownAppIds.add(appId);
}

/** Test seam: forget the remembered Apps. */
export function resetProprReviewAppsForTesting(): void {
    knownAppIds = new Set();
}

/** Whether `app` is the GitHub App ProPR runs as. Unknown Apps are never ProPR's. */
export function isProprApp(app: { id?: number | null } | null | undefined): boolean {
    const id = app?.id;
    if (typeof id !== 'number') return false;
    return id === configuredAppId() || knownAppIds.has(id);
}
