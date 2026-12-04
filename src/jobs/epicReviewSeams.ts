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

/** A merged plan issue's pull request, as read from GitHub. */
export interface EpicIssuePull {
    issueNumber: number;
    prNumber: number;
    /** Files the pull request changed. */
    files: readonly string[];
    /** The merge, squash or last rebased commit the pull request left on the epic branch. */
    mergeCommitSha: string | null;
    /**
     * The pull request's own commits: on the epic branch under their own SHAs when it was merged with a merge
     * commit, rewritten (same author, author date and message, new SHA) when it was rebase-merged.
     */
    commits: readonly EpicPullCommit[];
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
    /** A merge commit (typically a base-branch update): its diff is not attributed to the commit. */
    merge: boolean;
}

export interface EpicUnreviewedCommitWithFiles extends EpicUnreviewedCommit {
    /** Changed files; null for a merge commit, whose first-parent diff is the merged branch's. */
    files: readonly string[] | null;
}

/** Changed files of the epic PR touched by two or more merged issue pull requests, most issues first. */
export function findEpicSeamFiles(changedFiles: readonly string[], issuePulls: readonly EpicIssuePull[]): EpicSeamFile[] {
    const changed = new Set(changedFiles);
    const touchedBy = new Map<string, Set<number>>();
    for (const pull of issuePulls) {
        for (const path of pull.files) {
            if (!changed.has(path)) continue;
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
    const subject = (message.split('\n', 1)[0] ?? '').replace(/\s+/g, ' ').trim();
    return subject.length <= SUBJECT_MAX_CHARS ? subject : `${subject.slice(0, SUBJECT_MAX_CHARS - 1)}…`;
}

/**
 * Epic PR commits that belong to no merged issue pull request, in branch order.
 * An issue pull request's merge or squash commit, its own commits for a
 * merge-commit merge, and their rewritten copies for a rebase merge are
 * reviewed by that issue's review. A rewritten copy keeps its original's author,
 * author date and message, and is matched on those.
 *
 * Returns null when an issue pull request was rebase-merged (its merge commit
 * carries the author and author date of one of its own commits) but some of its
 * commits match nothing on the epic branch: their copies cannot be told apart
 * from unreviewed commits, so no classification is given.
 */
export function findUnreviewedEpicCommits(commits: readonly EpicBranchCommit[], issuePulls: readonly EpicIssuePull[]): EpicUnreviewedCommit[] | null {
    const onBranch = new Map(commits.map(commit => [commit.sha, commit]));
    const byContent = new Map<string, EpicBranchCommit[]>();
    for (const commit of commits) {
        if (!commit.author) continue;
        const key = `${commit.author}\u0000${normalizeMessage(commit.message)}`;
        byContent.set(key, [...(byContent.get(key) ?? []), commit]);
    }
    const reviewed = new Set<string>();
    for (const pull of issuePulls) {
        if (pull.mergeCommitSha) reviewed.add(pull.mergeCommitSha);
        const mergeCommit = pull.mergeCommitSha ? onBranch.get(pull.mergeCommitSha) : undefined;
        const rebased = !!mergeCommit?.author && pull.commits.some(own => own.sha !== mergeCommit.sha && own.author === mergeCommit.author);
        for (const own of pull.commits) {
            reviewed.add(own.sha);
            if (onBranch.has(own.sha)) continue;
            const copies = own.author ? byContent.get(`${own.author}\u0000${normalizeMessage(own.message)}`) ?? [] : [];
            for (const copy of copies) reviewed.add(copy.sha);
            if (rebased && copies.length === 0) return null;
        }
    }
    return commits
        .filter(commit => !reviewed.has(commit.sha))
        .map(commit => ({ sha: commit.sha, subject: commitSubject(commit.message), merge: commit.parentCount > 1 }));
}

export interface EpicSeamReport {
    seamFiles: readonly EpicSeamFile[];
    /** Every unreviewed commit found, with its files; only the first `EPIC_UNREVIEWED_COMMITS_MAX` are rendered. */
    unreviewedCommits: readonly EpicUnreviewedCommitWithFiles[];
    /** Unreviewed commits known to exist but absent from `unreviewedCommits`; counted when rendered. */
    unreviewedCommitsOmitted?: number;
}

/**
 * Changed files the diff budget keeps first within their risk tier: every seam
 * file and every file of every unreviewed commit in the report. The display
 * caps apply only to the rendered lists.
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
    const omittedCommits = report.unreviewedCommitsOmitted ?? 0;
    if (report.unreviewedCommits.length > 0) {
        const listed = report.unreviewedCommits.slice(0, EPIC_UNREVIEWED_COMMITS_MAX);
        const total = report.unreviewedCommits.length + omittedCommits;
        parts.push([
            `Unreviewed commits (on the epic branch but part of no merged issue pull request, so no issue review covered them) — ${total}:`,
            ...listed.map(commit => {
                const head = `- ${commit.sha.slice(0, 12)} ${commit.subject || '(no subject)'}`;
                if (commit.files === null) return `${head} — merge commit; its changes are not attributed to it`;
                if (commit.files.length === 0) return `${head} — no changed files`;
                const files = commit.files.slice(0, EPIC_UNREVIEWED_COMMIT_FILES_MAX);
                const more = commit.files.length - files.length;
                return `${head} — files: ${files.join(', ')}${more > 0 ? `, …and ${more} more` : ''}`;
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

interface CachedIssuePull { files: string[]; commits: EpicPullCommit[] }

/** Merged pull requests do not change, so their files and commits are kept per pull request and head SHA. */
const ISSUE_PULL_CACHE_MAX = 500;
const issuePullCache = new Map<string, CachedIssuePull>();

/** Test hook. */
export function clearEpicSeamsCache(): void {
    issuePullCache.clear();
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

interface PullData { merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null; base?: { sha?: string }; head?: { sha?: string } }
interface CommitData {
    sha: string;
    commit?: { message?: string; author?: { name?: string | null; email?: string | null; date?: string | null } | null };
    parents?: unknown[];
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
        cached = {
            files: (files as Array<{ filename: string; previous_filename?: string }>).flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]),
            commits: commits.map(commit => ({ sha: commit.sha, message: commit.commit?.message ?? '', author: commitAuthorKey(commit.commit?.author) })),
        };
        if (issuePullCache.size >= ISSUE_PULL_CACHE_MAX) issuePullCache.delete(issuePullCache.keys().next().value!);
        issuePullCache.set(key, cached);
    }
    return { ...issue, mergeCommitSha: pull.merge_commit_sha ?? null, files: cached.files, commits: cached.commits };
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
        const commits = rawCommits.map(commit => ({
            sha: commit.sha, message: commit.commit?.message ?? '', parentCount: commit.parents?.length ?? 1,
            author: commitAuthorKey(commit.commit?.author),
        }));
        const unreviewed = findUnreviewedEpicCommits(commits, pulls);
        if (!unreviewed) {
            throw new Error('A rebase-merged issue pull request has commits that match none on the epic branch, so unreviewed commits cannot be told apart');
        }
        // Every unreviewed commit's files are read, not just the listed ones: they all keep priority in the diff budget,
        // and only the rendered list is capped. A merge commit's diff against its first parent is the merged branch's;
        // listing the commit alone is the cheap, honest option.
        const withFiles = await mapWithConcurrency(unreviewed, GITHUB_CONCURRENCY, async (commit): Promise<EpicUnreviewedCommitWithFiles> => {
            if (commit.merge) return { ...commit, files: null };
            return { ...commit, files: await loadCommitFiles(github, repo, commit.sha) };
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
