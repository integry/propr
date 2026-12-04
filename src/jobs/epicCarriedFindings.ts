/**
 * Unresolved findings from issue reviews, carried into the review of an epic
 * pull request.
 *
 * A plan issue merged into the epic branch below its review goal, or with open
 * blockers, leaves findings the epic review must verify explicitly. Selection
 * comes from the latest recorded review result in the epic review context; the
 * findings themselves are not stored, so they are read from the latest ProPR
 * review comment on the issue's pull request and parsed with the review
 * output parser. A comment that cannot be fetched or parsed degrades to
 * listing the issue with its score only.
 */

import type { EpicReviewContext, EpicReviewIssueResult } from '@propr/core';
import { isReviewComment } from './reviewCommentFormatter.js';
import { extractActionableFindings, parseStructuredReview, stripReviewBoilerplate, type ActionableFinding } from './reviewOutputParser.js';

/** Most carried findings listed in the prompt; the rest are counted. */
export const EPIC_CARRIED_FINDINGS_MAX = 40;
/** Longest title and location of one carried finding. */
export const EPIC_CARRIED_FINDING_TITLE_MAX_CHARS = 200;
export const EPIC_CARRIED_FINDING_LOCATION_MAX_CHARS = 160;
/** Pull requests whose comments are read at the same time. */
export const EPIC_CARRIED_FINDINGS_CONCURRENCY = 4;
export const COMMENTS_PER_PAGE = 100;
/** Most comment pages read per pull request; a longer history degrades to findings unavailable. */
export const MAX_COMMENT_PAGES = 20;

/** A merged issue whose latest review left its goal unreached or blockers open. */
export interface EpicCarriedIssue {
    issueNumber: number;
    prNumber: number;
    review: EpicReviewIssueResult;
}

export interface EpicCarriedSelection {
    carried: EpicCarriedIssue[];
    /** Merged issues without a recorded review result. */
    unreviewed: number[];
}

/** The findings read for one carried issue; `null` when its review comment could not be fetched or parsed. */
export interface EpicCarriedIssueFindings extends EpicCarriedIssue {
    findings: CarriedFinding[] | null;
}

export interface CarriedFinding {
    id: string;
    title: string;
    location: string;
    category: string;
}

function isUnresolved(review: EpicReviewIssueResult): boolean {
    return review.goalReached === false || review.blockerCount > 0;
}

/**
 * Merged issues whose latest review result has its goal not reached or a
 * blocker count above zero, and merged issues that were never scored. Issues
 * not yet merged never appear.
 */
export function selectEpicCarriedIssues(context: Pick<EpicReviewContext, 'issues'>): EpicCarriedSelection {
    const carried: EpicCarriedIssue[] = [];
    const unreviewed: number[] = [];
    for (const issue of context.issues) {
        if (issue.progress !== 'merged') continue;
        if (issue.prNumber === null || !issue.review) {
            unreviewed.push(issue.issueNumber);
            continue;
        }
        if (isUnresolved(issue.review)) carried.push({ issueNumber: issue.issueNumber, prNumber: issue.prNumber, review: issue.review });
    }
    return { carried, unreviewed };
}

interface IssueComment {
    id: number;
    body?: string | null;
    created_at?: string;
    user?: { login?: string } | null;
}

/** The subset of Octokit the loader uses. */
export interface CarriedFindingsOctokit {
    request(route: string, params: Record<string, unknown>): Promise<{ data: unknown }>;
}

export interface LoadEpicCarriedFindingsOptions {
    repoOwner: string;
    repoName: string;
    /** Only review comments by this login count, when given (ProPR's authenticated identity). */
    reviewerLogin?: string;
    concurrency?: number;
    /** Per pull request findings, shared for the job. */
    cache?: Map<number, Promise<CarriedFinding[] | null>>;
    onError?: (prNumber: number, error: Error) => void;
}

/** First code reference of a finding's evidence (`path:line`), or `unspecified`. */
function findingLocation(finding: ActionableFinding): string {
    const firstLine = finding.evidence.split('\n').find(line => line.trim()) ?? '';
    const code = firstLine.match(/`([^`\n]+)`/);
    return code ? code[1].trim() : 'unspecified';
}

function truncate(text: string, max: number): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max).trimEnd()}…`;
}

function toCarriedFinding(finding: ActionableFinding): CarriedFinding {
    return {
        id: finding.id,
        title: truncate(finding.title, EPIC_CARRIED_FINDING_TITLE_MAX_CHARS),
        location: truncate(findingLocation(finding), EPIC_CARRIED_FINDING_LOCATION_MAX_CHARS),
        category: finding.category,
    };
}

/**
 * The actionable findings of the latest review comment in a pull request's
 * comments, parsed with the review output parser; `null` when there is no
 * review comment or it carries no parseable findings.
 */
export function latestReviewFindings(comments: readonly IssueComment[], reviewerLogin?: string): CarriedFinding[] | null {
    const login = reviewerLogin?.trim().toLowerCase();
    const reviews = comments.filter(comment => comment.body && isReviewComment(comment.body)
        && (!login || comment.user?.login?.toLowerCase() === login));
    if (reviews.length === 0) return null;
    const latest = reviews.reduce((newest, comment) => {
        const delta = new Date(comment.created_at ?? 0).getTime() - new Date(newest.created_at ?? 0).getTime();
        return delta > 0 || (delta === 0 && comment.id > newest.id) ? comment : newest;
    });
    const findings = extractActionableFindings(stripReviewBoilerplate(latest.body!));
    if (findings.length > 0) return findings.map(toCarriedFinding);
    return parseStructuredReview(latest.body!).status === 'valid_clean' ? [] : null;
}

/**
 * Every comment of a pull request, oldest first. Throws when the page cap is
 * reached without a short page, since the newest review comment may lie
 * beyond it and a partial history would make an older review look latest.
 */
async function listPullRequestComments(octokit: CarriedFindingsOctokit, owner: string, repo: string, prNumber: number): Promise<IssueComment[]> {
    const comments: IssueComment[] = [];
    for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number: prNumber, per_page: COMMENTS_PER_PAGE, page,
        });
        if (!Array.isArray(data)) throw new Error('unexpected comment list response');
        comments.push(...data as IssueComment[]);
        if (data.length < COMMENTS_PER_PAGE) return comments;
    }
    throw new Error(`comment history exceeds ${MAX_COMMENT_PAGES * COMMENTS_PER_PAGE} comments; the latest review comment may be beyond the pages read`);
}

/**
 * The findings of each carried issue, read from its pull request's latest
 * review comment. At most `concurrency` pull requests are read at once and
 * each pull request is read once per cache. Never throws: a failed read
 * leaves that issue's findings `null`.
 */
export async function loadEpicCarriedFindings(
    octokit: CarriedFindingsOctokit, carried: readonly EpicCarriedIssue[], options: LoadEpicCarriedFindingsOptions,
): Promise<EpicCarriedIssueFindings[]> {
    const cache = options.cache ?? new Map<number, Promise<CarriedFinding[] | null>>();
    const read = (prNumber: number): Promise<CarriedFinding[] | null> => {
        let pending = cache.get(prNumber);
        if (!pending) {
            pending = listPullRequestComments(octokit, options.repoOwner, options.repoName, prNumber)
                .then(comments => latestReviewFindings(comments, options.reviewerLogin))
                .catch((error: unknown) => {
                    options.onError?.(prNumber, error instanceof Error ? error : new Error(String(error)));
                    return null;
                });
            cache.set(prNumber, pending);
        }
        return pending;
    };
    const results: EpicCarriedIssueFindings[] = new Array(carried.length);
    let next = 0;
    const worker = async () => {
        while (next < carried.length) {
            const index = next++;
            results[index] = { ...carried[index], findings: await read(carried[index].prNumber) };
        }
    };
    const workers = Math.max(1, Math.min(options.concurrency ?? EPIC_CARRIED_FINDINGS_CONCURRENCY, carried.length));
    await Promise.all(Array.from({ length: workers }, worker));
    return results;
}

/** `score 6/10, goal 8, 2 blockers`. */
function formatScore(review: EpicReviewIssueResult): string {
    const parts = [`score ${review.score}/10`, review.goal === null ? 'no goal' : `goal ${review.goal}`];
    parts.push(`${review.blockerCount} ${review.blockerCount === 1 ? 'blocker' : 'blockers'}`);
    return parts.join(', ');
}

/**
 * The "Unresolved findings from issue reviews" section body: per carried
 * issue its numbers, score and goal and its findings, at most
 * `EPIC_CARRIED_FINDINGS_MAX` findings in all with a count of the rest, then
 * the merged issues without a recorded review. Empty when nothing is carried.
 */
export function formatEpicCarriedFindings(
    carried: readonly EpicCarriedIssueFindings[], unreviewed: readonly number[], maxFindings = EPIC_CARRIED_FINDINGS_MAX,
): string {
    const blocks: string[] = [];
    let listed = 0;
    let omitted = 0;
    for (const issue of carried) {
        const header = `- Issue #${issue.issueNumber}, pull request #${issue.prNumber} (${formatScore(issue.review)})`;
        if (issue.findings === null) {
            blocks.push(`${header}: findings unavailable (the latest review comment could not be read or parsed).`);
            continue;
        }
        if (issue.findings.length === 0) {
            blocks.push(`${header}: the latest review comment lists no actionable findings.`);
            continue;
        }
        const room = Math.max(0, maxFindings - listed);
        const shown = issue.findings.slice(0, room);
        const left = issue.findings.length - shown.length;
        listed += shown.length;
        omitted += left;
        const lines = shown.map(finding => `  - ${finding.id}: ${finding.title} — location: ${finding.location}; category: ${finding.category}`);
        if (left > 0) lines.push(`  - (${left} more ${left === 1 ? 'finding' : 'findings'} of this review omitted)`);
        blocks.push(`${header}:\n${lines.join('\n')}`);
    }
    if (unreviewed.length > 0) {
        blocks.push(`Merged without a recorded review: ${unreviewed.map(number => `#${number}`).join(', ')}.`);
    }
    if (omitted > 0) blocks.push(`${omitted} carried ${omitted === 1 ? 'finding was' : 'findings were'} left out (limit ${maxFindings}).`);
    return blocks.join('\n');
}
