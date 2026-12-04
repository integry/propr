/**
 * Review prompt inputs for an epic pull request whose plan resolved (see
 * `resolveEpicReviewContext` in `@propr/core`): the plan and progress section
 * and the plan-derived effective objective.
 */

import type { EpicReviewContext, EpicReviewIssue } from '@propr/core';

/** Longest issue body summary carried into the objective, so a large plan stays small. */
export const EPIC_ISSUE_SUMMARY_MAX_CHARS = 600;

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

/** The first `EPIC_ISSUE_SUMMARY_MAX_CHARS` characters of an issue body, whitespace collapsed. */
function summarizeIssueBody(body: string): string {
    const collapsed = body.replace(/\s+/g, ' ').trim();
    if (collapsed.length <= EPIC_ISSUE_SUMMARY_MAX_CHARS) return collapsed;
    return `${collapsed.slice(0, EPIC_ISSUE_SUMMARY_MAX_CHARS).trimEnd()}…`;
}

/**
 * The effective objective of an epic review: the plan name plus each merged
 * issue's title and body summary. Issues not yet merged are not part of what
 * the epic pull request delivers.
 */
export function buildEpicReviewObjective(context: EpicReviewContext): string {
    const merged = context.issues.filter(issue => issue.progress === 'merged');
    const items = merged.map(issue => {
        const summary = summarizeIssueBody(issue.body);
        return `---\n**Issue #${issue.issueNumber}:** ${issue.title}${summary ? `\n**Summary:** ${summary}` : ''}\n`;
    });
    const header = `**Epic plan:** ${planName(context)}\nThis epic pull request delivers the merged plan issues below.\n`;
    return merged.length > 0 ? `${header}\n${items.join('')}---\n` : `${header}\nNo plan issue has been merged into the epic branch yet.\n`;
}
