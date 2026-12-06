/**
 * Changes since the previous review of a pull request.
 *
 * A re-review receives the full base-to-head diff cut to its budget, so on a
 * large pull request the files a fix just changed can be left out. This module
 * compares the head of the previous review (`review_scores.head_sha`, see
 * `findPreviousReview`) with the current head and keeps the pull request's own
 * files, so the reviewer gets those changes as a separate prompt section that
 * outlasts the full diff under budget trimming (see `reviewPromptBuilder.ts`).
 *
 * Nothing here may fail a review: every read that fails leaves the section out,
 * and a comparison that cannot be isolated becomes a one-sentence notice.
 */

import type { Logger } from 'pino';
import { preparePRDiff, type PRFile } from './prDiffFormatting.js';
import type { ChangesSinceLastReview } from './reviewSinceLastReviewText.js';

export type { ChangesSinceLastReview } from './reviewSinceLastReviewText.js';

/** The comparison endpoint lists at most this many files; a list that reaches it may be incomplete. */
export const SINCE_REVIEW_COMPARE_FILES_MAX = 300;

/** The GitHub call the loader makes; the authenticated Octokit satisfies it. */
export interface SinceReviewGitHub {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
}

export interface LoadChangesSinceLastReviewParams {
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    /** Head SHA of the reviewed snapshot. */
    headSha: string | null | undefined;
    /** The pull request's own files at that head (from `fetchPRFiles`). */
    prFiles: readonly PRFile[];
    /** In-memory diff size guard shared with the full diff. */
    ioGuardMaxChars: number;
    logger: Pick<Logger, 'info' | 'warn' | 'debug'>;
    /** Head of the newest earlier review; defaults to `findPreviousReview` on the database. Test hook. */
    readPreviousHeadSha?: () => Promise<string | null>;
}

interface CompareFile extends PRFile { previous_filename?: string }
interface CompareResponse { status?: string; files?: CompareFile[] }

class NotIsolatedError extends Error {}

async function readPreviousHeadSha(params: LoadChangesSinceLastReviewParams): Promise<string | null> {
    try {
        if (params.readPreviousHeadSha) return await params.readPreviousHeadSha();
        // Loaded on use, so modules that only build prompts never open the database.
        const { db, findPreviousReview } = await import('@propr/core');
        const previous = await findPreviousReview(db, `${params.repoOwner}/${params.repoName}`, params.pullRequestNumber);
        return previous?.headSha ?? null;
    } catch (error) {
        // Without a readable earlier review the prompt stays as it was before this section existed.
        params.logger.warn({ pullRequestNumber: params.pullRequestNumber, error: (error as Error).message },
            'Could not read the previous review head; reviewing without the changes since it');
        return null;
    }
}

/**
 * Files changed between two commits, when `previous` is an ancestor of `head`.
 * Returns null when the two commits have identical trees.
 */
async function loadComparison(
    github: SinceReviewGitHub, repo: { owner: string; repo: string }, previous: string, head: string,
): Promise<CompareFile[] | null> {
    let data: CompareResponse;
    try {
        // The file list comes with the first page only and covers the whole comparison;
        // one commit per page keeps the commit list of a long range out of the response.
        ({ data } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
            ...repo, basehead: `${previous}...${head}`, per_page: 1, page: 1,
        }) as { data: CompareResponse });
    } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 422) throw new NotIsolatedError(`the previous review head is no longer reachable (${status})`);
        throw error;
    }
    if (data.status === 'identical') return null;
    // A force push or rebase leaves the previous head off the current history.
    if (data.status !== 'ahead') throw new NotIsolatedError(`the previous review head is not an ancestor of the current head (${data.status ?? 'unknown'})`);
    if (!Array.isArray(data.files)) throw new NotIsolatedError('the comparison has no file list');
    if (data.files.length >= SINCE_REVIEW_COMPARE_FILES_MAX) {
        throw new NotIsolatedError(`the comparison changes at least ${SINCE_REVIEW_COMPARE_FILES_MAX} files, more than GitHub lists`);
    }
    return data.files;
}

/**
 * The changes since the previous review, or null when there is no earlier
 * review, it reviewed the current head, or nothing changed since it. Never throws.
 */
export async function loadChangesSinceLastReview(
    github: SinceReviewGitHub, params: LoadChangesSinceLastReviewParams,
): Promise<ChangesSinceLastReview | null> {
    const { headSha, pullRequestNumber, logger } = params;
    if (!headSha) return null;
    const previousHeadSha = await readPreviousHeadSha(params);
    if (!previousHeadSha || previousHeadSha === headSha) return null;
    let compared: CompareFile[] | null;
    try {
        compared = await loadComparison(github, { owner: params.repoOwner, repo: params.repoName }, previousHeadSha, headSha);
    } catch (error) {
        const reason = error instanceof NotIsolatedError ? error.message : `the comparison failed: ${(error as Error).message}`;
        logger.warn({ pullRequestNumber, previousHeadSha, headSha, reason }, 'Could not isolate the changes since the previous review');
        return { status: 'unavailable', previousHeadSha, reason };
    }
    if (!compared) return null;
    // Only the pull request's own files: a file that changed only by merging the base branch is not the author's change.
    const prFilesByName = new Map(params.prFiles.map(file => [file.filename, file]));
    const files = compared.filter(file => prFilesByName.has(file.filename))
        .map(({ filename, status, additions, deletions, patch }) => ({ filename, status, additions, deletions, patch }));
    const preparedDiff = preparePRDiff(files, params.ioGuardMaxChars);
    const prepared = new Set(preparedDiff.files.map(file => file.filename));
    // The section shows a file's whole change when its patch since the previous review is the pull request's patch.
    const fullyShownFiles = new Set(files.filter(file => prepared.has(file.filename) && file.patch && file.patch === prFilesByName.get(file.filename)?.patch)
        .map(file => file.filename));
    logger.info({
        pullRequestNumber, previousHeadSha, headSha, comparedFileCount: compared.length, sinceReviewFileCount: files.length, fullyShownFileCount: fullyShownFiles.size,
    }, 'Isolated the changes since the previous review');
    return { status: 'changes', previousHeadSha, preparedDiff, fullyShownFiles };
}
