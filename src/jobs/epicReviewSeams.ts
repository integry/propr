/**
 * Where an epic pull request's integration problems are likely to live:
 * seam files, changed by the pull requests of two or more merged plan issues,
 * and unreviewed commits, on the epic branch but part of no merged issue pull
 * request (direct commits, conflict resolutions, base-branch updates).
 *
 * The classification and rendering are pure; `collectEpicSeams` is the thin
 * GitHub loader around them and never throws into the review job.
 */

import type { Logger } from 'pino';
import type { EpicReviewContext } from '@propr/core';
import { collapseAndTruncate, mapWithConcurrency } from './epicReviewText.js';

/** At most this many seam files and unreviewed commits are listed; the rest are counted. */
export const EPIC_SEAM_FILES_MAX = 100;
export const EPIC_UNREVIEWED_COMMITS_MAX = 30;
/** Files listed per unreviewed commit. */
export const EPIC_UNREVIEWED_COMMIT_FILES_MAX = 20;
const SUBJECT_MAX_CHARS = 120;
const GITHUB_CONCURRENCY = 4;
/** GitHub's pull request commits endpoint returns at most this many commits, however it is paginated. */
export const PULL_COMMITS_ENDPOINT_MAX = 250;
const COMPARE_PAGE_SIZE = 100;
const COMMIT_FILES_PAGE_SIZE = 100;
/** GitHub's single-commit endpoint lists at most this many files, however it is paginated. */
export const COMMIT_FILES_ENDPOINT_MAX = 3000;
/** GitHub's comparison endpoint lists at most this many files. */
export const COMPARE_FILES_ENDPOINT_MAX = 300;

/** A merged plan issue's pull request, as read from GitHub. */
export interface EpicIssuePull {
    issueNumber: number;
    prNumber: number;
    /** Files the pull request changed (for a rename, both its old and its new path). */
    files: readonly string[];
    /** Files the pull request renamed, old path to new path. */
    renames?: readonly EpicFileRename[];
    /** The merge, squash or last rebased commit the pull request left on the epic branch. */
    mergeCommitSha: string | null;
    /**
     * The pull request's own commits: on the epic branch under their own SHAs when it was merged with a merge
     * commit, rewritten (same author, author date and message, new SHA) when it was rebase-merged.
     */
    commits: readonly EpicPullCommit[];
}

/** A file an issue pull request renamed. */
export interface EpicFileRename {
    from: string;
    to: string;
}

/** One of a merged issue pull request's own commits. */
export interface EpicPullCommit {
    sha: string;
    message?: string;
    /** Author email (or name) and author date, which a rebase keeps; null when GitHub gave no author or no date. */
    author?: string | null;
}

/** One commit of the epic pull request. */
export interface EpicBranchCommit {
    sha: string;
    message: string;
    parentCount: number;
    /** Parent SHAs, first parent first; omitted when GitHub gave none. */
    parents?: readonly string[];
    /** As `EpicPullCommit.author`. */
    author?: string | null;
}

/** A commit's author identity as a rebase preserves it, or null when it cannot be established. */
export function commitAuthorKey(author: { name?: string | null; email?: string | null; date?: string | null } | null | undefined): string | null {
    const who = author?.email || author?.name;
    return who && author?.date ? `${who}\u0000${author.date}` : null;
}

function normalizeMessage(message: string | undefined): string {
    return (message ?? '').split('\n').map(line => line.trimEnd()).join('\n').trim();
}

export interface EpicSeamFile {
    path: string;
    /** Issue numbers whose pull requests changed the file, ascending. */
    issues: number[];
}

export interface EpicUnreviewedCommit {
    sha: string;
    subject: string;
    /**
     * A merge commit (a base-branch update or a conflict resolution): only the files it
     * resolved, differing from every parent, are attributed to it, not the merged branch's diff.
     */
    merge: boolean;
    /** Parent SHAs of a merge commit, when known. */
    parents?: readonly string[];
}

export interface EpicUnreviewedCommitWithFiles extends EpicUnreviewedCommit {
    /**
     * Changed files of an ordinary commit. For a merge commit, the epic diff's files whose merged
     * contents differ from every parent (its resolutions); null when they could not be determined.
     */
    files: readonly string[] | null;
}

/**
 * Changed files of the epic PR touched by two or more merged issue pull requests, most issues first.
 * A file one issue edited and another renamed is reported under the name the epic diff gives it:
 * each touch is carried forward along the issues' renames to a path of the epic diff before the
 * touches are compared, so an edit made under an earlier name still counts.
 */
export function findEpicSeamFiles(changedFiles: readonly string[], issuePulls: readonly EpicIssuePull[]): EpicSeamFile[] {
    const changed = new Set(changedFiles);
    const renamedTo = new Map<string, string>();
    for (const pull of issuePulls) {
        for (const rename of pull.renames ?? []) if (rename.from !== rename.to) renamedTo.set(rename.from, rename.to);
    }
    /** The epic diff path a touched path ended up as; null when it left the epic diff. */
    const finalPath = (path: string): string | null => {
        const seen = new Set<string>();
        let current = path;
        while (!changed.has(current)) {
            const next = renamedTo.get(current);
            if (next === undefined || seen.has(current)) return null;
            seen.add(current);
            current = next;
        }
        return current;
    };
    const touchedBy = new Map<string, Set<number>>();
    for (const pull of issuePulls) {
        for (const touched of pull.files) {
            const path = finalPath(touched);
            if (path === null) continue;
            const issues = touchedBy.get(path) ?? new Set<number>();
            issues.add(pull.issueNumber);
            touchedBy.set(path, issues);
        }
    }
    return [...touchedBy]
        .filter(([, issues]) => issues.size >= 2)
        .map(([path, issues]) => ({ path, issues: [...issues].sort((a, b) => a - b) }))
        .sort((a, b) => b.issues.length - a.issues.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function commitSubject(message: string): string {
    return collapseAndTruncate(message.split('\n', 1)[0] ?? '', SUBJECT_MAX_CHARS);
}

/** Whether an epic branch commit has an issue pull request commit's author, author date and message. */
function sameContent(commit: EpicBranchCommit, own: EpicPullCommit): boolean {
    return !!own.author && commit.author === own.author && normalizeMessage(commit.message) === normalizeMessage(own.message);
}

/**
 * The epic branch commits a rebase merge left for an issue pull request: the
 * first-parent chain ending at its reported merge commit, one single-parent
 * commit per own commit, each with that own commit's author, author date and
 * message, in the same order. Null when the chain does not verify.
 */
function rebasedSequence(mergeCommit: EpicBranchCommit, own: readonly EpicPullCommit[], onBranch: ReadonlyMap<string, EpicBranchCommit>): string[] | null {
    const shas: string[] = [];
    let current: EpicBranchCommit | undefined = mergeCommit;
    for (let index = own.length - 1; index >= 0; index--) {
        if (!current || current.parentCount !== 1) return null;
        if (current.sha !== own[index].sha && !sameContent(current, own[index])) return null;
        shas.push(current.sha);
        if (index > 0) {
            const parent: string | undefined = current.parents?.[0];
            current = parent ? onBranch.get(parent) : undefined;
        }
    }
    return shas;
}

/**
 * Epic PR commits that belong to no merged issue pull request, in branch order.
 * An issue pull request's merge or squash commit and its own commits (exact
 * SHAs) are reviewed by that issue's review. A rebase merge rewrites the own
 * commits, so their copies are attributed too, but only along a verified rebase
 * sequence: the first-parent chain ending at the reported merge commit, one
 * commit per own commit with its author, author date and message, in order. A
 * pull request is taken as rebase-merged only when its merge commit is such a
 * copy of its last own commit; a squash (whose message GitHub rewrites) or a
 * merge commit attributes nothing beyond its own SHAs, so a direct cherry-pick
 * of an issue commit, even one made before the squash, stays unreviewed.
 *
 * Returns null when an issue pull request was rebase-merged but the chain
 * behind its merge commit does not verify: its copies cannot be told apart
 * from unreviewed commits, so no classification is given.
 */
export function findUnreviewedEpicCommits(commits: readonly EpicBranchCommit[], issuePulls: readonly EpicIssuePull[]): EpicUnreviewedCommit[] | null {
    const onBranch = new Map(commits.map(commit => [commit.sha, commit]));
    const reviewed = new Set<string>();
    for (const pull of issuePulls) {
        if (pull.mergeCommitSha) reviewed.add(pull.mergeCommitSha);
        for (const own of pull.commits) reviewed.add(own.sha);
        const mergeCommit = pull.mergeCommitSha ? onBranch.get(pull.mergeCommitSha) : undefined;
        const last = pull.commits.at(-1);
        const rebased = !!mergeCommit && !!last && !pull.commits.some(own => own.sha === mergeCommit.sha) && sameContent(mergeCommit, last);
        if (!rebased) continue;
        const sequence = rebasedSequence(mergeCommit, pull.commits, onBranch);
        if (!sequence) return null;
        for (const sha of sequence) reviewed.add(sha);
    }
    return commits
        .filter(commit => !reviewed.has(commit.sha))
        .map(commit => ({
            sha: commit.sha, subject: commitSubject(commit.message), merge: commit.parentCount > 1,
            ...(commit.parentCount > 1 && commit.parents && { parents: commit.parents }),
        }));
}

export interface EpicSeamReport {
    seamFiles: readonly EpicSeamFile[];
    /** Every unreviewed commit found, with its files; only the first `EPIC_UNREVIEWED_COMMITS_MAX` are rendered. */
    unreviewedCommits: readonly EpicUnreviewedCommitWithFiles[];
}

/**
 * Changed files the diff budget keeps first within their risk tier: every seam
 * file, every file of every unreviewed commit and every file a merge commit
 * resolved. The display caps apply only to the rendered lists.
 */
export function epicPriorityFiles(report: EpicSeamReport, changedFiles: readonly string[]): Set<string> {
    const changed = new Set(changedFiles);
    const priority = new Set<string>();
    // Every known seam is kept first; only the rendered list is capped.
    for (const seam of report.seamFiles) priority.add(seam.path);
    for (const commit of report.unreviewedCommits) {
        for (const path of commit.files ?? []) if (changed.has(path)) priority.add(path);
    }
    return priority;
}

function moreLine(count: number, noun: string): string[] {
    return count > 0 ? [`- …and ${count} more ${noun}`] : [];
}

/** The seam files and unreviewed commits section text; empty when there are neither. */
export function formatEpicSeams(report: EpicSeamReport): string {
    const parts: string[] = [];
    if (report.seamFiles.length > 0) {
        const listed = report.seamFiles.slice(0, EPIC_SEAM_FILES_MAX);
        parts.push([
            `Seam files (changed by the pull requests of two or more merged issues; check that their changes fit together) — ${report.seamFiles.length}:`,
            ...listed.map(seam => `- ${seam.path} — ${seam.issues.map(issue => `#${issue}`).join(', ')}`),
            ...moreLine(report.seamFiles.length - listed.length, 'seam files'),
        ].join('\n'));
    }
    if (report.unreviewedCommits.length > 0) {
        const listed = report.unreviewedCommits.slice(0, EPIC_UNREVIEWED_COMMITS_MAX);
        const total = report.unreviewedCommits.length;
        parts.push([
            `Unreviewed commits (on the epic branch but part of no merged issue pull request, so no issue review covered them) — ${total}:`,
            ...listed.map(commit => {
                const head = `- ${commit.sha.slice(0, 12)} ${commit.subject || '(no subject)'}`;
                if (commit.files === null) return `${head} — merge commit; the files it resolved could not be determined`;
                if (commit.files.length === 0) return `${head} — ${commit.merge ? 'merge commit; it resolved no file of the epic diff' : 'no changed files'}`;
                const files = commit.files.slice(0, EPIC_UNREVIEWED_COMMIT_FILES_MAX);
                const more = commit.files.length - files.length;
                const label = commit.merge ? 'merge commit; resolved files (differ from every parent)' : 'files';
                return `${head} — ${label}: ${files.join(', ')}${more > 0 ? `, …and ${more} more` : ''}`;
            }),
            ...moreLine(total - listed.length, 'unreviewed commits'),
        ].join('\n'));
    }
    return parts.join('\n\n');
}

/** The GitHub calls the loader makes; the authenticated Octokit satisfies it. */
export interface EpicSeamsGitHub {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
    paginate(route: string, params: Record<string, unknown>): Promise<unknown[]>;
}

interface CachedIssuePull { files: string[]; renames: EpicFileRename[]; commits: EpicPullCommit[] }

/** Merged pull requests do not change, so their files and commits are kept per pull request and head SHA. */
const ISSUE_PULL_CACHE_MAX = 500;
const issuePullCache = new Map<string, CachedIssuePull>();
/** A commit's file list, and a comparison between two commits, never change, so they are kept per SHA. */
const COMMIT_FILES_CACHE_MAX = 2000;
const commitFilesCache = new Map<string, string[]>();

/** Test hook. */
export function clearEpicSeamsCache(): void {
    issuePullCache.clear();
    commitFilesCache.clear();
}

function setBounded<V>(cache: Map<string, V>, max: number, key: string, value: V): void {
    if (cache.size >= max) cache.delete(cache.keys().next().value!);
    cache.set(key, value);
}

/** A cached immutable file list, read once per key. */
async function cachedFiles(key: string, read: () => Promise<string[]>): Promise<string[]> {
    const cached = commitFilesCache.get(key);
    if (cached) return cached;
    const files = await read();
    setBounded(commitFilesCache, COMMIT_FILES_CACHE_MAX, key, files);
    return files;
}

interface PullData { merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null; base?: { sha?: string }; head?: { sha?: string } }
interface CommitData {
    sha: string;
    commit?: { message?: string; author?: { name?: string | null; email?: string | null; date?: string | null } | null };
    parents?: Array<{ sha?: string } | null | undefined>;
}

async function loadIssuePull(
    github: EpicSeamsGitHub, repo: { owner: string; repo: string }, issue: { issueNumber: number; prNumber: number },
): Promise<EpicIssuePull | null> {
    const { data } = await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...repo, pull_number: issue.prNumber });
    const pull = data as PullData;
    // The plan says merged; a pull request GitHub reports as not merged left nothing on the epic branch.
    if (!pull.merged && !pull.merged_at) return null;
    const key = `${repo.owner}/${repo.repo}#${issue.prNumber}@${pull.head?.sha ?? ''}`;
    let cached = issuePullCache.get(key);
    if (!cached) {
        const params = { ...repo, pull_number: issue.prNumber, per_page: 100 };
        const [files, commits] = await Promise.all([
            github.paginate('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', params),
            loadPullCommits(github, repo, issue.prNumber, pull),
        ]);
        const listed = files as Array<{ filename: string; previous_filename?: string }>;
        cached = {
            files: listed.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]),
            // Kept as pairs, so an earlier issue's edit of the old path is carried to the new one.
            renames: listed.flatMap(file => (file.previous_filename ? [{ from: file.previous_filename, to: file.filename }] : [])),
            commits: commits.map(commit => ({ sha: commit.sha, message: commit.commit?.message ?? '', author: commitAuthorKey(commit.commit?.author) })),
        };
        setBounded(issuePullCache, ISSUE_PULL_CACHE_MAX, key, cached);
    }
    return { ...issue, mergeCommitSha: pull.merge_commit_sha ?? null, files: cached.files, renames: cached.renames, commits: cached.commits };
}

interface CompareData { total_commits?: number; commits?: CommitData[] }

/**
 * Every commit of a pull request. The pull request commits endpoint stops at
 * 250, so a list that reaches that limit is read again by paging the base...head
 * comparison, which covers the same range in full. A traversal that does not
 * account for every commit throws, so `collectEpicSeams` falls back to no lists.
 */
async function loadPullCommits(
    github: EpicSeamsGitHub, repo: { owner: string; repo: string }, prNumber: number, knownPull?: PullData,
): Promise<CommitData[]> {
    const listed = await github.paginate('GET /repos/{owner}/{repo}/pulls/{pull_number}/commits', { ...repo, pull_number: prNumber, per_page: 100 }) as CommitData[];
    if (listed.length < PULL_COMMITS_ENDPOINT_MAX) return listed;
    const pull = knownPull ?? (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...repo, pull_number: prNumber })).data as PullData;
    const baseSha = pull.base?.sha;
    const headSha = pull.head?.sha;
    if (!baseSha || !headSha) throw new Error(`Pull request #${prNumber} has more than ${PULL_COMMITS_ENDPOINT_MAX} commits and no base or head SHA to compare`);
    const commits: CommitData[] = [];
    let total: number | undefined;
    for (let page = 1; ; page++) {
        const { data } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
            ...repo, basehead: `${baseSha}...${headSha}`, per_page: COMPARE_PAGE_SIZE, page,
        });
        const compare = data as CompareData;
        if (typeof compare.total_commits !== 'number') throw new Error('GitHub compare response has no total_commits');
        total ??= compare.total_commits;
        const pageCommits = compare.commits ?? [];
        commits.push(...pageCommits);
        if (commits.length >= total || pageCommits.length < COMPARE_PAGE_SIZE) break;
    }
    if (commits.length !== total) {
        throw new Error(`Read ${commits.length} of ${total} commits of pull request #${prNumber}`);
    }
    return commits;
}

/**
 * Every file a commit changed. The single-commit endpoint pages its file list,
 * so pages are read until one comes back short. GitHub lists no more than
 * `COMMIT_FILES_ENDPOINT_MAX` files, so a list that reaches it may be incomplete
 * and throws, and `collectEpicSeams` falls back to no lists.
 */
async function loadCommitFiles(github: EpicSeamsGitHub, repo: { owner: string; repo: string }, sha: string): Promise<string[]> {
    return cachedFiles(`${repo.owner}/${repo.repo}@${sha}`, async () => {
        const files: string[] = [];
        for (let page = 1; ; page++) {
            const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{ref}', { ...repo, ref: sha, per_page: COMMIT_FILES_PAGE_SIZE, page });
            const pageFiles = (data as { files?: Array<{ filename: string }> }).files ?? [];
            files.push(...pageFiles.map(file => file.filename));
            if (files.length >= COMMIT_FILES_ENDPOINT_MAX) {
                throw new Error(`Commit ${sha} changes at least ${COMMIT_FILES_ENDPOINT_MAX} files, more than GitHub lists`);
            }
            if (pageFiles.length < COMMIT_FILES_PAGE_SIZE) return [...new Set(files)];
        }
    });
}

/**
 * Files that differ between an ancestor commit and a later one. The comparison
 * endpoint lists at most `COMPARE_FILES_ENDPOINT_MAX` files, so a list that
 * reaches it may be incomplete and throws.
 */
async function loadComparisonFiles(github: EpicSeamsGitHub, repo: { owner: string; repo: string }, base: string, head: string): Promise<string[]> {
    return cachedFiles(`${repo.owner}/${repo.repo}@${base}...${head}`, async () => {
        const { data } = await github.request('GET /repos/{owner}/{repo}/compare/{basehead}', { ...repo, basehead: `${base}...${head}` });
        const files = (data as { files?: Array<{ filename: string }> }).files;
        if (!Array.isArray(files)) throw new Error(`GitHub comparison ${base}...${head} has no file list`);
        if (files.length >= COMPARE_FILES_ENDPOINT_MAX) {
            throw new Error(`Comparison ${base}...${head} changes at least ${COMPARE_FILES_ENDPOINT_MAX} files, more than GitHub lists`);
        }
        return [...new Set(files.map(file => file.filename))];
    });
}

/**
 * The epic diff's files a merge commit resolved: their merged contents differ
 * from every parent, so neither side's reviewed change accounts for them (a
 * conflict resolution, or both sides' edits combined). The first parent's side
 * is the commit's own diff; each other parent's is the comparison from that
 * parent to the merge. A file one side merely brought in matches that side and
 * is not attributed to the merge.
 */
async function loadMergeResolutionFiles(
    github: EpicSeamsGitHub, repo: { owner: string; repo: string }, merge: { sha: string; parents: readonly string[] }, changed: ReadonlySet<string>,
): Promise<string[]> {
    let candidates = [...changed];
    // The other parents' comparisons are usually small (the epic's side), so they narrow the candidates first.
    for (const parent of merge.parents.slice(1)) {
        const differs = new Set(await loadComparisonFiles(github, repo, parent, merge.sha));
        candidates = candidates.filter(path => differs.has(path));
        if (candidates.length === 0) return [];
    }
    const firstParentDiff = new Set(await loadCommitFiles(github, repo, merge.sha));
    return candidates.filter(path => firstParentDiff.has(path)).sort();
}

export interface EpicSeams {
    /** Section text for the review prompt; empty when there are no seam files or unreviewed commits. */
    text: string;
    /** Files the diff budget keeps first within their risk tier. */
    priorityFiles: Set<string>;
}

/**
 * Read each merged issue pull request's files and commits and the epic pull
 * request's commits, then classify. Any GitHub failure gives null with a
 * warning: the review proceeds without the lists.
 */
export async function collectEpicSeams(
    github: EpicSeamsGitHub,
    context: Pick<EpicReviewContext, 'prNumber' | 'issues'>,
    params: { repoOwner: string; repoName: string; changedFiles: readonly string[]; logger: Logger },
): Promise<EpicSeams | null> {
    const repo = { owner: params.repoOwner, repo: params.repoName };
    const mergedIssues = context.issues.flatMap(issue => (issue.progress === 'merged' && issue.prNumber !== null
        ? [{ issueNumber: issue.issueNumber, prNumber: issue.prNumber }] : []));
    try {
        const [issuePulls, rawCommits] = await Promise.all([
            mapWithConcurrency(mergedIssues, GITHUB_CONCURRENCY, issue => loadIssuePull(github, repo, issue)),
            loadPullCommits(github, repo, context.prNumber),
        ]);
        const pulls = issuePulls.filter((pull): pull is EpicIssuePull => pull !== null);
        const commits = rawCommits.map((commit): EpicBranchCommit => {
            const parents = (commit.parents ?? []).map(parent => parent?.sha);
            return {
                sha: commit.sha, message: commit.commit?.message ?? '', parentCount: commit.parents?.length ?? 1,
                author: commitAuthorKey(commit.commit?.author),
                ...(parents.length > 0 && parents.every(Boolean) && { parents: parents as string[] }),
            };
        });
        const unreviewed = findUnreviewedEpicCommits(commits, pulls);
        if (!unreviewed) {
            throw new Error('A rebase-merged issue pull request has commits that match none on the epic branch, so unreviewed commits cannot be told apart');
        }
        // Every unreviewed commit's files are read, not just the listed ones: they all keep priority in the diff budget,
        // and only the rendered list is capped. A merge commit's diff against its first parent is the merged branch's,
        // so only the files it resolved are attributed to it. Those can exceed what GitHub lists (a large base-branch
        // update), so a merge whose resolutions cannot be read is listed as such rather than dropping the lists.
        const changed = new Set(params.changedFiles);
        const withFiles = await mapWithConcurrency(unreviewed, GITHUB_CONCURRENCY, async (commit): Promise<EpicUnreviewedCommitWithFiles> => {
            if (!commit.merge) return { ...commit, files: await loadCommitFiles(github, repo, commit.sha) };
            if (!commit.parents) return { ...commit, files: null };
            try {
                return { ...commit, files: await loadMergeResolutionFiles(github, repo, { sha: commit.sha, parents: commit.parents }, changed) };
            } catch (error) {
                params.logger.warn({ pullRequestNumber: context.prNumber, mergeCommit: commit.sha, error: error instanceof Error ? error.message : String(error) },
                    'Could not read the files an epic merge commit resolved; listing it without them');
                return { ...commit, files: null };
            }
        });
        const report: EpicSeamReport = {
            seamFiles: findEpicSeamFiles(params.changedFiles, pulls),
            unreviewedCommits: withFiles,
        };
        params.logger.info({
            pullRequestNumber: context.prNumber, issuePullCount: pulls.length, epicCommitCount: commits.length,
            seamFileCount: report.seamFiles.length, unreviewedCommitCount: unreviewed.length,
        }, 'Classified epic seam files and unreviewed commits');
        return { text: formatEpicSeams(report), priorityFiles: epicPriorityFiles(report, params.changedFiles) };
    } catch (error) {
        params.logger.warn({ pullRequestNumber: context.prNumber, error: error instanceof Error ? error.message : String(error) },
            'Failed to read epic seam files or unreviewed commits from GitHub; reviewing without them');
        return null;
    }
}
