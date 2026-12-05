/**
 * Review prompt inputs for an epic pull request whose plan resolved (see
 * `resolveEpicReviewContext` in `@propr/core`): the plan and progress section
 * and the plan-derived effective objective.
 */

import type { EpicReviewContext, EpicReviewIssue } from '@propr/core';
import { summarizeEpicIssueBodies } from './epicIssueSummary.js';

export {
    EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MIN_CHARS, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER,
} from './epicIssueSummary.js';

const PROGRESS_LABELS: Record<EpicReviewIssue['progress'], string> = {
    merged: 'merged',
    in_progress: 'in progress',
    pending: 'pending',
    skipped: 'skipped',
};

function planName(context: EpicReviewContext): string {
    return context.plan.name?.trim() || `Plan ${context.plan.draftId}`;
}

/** `7/10, goal 8, 2 blockers`, or `not reviewed`. */
function formatReviewResult(review: EpicReviewIssue['review']): string {
    if (!review) return 'not reviewed';
    const parts = [`${review.score}/10`];
    if (review.goal !== null) parts.push(`goal ${review.goal}`);
    parts.push(`${review.blockerCount} ${review.blockerCount === 1 ? 'blocker' : 'blockers'}`);
    return parts.join(', ');
}

/** The plan name and one line per plan issue, in publication order. */
export function formatEpicReviewPlan(context: EpicReviewContext): string {
    const lines = context.issues.map(issue => {
        const dependsOn = issue.dependsOn.length > 0 ? issue.dependsOn.map(number => `#${number}`).join(', ') : 'none';
        return `- #${issue.issueNumber} ${issue.title} — state: ${PROGRESS_LABELS[issue.progress]}; `
            + `pull request: ${issue.prNumber === null ? 'none' : `#${issue.prNumber}`}; depends on: ${dependsOn}; `
            + `last review: ${formatReviewResult(issue.review)}`;
    });
    const merged = context.issues.filter(issue => issue.progress === 'merged').length;
    return `Plan: ${planName(context)}\n${merged} of ${context.issues.length} plan issues merged into the epic branch.\n${lines.join('\n')}`;
}

/**
 * The effective objective of an epic review: the plan name plus each merged
 * issue's title and body summary. Issues not yet merged are not part of what
 * the epic pull request delivers. The summaries share a bounded budget (see
 * `summarizeEpicIssueBodies`), so a small epic carries whole issue bodies and
 * a large plan stays small.
 */
export function buildEpicReviewObjective(context: EpicReviewContext): string {
    const merged = context.issues.filter(issue => issue.progress === 'merged');
    const summaries = summarizeEpicIssueBodies(merged.map(issue => issue.body));
    const items = merged.map((issue, index) => {
        const summary = summaries[index];
        return `---\n**Issue #${issue.issueNumber}:** ${issue.title}${summary ? `\n**Summary:** ${summary}` : ''}\n`;
    });
    const header = `**Epic plan:** ${planName(context)}\nThis epic pull request delivers the merged plan issues below.\n`;
    return merged.length > 0 ? `${header}\n${items.join('')}---\n` : `${header}\nNo plan issue has been merged into the epic branch yet.\n`;
}

/**
 * The plan issues merged since the previous review of the epic PR, in plan
 * order: merged now but not in the set that review recorded. Null when there
 * was no previous review or it recorded no merged set, so nothing can be said.
 */
export function epicIssuesMergedSincePreviousReview(context: EpicReviewContext): EpicReviewIssue[] | null {
    if (!context.previousReviewHeadSha || !context.previousReviewMergedIssues) return null;
    const before = new Set(context.previousReviewMergedIssues);
    return context.issues.filter(issue => issue.progress === 'merged' && !before.has(issue.issueNumber));
}

/** `#12 Title` lines. */
function issueLines(issues: readonly EpicReviewIssue[], withState = false): string {
    return issues.map(issue => `- #${issue.issueNumber} ${issue.title}${withState ? ` (${PROGRESS_LABELS[issue.progress]})` : ''}`).join('\n');
}

/** `#12, #13` on one line: the compact form of an issue list, without titles. */
function issueNumbers(issues: readonly EpicReviewIssue[]): string {
    return issues.map(issue => `#${issue.issueNumber}`).join(', ');
}

/** The first line of the Overall Evaluation of a partial epic review. */
export function partialEpicReviewLine(context: Pick<EpicReviewContext, 'issues'>): string {
    const merged = context.issues.filter(issue => issue.progress === 'merged').length;
    return `Partial epic review: ${merged} of ${context.issues.length} issues merged`;
}

/**
 * The scope of an epic review, split so the prompt budget can shrink the
 * issue lists without touching the rules: `rules` (the partial-review
 * statement, the scoping rule and the repeat-review instruction) is fixed
 * text of bounded size; `issues` lists the merged, not-yet-implemented,
 * skipped and newly merged issues with their titles, and `compactIssues` is
 * the same lists as issue numbers only, used when the titles do not fit.
 */
export interface EpicReviewScopeText {
    rules: string;
    issues: string;
    compactIssues: string;
}

/** A titled issue list in its full (one line per issue) and compact (numbers only) forms. */
interface ScopeList { heading: string; issues: readonly EpicReviewIssue[]; withState?: boolean }

/**
 * The scope of an epic review: for an incomplete epic, the merged and
 * not-yet-implemented issues with the rule that only the merged ones are
 * judged; for a repeat review, the issues merged since the previous one.
 * Undefined when there is nothing to add (a complete epic reviewed for the
 * first time, or whose earlier review recorded no merged issues).
 */
export function formatEpicReviewScope(context: EpicReviewContext): EpicReviewScopeText | undefined {
    const rules: string[] = [];
    const lists: ScopeList[] = [];
    if (!context.complete) {
        const merged = context.issues.filter(issue => issue.progress === 'merged');
        const notYet = context.issues.filter(issue => issue.progress === 'pending' || issue.progress === 'in_progress');
        const skipped = context.issues.filter(issue => issue.progress === 'skipped');
        rules.push(
            `This epic is not complete: ${merged.length} of ${context.issues.length} plan issues are merged into the epic branch. `
            + 'This is a partial epic review of the progress so far, not the final review of the epic.',
            'Scoping rule: judge only the merged issues. Work that a not-yet-implemented issue will add — a missing consumer, '
            + 'a stub it will fill, an interface nothing uses yet — is never a finding. Report a seam to a not-yet-implemented '
            + 'issue only as an S# suggestion, and only when the merged code already contradicts what the plan says that issue needs.',
        );
        lists.push(
            { heading: `Merged issues (${merged.length}; judge only these)`, issues: merged },
            { heading: `Not yet implemented issues (${notYet.length}; pending or in progress, not judged)`, issues: notYet, withState: true },
            ...(skipped.length > 0 ? [{ heading: `Skipped issues (${skipped.length}; not part of the epic)`, issues: skipped }] : []),
        );
    }
    const mergedSince = epicIssuesMergedSincePreviousReview(context);
    if (mergedSince !== null) {
        const head = `\`${context.previousReviewHeadSha!.slice(0, 12)}\``;
        if (mergedSince.length > 0) {
            rules.push(`${mergedSince.length} plan ${mergedSince.length === 1 ? 'issue was' : 'issues were'} merged since the previous review `
                + `of this epic pull request (head ${head}); they are listed under "Issues merged since the previous review". `
                + 'Concentrate this review on these issues and the seams they touch; the issues merged before were already reviewed.');
            lists.push({ heading: `Issues merged since the previous review of this epic pull request (head ${head})`, issues: mergedSince });
        } else {
            rules.push(`No plan issue was merged since the previous review of this epic pull request (head ${head}). `
                + 'Concentrate on the changes made since that review.');
        }
    }
    if (rules.length === 0) return undefined;
    return {
        rules: rules.join('\n\n'),
        issues: lists.map(list => `${list.heading}:\n${list.issues.length > 0 ? issueLines(list.issues, list.withState) : '- none'}`).join('\n\n'),
        compactIssues: lists.map(list => `${list.heading}: ${list.issues.length > 0 ? issueNumbers(list.issues) : 'none'}`).join('\n'),
    };
}
