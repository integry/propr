import { getBotUsername } from '../daemon/configLoader.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { PlanIssueStatus, type PlanIssue } from '../config/planIssueManager.js';
import logger from '../utils/logger.js';
import { epicHeadSha, isMergeContained, isRecord, type EpicProgressOctokit } from './epicMergeEvidence.js';
import { extractEpicProgressActivityLines, insertEpicProgressActivityLines, replaceEpicProgressActivityLines } from './epicProgressActivity.js';
import {
    computeEpicMergeProgress, epicIssuesShippedBefore, epicProgressCountText, isEpicMergeComplete, progressNoun,
    type EpicChildPullRequest, type EpicMergeProgress,
} from './epicProgressCount.js';

export {
    computeEpicMergeProgress, epicChildBranchIssue, epicIssuesShippedBefore, epicProgressCountText, isEpicMergeComplete,
    type EpicChildPullRequest, type EpicMergeProgress,
} from './epicProgressCount.js';

export const EPIC_PROGRESS_MARKER = '<!-- propr:epic-merge-progress -->';
export const EPIC_FINAL_MERGE_MARKER = '<!-- propr:epic-final-merge -->';
export const EPIC_COMPLETE_MARKER = '<!-- propr:epic-merge-complete -->';
/** Starts the line a progress comment carries once its epic PR merged (buildEpicProgressComment). */
const EPIC_MERGED_LINE_PREFIX = '✅ This epic PR has been merged into';

export interface EpicMergeProgressRequest {
    owner: string;
    repo: string;
    epicBranch: string;
    epicPrNumber: number;
    /** The child PR whose merge triggered this update; null for the epic PR merge. */
    mergedChildPrNumber: number | null;
    planName?: string;
    /** Plan issues of the epic; planned work without a child PR yet counts as unmerged. */
    planIssues?: PlanIssue[];
    /** The base branch set on the epic's plan; its merged epic PRs target it instead of the default branch. */
    planBaseBranch?: string | null;
}

export interface EpicMergeProgressDependencies {
    getOctokit?: () => Promise<EpicProgressOctokit>;
    /**
     * Confirms the caller still holds the epic's update lease; throws if not.
     * Runs after the reads and before each comment write.
     */
    assertOwned?: () => Promise<void>;
}

export interface EpicMergeProgressResult {
    progress: EpicMergeProgress;
    /** 'skipped': nothing to track yet (no children or planned issues), so no comment was posted. */
    trackingComment: 'created' | 'updated' | 'unchanged' | 'skipped';
    completionPosted: boolean;
}

function renderProgressBar(merged: number, total: number, width = 10): string {
    const filled = total > 0 ? Math.min(width, Math.round((merged / total) * width)) : 0;
    return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export {
    extractEpicProgressActivityLines, renderEpicProgressActivity, replaceEpicProgressActivityLines, type EpicProgressActivity,
} from './epicProgressActivity.js';

/** The count an epic reaches when `mergedChildPrNumber` merges, from its plan alone: for the title it is created with. */
export function epicProgressAfterMerge(mergedChildPrNumber: number | null, planIssues: PlanIssue[]): { merged: number; total: number } | null {
    const children = mergedChildPrNumber !== null ? [{ number: mergedChildPrNumber, merged: true, abandoned: false }] : [];
    const { merged, total } = computeEpicMergeProgress(children, mergedChildPrNumber, planIssues);
    return total > 0 ? { merged, total } : null;
}

/**
 * `mergedInto` names the branch the epic PR has merged into, once it has; a
 * merged epic shows no activity and no progress bar: it reads as merged,
 * with the issues it did not carry counted instead. `activity` is the open
 * epic's "In progress" and "Up next" lines (renderEpicProgressActivity),
 * fitted to the space the rest of the comment leaves within GitHub's limit
 * (fitEpicProgressActivityLines), so the counts, the merged child PRs and
 * the marker are always written.
 */
export function buildEpicProgressComment(progress: EpicMergeProgress, planName?: string, mergedInto?: string, activity: string[] = []): string {
    const complete = isEpicMergeComplete(progress);
    const percent = progress.total > 0 ? Math.round((progress.merged / progress.total) * 100) : 0;
    const lines = [
        `### Epic progress${planName ? `: ${planName}` : ''}`,
        '',
    ];
    if (mergedInto) {
        lines.push(`**${epicProgressCountText(progress)}**${complete ? ' ✅' : ''}`);
        const outstanding = progress.total - progress.merged;
        if (outstanding > 0) {
            lines.push('', `_${outstanding} ${progressNoun(progress, outstanding)} ${outstanding === 1 ? 'was' : 'were'} not merged into this epic branch before the epic PR merged._`);
        }
    } else {
        lines.push(
            `**${epicProgressCountText(progress)}** ${complete ? '✅' : '⏳'}`,
            '',
            `\`${renderProgressBar(progress.merged, progress.total)}\` ${percent}%`,
        );
    }
    if (progress.mergedPullRequests.length > 0) {
        lines.push('', `Merged child PRs: ${progress.mergedPullRequests.map(n => `#${n}`).join(', ')}`);
    }
    if (progress.excluded > 0) {
        lines.push('', `_${progress.excluded} planned issue${progress.excluded === 1 ? ' was' : 's were'} closed without a merge and ${progress.excluded === 1 ? 'is' : 'are'} not counted._`);
    }
    if (mergedInto) lines.push('', `${EPIC_MERGED_LINE_PREFIX} ${mergedInto}.`);
    lines.push('', '---', '*This comment is updated automatically by ProPR as child PRs open, change and merge.*', EPIC_PROGRESS_MARKER);
    // Below "Merged child PRs", each its own paragraph so Markdown keeps them on separate lines, within what the rest leaves.
    if (!mergedInto) insertEpicProgressActivityLines(lines, activity);
    return lines.join('\n');
}

export function buildEpicCompleteComment(progress: EpicMergeProgress, planName?: string): string {
    const subject = progress.unit === 'pullRequests'
        ? `All ${progress.total} child ${progressNoun(progress, progress.total)}`
        : `All ${progress.total} ${progressNoun(progress, progress.total)}`;
    return [
        `### ✅ Epic ready for final merge${planName ? `: ${planName}` : ''}`,
        '',
        `**${epicProgressCountText(progress)}**`,
        '',
        `${subject} ${progress.total === 1 ? 'has' : 'have'} been merged into this epic branch. This epic PR is ready for final review and merge.`,
        '',
        '---',
        '*Posted automatically by ProPR*',
        EPIC_COMPLETE_MARKER,
    ].join('\n');
}

export function buildEpicFinalMergeComment(
    progress: EpicMergeProgress,
    { epicPrNumber, baseBranch, planName }: { epicPrNumber: number; baseBranch: string; planName?: string },
): string {
    return [
        `### ✅ Epic merged${planName ? `: ${planName}` : ''}`,
        '',
        `Epic PR #${epicPrNumber} has been merged into ${baseBranch}.`,
        '',
        progress.total === 0
            ? 'No child PRs or planned issues were tracked for this epic.'
            : `**${epicProgressCountText(progress)}** into ${baseBranch} through this epic PR.`,
        ...(isEpicMergeComplete(progress) ? ['', 'All planned epic work is now merged.'] : []),
        '', '*Posted automatically by ProPR*', EPIC_FINAL_MERGE_MARKER,
    ].join('\n');
}

interface IssueComment {
    id: number;
    body: string;
}

async function listBotComments(octokit: EpicProgressOctokit, owner: string, repo: string, issueNumber: number): Promise<IssueComment[]> {
    const parameters = { owner, repo, issue_number: issueNumber, per_page: 100 };
    const data = octokit.paginate
        ? await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', parameters)
        : (await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', parameters)).data;
    const botUsernames = new Set([getBotUsername(), 'propr-dev[bot]'].filter(Boolean));
    return (Array.isArray(data) ? data : []).flatMap(comment => {
        if (!isRecord(comment) || typeof comment.id !== 'number' || typeof comment.body !== 'string') return [];
        const login = isRecord(comment.user) && typeof comment.user.login === 'string' ? comment.user.login : '';
        return botUsernames.has(login) ? [{ id: comment.id, body: comment.body }] : [];
    });
}

/** Every pull request into the epic branch, open, merged or closed. */
export async function listChildPullRequests(octokit: EpicProgressOctokit, owner: string, repo: string, epicBranch: string): Promise<EpicChildPullRequest[]> {
    const parameters = { owner, repo, base: epicBranch, state: 'all', per_page: 100 };
    const data = octokit.paginate
        ? await octokit.paginate('GET /repos/{owner}/{repo}/pulls', parameters)
        : (await octokit.request('GET /repos/{owner}/{repo}/pulls', parameters)).data;
    return (Array.isArray(data) ? data : []).flatMap(pr => {
        if (!isRecord(pr) || typeof pr.number !== 'number') return [];
        const merged = typeof pr.merged_at === 'string' && pr.merged_at.length > 0;
        const open = pr.state === 'open';
        return [{
            number: pr.number, merged, mergedAt: merged ? pr.merged_at as string : undefined,
            mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
            abandoned: pr.state === 'closed' && !merged,
            ...(open ? { open } : {}),
            ...(open && typeof pr.title === 'string' ? { title: pr.title } : {}),
            // Every child's branch: it names the plan issue a PR without a recorded link was cut for (computeEpicMergeProgress).
            ...(isRecord(pr.head) && typeof pr.head.ref === 'string' ? { headRef: pr.head.ref } : {}),
            ...(open && isRecord(pr.head) && typeof pr.head.sha === 'string' ? { headSha: pr.head.sha } : {}),
            ...(open && typeof pr.updated_at === 'string' ? { updatedAt: pr.updated_at } : {}),
        }];
    });
}

interface MergeBoundary {
    mergedAt: number;
    /** The epic PR's pre-merge head; same-second children are settled against it. */
    headSha: string | null;
}

/**
 * Children merged before the boundary, or in its second and proven contained
 * in the epic's pre-merge head. An unresolved same-second child throws.
 */
async function childrenWithin(
    octokit: EpicProgressOctokit,
    request: EpicMergeProgressRequest,
    children: EpicChildPullRequest[],
    boundary: MergeBoundary,
): Promise<Set<number>> {
    const within = new Set<number>();
    for (const pr of children) {
        if (!pr.mergedAt) continue;
        const time = Date.parse(pr.mergedAt);
        if (time < boundary.mergedAt
            || (time === boundary.mergedAt && await isMergeContained(octokit, request, pr.mergeCommitSha, boundary.headSha))) {
            within.add(pr.number);
        }
    }
    return within;
}

/** Only confirmed earlier merges establish work shipped by a predecessor. */
async function listShippedChildren(
    octokit: EpicProgressOctokit,
    request: EpicMergeProgressRequest,
    children: EpicChildPullRequest[],
    { baseBranch, mergedAt, epicMerged }: { baseBranch?: string; mergedAt: number; epicMerged: boolean },
): Promise<Set<number>> {
    if (!baseBranch) return new Set<number>();
    const { owner, repo, epicBranch, epicPrNumber } = request;
    const parameters = { owner, repo, head: `${owner}:${epicBranch}`, base: baseBranch, state: 'closed', per_page: 100 };
    const data = octokit.paginate
        ? await octokit.paginate('GET /repos/{owner}/{repo}/pulls', parameters)
        : (await octokit.request('GET /repos/{owner}/{repo}/pulls', parameters)).data;
    // The latest predecessor merge is the cutoff; everything it carried has shipped.
    let cutoff: MergeBoundary = { mergedAt: -Infinity, headSha: null };
    for (const pr of Array.isArray(data) ? data : []) {
        if (!isRecord(pr) || typeof pr.number !== 'number' || pr.number >= epicPrNumber || typeof pr.merged_at !== 'string') continue;
        const time = Date.parse(pr.merged_at);
        if (!Number.isFinite(time) || time >= (epicMerged ? mergedAt : Infinity) || time <= cutoff.mergedAt) continue;
        cutoff = { mergedAt: time, headSha: epicHeadSha(pr) };
    }
    return await childrenWithin(octokit, request, children, cutoff);
}

/**
 * Children of an open epic PR that already shipped through an earlier epic PR
 * of the same branch (listShippedChildren); they do not count towards it.
 */
export async function listChildrenShippedBeforeOpenEpic(
    octokit: EpicProgressOctokit,
    request: { owner: string; repo: string; epicBranch: string; epicPrNumber: number; baseBranch?: string },
    children: EpicChildPullRequest[],
): Promise<Set<number>> {
    const { baseBranch, ...target } = request;
    return await listShippedChildren(octokit, { ...target, mergedChildPrNumber: null }, children, { baseBranch, mergedAt: NaN, epicMerged: false });
}

async function readEpicMergeState(octokit: EpicProgressOctokit, request: EpicMergeProgressRequest) {
    const { owner, repo, epicPrNumber } = request;
    const comments = await listBotComments(octokit, owner, repo, epicPrNumber);
    const finalComment = comments.find(comment => comment.body.includes(EPIC_FINAL_MERGE_MARKER));
    // A confirmation proves the merge happened, but cannot establish which
    // children it included. Always read the immutable aggregate merge time.
    const epic = (await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner, repo, pull_number: epicPrNumber,
    })).data;
    const epicMerged = !!finalComment || request.mergedChildPrNumber === null || (isRecord(epic) && epic.merged === true);
    const baseBranch = isRecord(epic) && isRecord(epic.base) && typeof epic.base.ref === 'string'
        ? epic.base.ref : undefined;
    const mergedAt = isRecord(epic) && typeof epic.merged_at === 'string' ? Date.parse(epic.merged_at) : NaN;
    const headSha = isRecord(epic) ? epicHeadSha(epic) : null;
    if (epicMerged && !Number.isFinite(mergedAt)) throw new Error('Epic merge boundary unavailable');
    if (epicMerged && request.mergedChildPrNumber !== null) {
        const repository = (await octokit.request('GET /repos/{owner}/{repo}', { owner, repo })).data;
        // The epic merges into its plan's base branch, else the repository default branch.
        const defaultBranch = isRecord(repository) && typeof repository.default_branch === 'string' ? repository.default_branch : undefined;
        if (!baseBranch || !defaultBranch || (baseBranch !== defaultBranch && baseBranch !== request.planBaseBranch)) {
            throw new Error('Merged epic does not target the default branch or its plan base branch');
        }
    }
    return { comments, epicMerged, baseBranch, mergedAt, headSha };
}

/** PRs whose merge the list has not confirmed but that must be merged for a correct report. */
function listUnconfirmedChildren(request: EpicMergeProgressRequest, children: EpicChildPullRequest[], epicMerged: boolean): Set<number> {
    const listedMerged = (number: number) => children.some(pr => pr.number === number && pr.merged);
    const unconfirmed = new Set<number>();
    if (request.mergedChildPrNumber !== null && !listedMerged(request.mergedChildPrNumber)) unconfirmed.add(request.mergedChildPrNumber);
    if (!epicMerged) return unconfirmed;
    for (const issue of request.planIssues ?? []) {
        if (issue.status === PlanIssueStatus.MERGED && issue.pr_number != null && !listedMerged(issue.pr_number)) unconfirmed.add(issue.pr_number);
    }
    return unconfirmed;
}

/** Reads one PR; returns its merge evidence only if it merged into the epic branch. */
async function readMergedChild(
    octokit: EpicProgressOctokit, request: EpicMergeProgressRequest, number: number,
): Promise<EpicChildPullRequest | null> {
    const { owner, repo, epicBranch } = request;
    const pr = (await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: number })).data;
    if (!isRecord(pr)) return null;
    const mergedAt = typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)) ? pr.merged_at : undefined;
    const base = isRecord(pr.base) && typeof pr.base.ref === 'string' ? pr.base.ref : epicBranch;
    if (!mergedAt || base !== epicBranch) return null;
    return {
        number, merged: true, mergedAt, abandoned: false, mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
        ...(isRecord(pr.head) && typeof pr.head.ref === 'string' ? { headRef: pr.head.ref } : {}),
    };
}

/**
 * Recover merge-time evidence when GitHub's child list lags a merge. The
 * triggering child is merged by contract, and a final report must not demote
 * plan issues recorded as merged because their list row is missing or still
 * shows the pre-merge state. Each such PR is read individually; a read that
 * fails propagates, and a triggering child whose merge cannot be confirmed
 * throws, so the obligation is retried rather than reported from stale rows.
 * Returns the plan PRs that remained unconfirmed (not merged, or merged
 * into a different base) for the caller to report.
 */
async function reconcileChildEvidence(
    octokit: EpicProgressOctokit,
    request: EpicMergeProgressRequest,
    children: EpicChildPullRequest[],
    epicMerged: boolean,
): Promise<number[]> {
    const unresolved: number[] = [];
    for (const number of listUnconfirmedChildren(request, children, epicMerged)) {
        const evidence = await readMergedChild(octokit, request, number);
        if (!evidence) {
            if (number === request.mergedChildPrNumber) throw new Error(`Merge of triggering child PR #${number} could not be confirmed`);
            unresolved.push(number);
            continue;
        }
        const row = children.find(pr => pr.number === number);
        if (row) Object.assign(row, evidence); else children.push(evidence);
    }
    return unresolved;
}

/**
 * The child list with the triggering child's merge evidence (its merge and
 * branch) read individually when GitHub's list has not caught up with it,
 * as reconcileChildEvidence does for the progress count. Without it, a
 * closed plan issue whose alternate PR is the one merging could not be
 * matched to that PR's branch. A merge the read cannot confirm leaves the
 * list as it is.
 */
export async function withTriggeringChildEvidence(
    octokit: EpicProgressOctokit,
    { owner, repo, epicBranch, mergedChildPrNumber }: Pick<EpicMergeProgressRequest, 'owner' | 'repo' | 'epicBranch' | 'mergedChildPrNumber'>,
    children: EpicChildPullRequest[],
): Promise<EpicChildPullRequest[]> {
    if (mergedChildPrNumber === null) return children;
    const row = children.find(pr => pr.number === mergedChildPrNumber);
    if (row?.merged && row.headRef) return children;
    const evidence = await readMergedChild(octokit, { owner, repo, epicBranch, epicPrNumber: 0, mergedChildPrNumber }, mergedChildPrNumber);
    if (!evidence) return children;
    return row ? children.map(pr => pr === row ? { ...pr, ...evidence } : pr) : [...children, evidence];
}

/**
 * Plan issues as this report may count them: work shipped by a predecessor
 * is dropped, and once the epic has merged a recorded merge only counts if
 * the PR is proven inside this epic's merge. Issues a final report keeps
 * outstanding are demoted to under review and collected into `demoted`;
 * issues whose PR is proven included keep their merged status.
 */
function reportablePlanIssues(
    request: EpicMergeProgressRequest,
    { children, epicMerged, shipped, included }: { children: EpicChildPullRequest[]; epicMerged: boolean; shipped: Set<number>; included: Set<number> },
    demoted: number[],
): PlanIssue[] | undefined {
    if (!request.planIssues) return undefined;
    // Linked or from the issue's branch, as the count attributes merged work (an alternate PR may have shipped it).
    const shippedIssues = epicIssuesShippedBefore(children, shipped, request.planIssues);
    return request.planIssues.filter(issue => !shippedIssues.has(issue.issue_number))
        .map(issue => {
            if (!epicMerged || issue.status !== PlanIssueStatus.MERGED) return issue;
            if (issue.pr_number != null && included.has(issue.pr_number)) return issue;
            demoted.push(issue.issue_number);
            return { ...issue, status: PlanIssueStatus.UNDER_REVIEW };
        });
}

/**
 * Creates or updates the "N of M issues merged" tracking comment. A first comment is
 * skipped while there is nothing to track (e.g. a successor whose only child
 * shipped through its predecessor), as "0 of 0" would only confuse.
 */
async function syncTrackingComment(
    octokit: EpicProgressOctokit,
    { owner, repo, epicPrNumber }: EpicMergeProgressRequest,
    comments: IssueComment[],
    { body, empty, assertOwned }: { body: string; empty: boolean; assertOwned: () => Promise<void> },
): Promise<EpicMergeProgressResult['trackingComment']> {
    const existing = comments.find(comment => comment.body.includes(EPIC_PROGRESS_MARKER));
    if (!existing && empty) return 'skipped';
    if (!existing) {
        await assertOwned();
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number: epicPrNumber, body,
        });
        return 'created';
    }
    if (existing.body === body) return 'unchanged';
    await assertOwned();
    await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
        owner, repo, comment_id: existing.id, body,
    });
    return 'updated';
}

/**
 * Keeps a single "N of M issues merged" tracking comment on the epic PR up to
 * date, posts a readiness notice once every child PR has merged, and
 * confirms completion separately when the aggregate epic PR merges.
 * Progress, readiness, and final-merge comments each have a hidden marker,
 * so webhook redeliveries update in place without posting duplicates.
 * Ownership is re-checked before every write to reject a lost lease.
 */
export async function updateEpicMergeProgress(
    request: EpicMergeProgressRequest,
    correlationId: string,
    dependencies: EpicMergeProgressDependencies = {},
): Promise<EpicMergeProgressResult> {
    const log = logger.withCorrelation(correlationId);
    const getOctokit = dependencies.getOctokit
        ?? (async () => await getAuthenticatedOctokit() as unknown as EpicProgressOctokit);
    const octokit = await getOctokit();
    const assertOwned = dependencies.assertOwned ?? (async () => {});
    const { owner, repo, epicPrNumber } = request;

    const children = await listChildPullRequests(octokit, owner, repo, request.epicBranch);
    const { comments, epicMerged, baseBranch, mergedAt, headSha } = await readEpicMergeState(octokit, request);
    const unresolved = await reconcileChildEvidence(octokit, request, children, epicMerged);
    const shipped = await listShippedChildren(octokit, request, children, { baseBranch, mergedAt, epicMerged });
    // For a final report, neither current plan status nor the triggering event
    // proves inclusion. Keep later/unknown children outstanding for this PR.
    const included = epicMerged ? await childrenWithin(octokit, request, children, { mergedAt, headSha }) : new Set<number>();
    const displayBase = baseBranch ?? 'the target branch';
    const demoted: number[] = [];
    const progress = computeEpicMergeProgress(
        children.filter(pr => !shipped.has(pr.number)).map(pr => epicMerged ? { ...pr, merged: included.has(pr.number) } : pr),
        epicMerged || (request.mergedChildPrNumber !== null && shipped.has(request.mergedChildPrNumber)) ? null : request.mergedChildPrNumber,
        reportablePlanIssues(request, { children, epicMerged, shipped, included }, demoted),
    );
    if (demoted.length > 0) {
        // No later event revises a final report; name the issues it keeps outstanding.
        log.debug({ owner, repo, epicPrNumber, issues: demoted, unresolvedPullRequests: unresolved },
            'Merged plan issues not carried by this epic PR remain outstanding in its final report');
    }

    // The activity lines come from the status sync (syncOpenEpicProgressComment), which reads each
    // child PR's status; this update keeps them, and the status sync it signals brings them up to date.
    const existingActivity = extractEpicProgressActivityLines(comments.find(comment => comment.body.includes(EPIC_PROGRESS_MARKER))?.body);
    const trackingComment = await syncTrackingComment(octokit, request, comments, {
        body: buildEpicProgressComment(progress, request.planName, epicMerged ? displayBase : undefined, existingActivity),
        empty: progress.total === 0 && progress.excluded === 0,
        assertOwned,
    });

    let completionPosted = false;
    const completionMarker = epicMerged ? EPIC_FINAL_MERGE_MARKER : EPIC_COMPLETE_MARKER;
    const completion = comments.find(comment => comment.body.includes(completionMarker));
    if (epicMerged || isEpicMergeComplete(progress)) {
        const completionBody = epicMerged
            ? buildEpicFinalMergeComment(progress, { epicPrNumber, baseBranch: displayBase, planName: request.planName })
            : buildEpicCompleteComment(progress, request.planName);
        if (!completion) {
            await assertOwned();
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner, repo, issue_number: epicPrNumber, body: completionBody,
            });
            completionPosted = true;
        } else if (epicMerged && completion.body !== completionBody) {
            await assertOwned();
            await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
                owner, repo, comment_id: completion.id, body: completionBody,
            });
        }
    }

    log.info({
        owner, repo, epicPrNumber,
        merged: progress.merged, total: progress.total,
        trackingComment, completionPosted,
    }, 'Updated epic merge progress');
    return { progress, trackingComment, completionPosted };
}

/**
 * Replaces the "In progress" and "Up next" lines of an open epic's existing
 * progress comment with `activity` (from the status sync), without a GitHub
 * write when they are unchanged. The caller holds the epic's progress lease
 * (withEpicProgressLeaseIfFree), so this runs between merge progress updates:
 * the epic is read again here, and an epic that merged, or whose comment
 * updateEpicMergeProgress finalized, is left alone. The counts and merged
 * child PRs stay as the merge progress update wrote them; it alone owns them,
 * with the merge evidence (a triggering child GitHub's list has not caught up
 * with) a status read lacks. The comment is created by updateEpicMergeProgress
 * when the first child merges; this never creates one, so the two writers
 * cannot post it twice.
 */
export async function syncOpenEpicProgressComment(
    octokit: EpicProgressOctokit,
    { owner, repo, epicPrNumber }: { owner: string; repo: string; epicPrNumber: number },
    { activity, assertOwned }: { activity: string[]; assertOwned: () => Promise<void> },
): Promise<'updated' | 'unchanged' | 'skipped'> {
    const epic = (await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber })).data;
    if (!isRecord(epic) || epic.state !== 'open' || epic.merged === true) return 'skipped';
    const comments = await listBotComments(octokit, owner, repo, epicPrNumber);
    if (comments.some(comment => comment.body.includes(EPIC_FINAL_MERGE_MARKER))) return 'skipped';
    const existing = comments.find(comment => comment.body.includes(EPIC_PROGRESS_MARKER));
    if (!existing || existing.body.includes(EPIC_MERGED_LINE_PREFIX)) return 'skipped';
    const body = replaceEpicProgressActivityLines(existing.body, activity);
    if (body === null) return 'skipped';
    if (body === existing.body) return 'unchanged';
    await assertOwned();
    await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', { owner, repo, comment_id: existing.id, body });
    return 'updated';
}
