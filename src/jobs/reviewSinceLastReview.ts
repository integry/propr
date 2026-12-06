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
 * The comparison of the two heads also carries any base branch merged in
 * between. Files that merge changed are recognised by comparing the merge base
 * of each head with the base branch: when it moved, a pull request file the
 * base branch also changed in that range cannot be split into the author's
 * change and the merged one, so it is named instead of shown.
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
    /** Base branch SHA of the reviewed snapshot; locates the base merged into each head. */
    baseSha: string | null | undefined;
    /** The pull request's own files at that head (from `fetchPRFiles`). */
    prFiles: readonly PRFile[];
    /** In-memory diff size guard shared with the full diff. */
    ioGuardMaxChars: number;
    logger: Pick<Logger, 'info' | 'warn' | 'debug'>;
    /** Head of the newest earlier review; defaults to `findPreviousReview` on the database. Test hook. */
    readPreviousHeadSha?: () => Promise<string | null>;
}

interface CompareFile extends PRFile { previous_filename?: string }
interface CompareResponse { status?: string; files?: CompareFile[]; merge_base_commit?: { sha?: string } }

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
    const data = await requestComparison(github, repo, previous, head);
    if (data.status === 'identical') return null;
    // A force push or rebase leaves the previous head off the current history.
    if (data.status !== 'ahead') throw new NotIsolatedError(`the previous review head is not an ancestor of the current head (${data.status ?? 'unknown'})`);
    return completeFileList(data, 'the comparison');
}

async function requestComparison(
    github: SinceReviewGitHub, repo: { owner: string; repo: string }, previous: string, head: string,
): Promise<CompareResponse> {
    let data: CompareResponse;
    try {
        // The file list comes with the first page only and covers the whole comparison;
        // one commit per page keeps the commit list of a long range out of the response.
        ({ data } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
            ...repo, basehead: `${previous}...${head}`, per_page: 1, page: 1,
        }) as { data: CompareResponse });
    } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 422) throw new NotIsolatedError(`${previous.slice(0, 12)}...${head.slice(0, 12)} is no longer reachable (${status})`);
        throw error;
    }
    return data;
}

function completeFileList(data: CompareResponse, what: string): CompareFile[] {
    if (!Array.isArray(data.files)) throw new NotIsolatedError(`${what} has no file list`);
    if (data.files.length >= SINCE_REVIEW_COMPARE_FILES_MAX) {
        throw new NotIsolatedError(`${what} changes at least ${SINCE_REVIEW_COMPARE_FILES_MAX} files, more than GitHub lists`);
    }
    return data.files;
}

async function mergeBaseWith(
    github: SinceReviewGitHub, repo: { owner: string; repo: string }, baseSha: string, head: string,
): Promise<string> {
    const sha = (await requestComparison(github, repo, baseSha, head)).merge_base_commit?.sha;
    if (!sha) throw new NotIsolatedError(`the merge base of ${head.slice(0, 12)} with the base branch is unknown`);
    return sha;
}

/**
 * Files the base branch changed between the base merged into the previous head
 * and the one merged into the current head; empty when no base was merged in
 * between. Throws `NotIsolatedError` when that cannot be established.
 */
async function loadMergedBaseFiles(
    github: SinceReviewGitHub, repo: { owner: string; repo: string }, baseSha: string | null | undefined, heads: { previous: string; head: string },
): Promise<Set<string>> {
    const { previous, head } = heads;
    if (!baseSha) throw new NotIsolatedError('the base branch head is unknown, so a merged base branch cannot be told apart');
    const [previousBase, currentBase] = await Promise.all([
        mergeBaseWith(github, repo, baseSha, previous), mergeBaseWith(github, repo, baseSha, head),
    ]);
    if (previousBase === currentBase) return new Set();
    const data = await requestComparison(github, repo, previousBase, currentBase);
    // A retargeted or rewritten base branch leaves no linear range of merged base changes.
    if (data.status !== 'ahead') throw new NotIsolatedError(`the base merged since the previous review does not follow the one before (${data.status ?? 'unknown'})`);
    const files = completeFileList(data, 'the merged base branch range');
    return new Set(files.flatMap(file => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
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
    const repo = { owner: params.repoOwner, repo: params.repoName };
    const prFilesByName = new Map(params.prFiles.map(file => [file.filename, file]));
    let compared: CompareFile[] | null;
    let ownFiles: CompareFile[] = [];
    let notIsolatedFiles: string[] = [];
    try {
        compared = await loadComparison(github, repo, previousHeadSha, headSha);
        // Only the pull request's own files: a file that changed only by merging the base branch is not the author's change.
        ownFiles = compared?.filter(file => prFilesByName.has(file.filename)) ?? [];
        if (ownFiles.length > 0) {
            // A pull request file the merged base branch also changed mixes both changes in the comparison.
            const mergedBaseFiles = await loadMergedBaseFiles(github, repo, params.baseSha, { previous: previousHeadSha, head: headSha });
            const mixed = (file: CompareFile) => mergedBaseFiles.has(file.filename) || (!!file.previous_filename && mergedBaseFiles.has(file.previous_filename));
            notIsolatedFiles = ownFiles.filter(mixed).map(file => file.filename);
            ownFiles = ownFiles.filter(file => !mixed(file));
        }
    } catch (error) {
        const reason = error instanceof NotIsolatedError ? error.message : `the comparison failed: ${(error as Error).message}`;
        logger.warn({ pullRequestNumber, previousHeadSha, headSha, reason }, 'Could not isolate the changes since the previous review');
        return { status: 'unavailable', previousHeadSha, reason };
    }
    if (!compared) return null;
    const files = ownFiles.map(({ filename, status, additions, deletions, patch }) => ({ filename, status, additions, deletions, patch }));
    const preparedDiff = preparePRDiff(files, params.ioGuardMaxChars);
    const prepared = new Set(preparedDiff.files.map(file => file.filename));
    // The section shows a file's whole change when its patch since the previous review is the pull request's patch.
    const fullyShownFiles = new Set(files.filter(file => prepared.has(file.filename) && file.patch && file.patch === prFilesByName.get(file.filename)?.patch)
        .map(file => file.filename));
    logger.info({
        pullRequestNumber, previousHeadSha, headSha, comparedFileCount: compared.length, sinceReviewFileCount: files.length, fullyShownFileCount: fullyShownFiles.size,
        notIsolatedFileCount: notIsolatedFiles.length,
    }, 'Isolated the changes since the previous review');
    return { status: 'changes', previousHeadSha, preparedDiff, fullyShownFiles, notIsolatedFiles };
}
