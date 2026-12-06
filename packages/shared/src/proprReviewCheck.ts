/**
 * ProPR publishes its review result on the reviewed head as a check run (or,
 * when the App may not create one, a commit status) named `ProPR review`. It is
 * information for people and for GitHub features, never CI for ProPR itself:
 * every reader that turns check runs or statuses into a CI verdict, a failed-CI
 * follow-up, an Ultrafix wait or an auto-merge decision drops it first. A
 * failing ProPR status that ProPR treated as CI would start fix runs against
 * its own review.
 *
 * These pure predicates recognize the status by its name (check run or status
 * context) and by the `external_id` ProPR gives its check runs; the App-based
 * recognition of check suites lives in @propr/core (webhook/proprReviewCheck).
 */

export const PROPR_REVIEW_CHECK_NAME = 'ProPR review';
/** `external_id` prefix of the check runs ProPR creates. */
export const PROPR_REVIEW_EXTERNAL_ID_PREFIX = 'propr-review';

const normalizedName = PROPR_REVIEW_CHECK_NAME.toLowerCase();

/** Whether a check run name or status context names ProPR's own review status. */
export function isProprReviewCheckName(name: string | null | undefined): boolean {
    return typeof name === 'string' && name.trim().toLowerCase() === normalizedName;
}

export interface ProprReviewCheckRunLike {
    name?: string | null;
    external_id?: string | null;
}

/** Whether a check run is ProPR's own review status, by name or by its external id. */
export function isProprReviewCheckRun(run: ProprReviewCheckRunLike | null | undefined): boolean {
    if (!run) return false;
    if (isProprReviewCheckName(run.name)) return true;
    return typeof run.external_id === 'string' && run.external_id.startsWith(PROPR_REVIEW_EXTERNAL_ID_PREFIX);
}

/** Whether a legacy commit status context is ProPR's own review status. */
export function isProprReviewStatusContext(status: { context?: string | null } | null | undefined): boolean {
    return isProprReviewCheckName(status?.context);
}

/** Check runs without ProPR's own review status. */
export function withoutProprReviewCheckRuns<T extends ProprReviewCheckRunLike>(runs: readonly T[]): T[] {
    return runs.filter(run => !isProprReviewCheckRun(run));
}

/** A check run listing without ProPR's own review status; the total drops by the runs removed. */
export function withoutProprReviewCheckRunListing<T extends ProprReviewCheckRunLike>(
    read: { runs: readonly T[]; total: number },
): { runs: T[]; total: number } {
    const runs = withoutProprReviewCheckRuns(read.runs);
    return { runs, total: Math.max(0, read.total - (read.runs.length - runs.length)) };
}

const FAILED_STATES = new Set(['failure', 'error']);

/**
 * The combined state GitHub would report for `contexts`: failure when any
 * failed or errored, pending when any is pending, otherwise success.
 */
export function combinedStatusState(contexts: ReadonlyArray<{ state?: string | null }>): string {
    if (contexts.some(status => FAILED_STATES.has(status.state ?? ''))) return 'failure';
    if (contexts.some(status => status.state === 'pending')) return 'pending';
    return 'success';
}

/**
 * Legacy commit statuses without ProPR's own review status: the listed
 * contexts, the total count and the combined state. When every context was
 * listed, the combined state is recomputed from the rest; when some were not,
 * GitHub's combined state is kept, since an unlisted context may explain it.
 */
export function withoutProprReviewStatuses<T extends { context?: string | null; state?: string | null }>(
    read: { state: string; statuses: readonly T[]; total: number },
): { state: string; statuses: T[]; total: number; removed: number } {
    const statuses = read.statuses.filter(status => !isProprReviewStatusContext(status));
    const removed = read.statuses.length - statuses.length;
    if (removed === 0) return { ...read, statuses: [...read.statuses], removed: 0 };
    const total = Math.max(0, read.total - removed);
    const listedAll = read.statuses.length >= read.total;
    const state = listedAll ? combinedStatusState(statuses) : read.state;
    return { state, statuses, total, removed };
}
